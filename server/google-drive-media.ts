import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { DriveFolderRef, DriveImportProgress, DriveImportRequest, DriveMediaEntry, DriveMediaImportResult, DriveMediaPage } from '../shared/drive-media.ts';
import { normalizeDirectoryImportHashes } from '../shared/directory-import.ts';
import { driveAccessToken } from './google-drive-auth.ts';
import { canonicalCurrentUploadDirectory, directoryMediaKind, importDirectoryCandidate } from './directory-watch-import.ts';
import { runtimeProfile } from './runtime-profile.ts';
import { getKey } from './keystore.ts';

const API = 'https://www.googleapis.com/drive/v3/files';
const FOLDER = 'application/vnd.google-apps.folder';
const FIELDS = 'id,name,mimeType,parents,driveId,size,modifiedTime,version,headRevisionId,md5Checksum,trashed,capabilities(canDownload)';
const safeId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,180}$/.test(value);

interface GoogleFile {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  driveId?: string;
  size?: string;
  modifiedTime?: string;
  version?: string;
  headRevisionId?: string;
  md5Checksum?: string;
  trashed?: boolean;
  capabilities?: { canDownload?: boolean };
}

export function driveFolderConfig(value = getKey('GOOGLE_DRIVE_MEDIA_FOLDER')): { id: string; resourceKey?: string } | null {
  const valueTrimmed = value.trim();
  if (safeId(valueTrimmed) && valueTrimmed !== 'root') return { id: valueTrimmed };
  try {
    const url = new URL(valueTrimmed), match = /^\/drive\/(?:u\/\d+\/)?folders\/([^/]+)\/?$/.exec(url.pathname);
    const id = match?.[1], resourceKey = url.searchParams.get('resourcekey');
    return url.origin === 'https://drive.google.com' && !url.username && !url.password && safeId(id) && id !== 'root'
      ? { id, ...(safeId(resourceKey) && { resourceKey }) } : null;
  } catch { return null; }
}

export const driveCachePath = () => join(runtimeProfile().rootDir, 'media', 'Google Drive');
const folderUrl = (id: string) => `https://drive.google.com/drive/folders/${id}`;
const fileVersion = (file: GoogleFile) => file.headRevisionId || file.md5Checksum || file.version || file.modifiedTime || 'unknown';
const cloudSize = (file: GoogleFile): number | undefined => {
  const size = Number(file.size);
  return Number.isSafeInteger(size) && size >= 0 ? size : undefined;
};

function mediaKind(file: GoogleFile): DriveMediaEntry['kind'] | undefined {
  if (file.trashed) return undefined;
  if (file.mimeType === FOLDER) return 'folder';
  if (file.mimeType.startsWith('application/vnd.google-apps.')) return undefined;
  return directoryMediaKind(file.name);
}

function cacheName(file: GoogleFile, rootId: string): string {
  const diskKey = createHash('sha256').update(JSON.stringify([rootId, file.id, fileVersion(file)])).digest('hex');
  const ext = extname(file.name).toLowerCase();
  const label = basename(file.name, extname(file.name)).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim();
  return join(driveCachePath(), diskKey.slice(0, 24), `drive-${Array.from(label).slice(0, 48).join('')}${ext}`);
}

async function cachedPath(file: GoogleFile, rootId: string): Promise<string | undefined> {
  if (mediaKind(file) === 'folder') return undefined;
  const path = cacheName(file, rootId), expected = cloudSize(file);
  const info = await stat(path).catch(() => null);
  return info?.isFile() && info.size > 0 && (expected === undefined || expected === info.size) ? path : undefined;
}

async function session() {
  const root = driveFolderConfig();
  if (!root) throw new Error('请在设置中填写 Google Drive 素材文件夹链接');
  const token = await driveAccessToken();
  return { root, headers: { authorization: `Bearer ${token}`, ...(root.resourceKey && { 'X-Goog-Drive-Resource-Keys': `${root.id}/${root.resourceKey}` }) } };
}
type Session = Awaited<ReturnType<typeof session>>;

async function driveFetch(url: URL, current: Session, signal: AbortSignal): Promise<Response> {
  const response = await fetch(url, { headers: current.headers, signal, redirect: 'error' });
  if (response.ok) return response;
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 401) throw new Error('Google Drive 授权已失效，请重新连接');
  if (response.status === 403 || response.status === 404) throw new Error('Google Drive 素材不存在，或当前账号无访问权限');
  throw new Error(`Google Drive 请求失败（${response.status}）`);
}

async function metadata(id: string, current: Session, signal: AbortSignal): Promise<GoogleFile> {
  if (!safeId(id)) throw new Error('Google Drive 文件编号无效');
  const url = new URL(`${API}/${id}`);
  url.search = new URLSearchParams({ fields: FIELDS, supportsAllDrives: 'true' }).toString();
  const file = await (await driveFetch(url, current, signal)).json() as GoogleFile;
  if (!safeId(file.id) || typeof file.name !== 'string' || typeof file.mimeType !== 'string' || file.trashed) throw new Error('Google Drive 素材不存在');
  return file;
}

/** Follow canonical parent metadata before exposing a listing or reading bytes. */
async function ancestors(file: GoogleFile, current: Session, signal: AbortSignal): Promise<GoogleFile[]> {
  const lineage = [file], seen = new Set([file.id]);
  let cursor = file;
  while (cursor.id !== current.root.id) {
    const parent = cursor.parents?.[0];
    if (!parent || seen.has(parent) || lineage.length >= 32) throw new Error('只能访问已配置素材文件夹中的项目');
    seen.add(parent);
    cursor = await metadata(parent, current, signal);
    if (cursor.mimeType !== FOLDER) throw new Error('无法验证 Google Drive 文件夹路径');
    lineage.unshift(cursor);
  }
  return lineage;
}

function folderRef(folder: GoogleFile, current: Session): DriveFolderRef {
  const url = new URL(folderUrl(folder.id));
  if (folder.id === current.root.id && current.root.resourceKey) url.searchParams.set('resourcekey', current.root.resourceKey);
  return { id: folder.id, name: folder.name, url: url.href };
}

export async function listDriveMedia(input: { folderId?: string; pageToken?: string; query?: string } = {}): Promise<DriveMediaPage> {
  const current = await session(), signal = AbortSignal.timeout(25_000);
  const folder = await metadata(input.folderId || current.root.id, current, signal);
  if (folder.mimeType !== FOLDER) throw new Error('请选择 Google Drive 文件夹');
  const path = (await ancestors(folder, current, signal)).map(value => folderRef(value, current));
  const query = input.query?.trim().slice(0, 120);
  const clause = query ? ` and name contains '${query.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'` : '';
  const url = new URL(API);
  url.search = new URLSearchParams({
    q: `'${folder.id}' in parents and trashed=false${clause}`, pageSize: '80', orderBy: 'folder,name_natural',
    fields: `nextPageToken,files(${FIELDS})`, supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
    ...(folder.driveId && { corpora: 'drive', driveId: folder.driveId }),
    ...(input.pageToken && { pageToken: input.pageToken }),
  }).toString();
  const result = await (await driveFetch(url, current, signal)).json() as { files?: GoogleFile[]; nextPageToken?: string };
  const files = await Promise.all((result.files ?? []).filter(file => safeId(file.id) && typeof file.name === 'string' && typeof file.mimeType === 'string').map(async file => {
    const kind = mediaKind(file);
    if (!kind) return null;
    return {
      id: file.id, name: file.name, kind, url: kind === 'folder' ? folderUrl(file.id) : `https://drive.google.com/file/d/${file.id}/view`,
      version: fileVersion(file), size: cloudSize(file), modifiedAt: file.modifiedTime, cachedPath: await cachedPath(file, current.root.id),
    } satisfies DriveMediaEntry;
  }));
  return { path, files: files.filter(file => file !== null), nextPageToken: result.nextPageToken };
}

async function materialize(file: GoogleFile, current: Session, signal: AbortSignal, progress: (state: DriveImportProgress) => void): Promise<string> {
  const cached = await cachedPath(file, current.root.id);
  if (cached) return cached;
  const path = cacheName(file, current.root.id), temporary = `${path}.${randomUUID()}.part`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const url = new URL(`${API}/${file.id}?alt=media&supportsAllDrives=true`);
  const response = await driveFetch(url, current, signal);
  if (!response.body) throw new Error('Google Drive 未返回文件内容');
  const total = cloudSize(file), md5 = file.md5Checksum ? createHash('md5') : undefined;
  let received = 0, lastProgress = 0;
  progress({ stage: 'download', received, total });
  const measure = new Transform({ transform(chunk: Buffer, _encoding, next) {
    received += chunk.length;
    if (total !== undefined && received > total) { next(new Error('Drive 素材大小已变化，请刷新后重试')); return; }
    md5?.update(chunk);
    if (Date.now() - lastProgress > 250) { progress({ stage: 'download', received, total }); lastProgress = Date.now(); }
    next(null, chunk);
  } });
  try {
    await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), measure, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal });
    if (!received || (total !== undefined && total !== received) || (md5 && md5.digest('hex') !== file.md5Checksum)) throw new Error('Drive 下载校验失败，请重试');
    signal.throwIfAborted();
    try { await rename(temporary, path); } catch (error) { if (!await cachedPath(file, current.root.id)) throw error; }
    return path;
  } finally { await unlink(temporary).catch(() => undefined); }
}

export async function importDriveMedia(input: DriveImportRequest, options: { signal?: AbortSignal; progress?: (state: DriveImportProgress) => void } = {}): Promise<DriveMediaImportResult> {
  const hashes = normalizeDirectoryImportHashes(input.knownHashes ?? []);
  if (!hashes) throw new Error('本机素材校验值无效');
  const signal = options.signal ?? AbortSignal.timeout(285_000), progress = options.progress ?? (() => undefined);
  const current = await session(), file = await metadata(input.fileId, current, signal), kind = mediaKind(file);
  if (!kind || kind === 'folder') throw new Error('请选择支持的视频、音频或图片文件');
  if (file.capabilities?.canDownload === false) throw new Error('当前账号没有这个文件的下载权限');
  const version = fileVersion(file);
  if (input.version && input.version !== version) throw new Error('Drive 素材已更新，请刷新并选择新版本');
  const path = await ancestors(file, current, signal), folderId = path.at(-2)?.id;
  if (!folderId) throw new Error('只能从配置的 Drive 文件夹导入素材');
  const localPath = input.cachedOnly ? await cachedPath(file, current.root.id) : await materialize(file, current, signal, progress);
  if (!localPath) throw new Error('本机没有这份 Drive 素材，请重新下载');
  progress({ stage: 'import' });
  const pinnedUploadDirectory = await canonicalCurrentUploadDirectory();
  let detail: unknown;
  const result = await importDirectoryCandidate({
    sourcePath: localPath, root: dirname(localPath), name: file.name.replace(/[/\\]/g, '_'), pinnedUploadDirectory,
    knownHashes: new Set(hashes), cancelled: () => signal.aborted, signal, reportError: error => { detail = error; },
  });
  signal.throwIfAborted();
  const source = { fileId: file.id, version, folderId };
  if (result.status === 'duplicate') return { source, localPath, duplicate: true };
  if (result.status !== 'imported') throw detail instanceof Error ? detail : new Error('无法将 Drive 素材导入剪辑工程');
  return { source, localPath, duplicate: false, file: { ...result.prepared.file, importId: randomUUID() } };
}
