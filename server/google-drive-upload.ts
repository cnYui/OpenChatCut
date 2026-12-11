import { createHash } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute } from 'node:path';
import { driveAccessToken } from './google-drive-auth.ts';
import { driveFolderConfig } from './google-drive-media.ts';
import { directoryMediaKind } from './directory-watch-import.ts';
import { agentImportRootsConfigured, resolveAgentMediaPath } from './local-path-import.ts';
import { resolveUploadFile, uploadNameOfSource } from './media-dir.ts';
import { getStoredEntry } from './plugins/project-store.ts';
import type { ProjectDoc } from '../src/editor/types';

const FILES = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const FOLDER = 'application/vnd.google-apps.folder';
const CHUNK_BYTES = 8 * 1024 * 1024;
const canUseId = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,180}$/.test(value);

interface UploadFile { path: string; name: string; size: number; modifiedAt: number }
interface RemoteFile { id: string; name?: string; mimeType?: string; driveId?: string; webViewLink?: string; capabilities?: { canAddChildren?: boolean } }

export async function resolveTaskUploadFiles(paths: string[], assetIds: string[], projectId?: string): Promise<UploadFile[]> {
  if ((!paths.length && !assetIds.length) || paths.length + assetIds.length > 20) throw new Error('请选择 1 至 20 个本机素材文件');
  if (paths.length && !agentImportRootsConfigured()) throw new Error('请先设置允许访问的本机素材目录，或提供当前工程里的素材 ID');
  const candidates = await Promise.all(paths.map(async path => {
    if (!isAbsolute(path)) throw new Error('本机素材必须使用绝对路径');
    return { path: await resolveAgentMediaPath(path), name: basename(path) };
  }));
  if (assetIds.length) {
    if (!projectId) throw new Error('请先绑定 OpenChatCut 工程，再通过素材 ID 上传');
    const entry = await getStoredEntry(`project:${projectId}`);
    const doc = entry.value as ProjectDoc | undefined;
    for (const id of assetIds) {
      const asset = doc?.assets?.find(candidate => candidate.id === id);
      const stored = asset && uploadNameOfSource(asset.src);
      const file = stored && resolveUploadFile(stored);
      if (!asset || !file) throw new Error('找不到所选工程素材，请保存工程后重试');
      const ext = extname(file);
      const name = asset.sourceFilename ?? asset.name;
      candidates.push({ path: file, name: `${basename(name, extname(name))}${ext}` });
    }
  }
  const unique = [...new Map(candidates.map(file => [file.path, file])).values()];
  return Promise.all(unique.map(async file => {
    const info = await stat(file.path);
    if (!info.isFile() || !info.size || !directoryMediaKind(file.name)) throw new Error(`请选择可剪辑的媒体文件：${file.name}`);
    return { ...file, size: info.size, modifiedAt: info.mtimeMs };
  }));
}

function url(base: string, search: Record<string, string>): URL {
  const value = new URL(base);
  value.search = new URLSearchParams(search).toString();
  return value;
}

function endpoint(location: string | null): URL {
  let value: URL;
  try { value = new URL(location ?? ''); } catch { throw new Error('Drive 未返回续传地址'); }
  if (value.protocol !== 'https:' || value.username || value.password || value.port
    || !/^([a-z0-9-]+\.)*googleapis\.com$/i.test(value.hostname) || value.pathname !== '/upload/drive/v3/files') throw new Error('Drive 续传地址无效');
  return value;
}

async function outcome(response: Response): Promise<RemoteFile> {
  if (!response.ok) { await response.body?.cancel(); throw new Error(`Google Drive 无法保存素材（HTTP ${response.status}）`); }
  const file = await response.json() as RemoteFile;
  if (!canUseId(file.id)) throw new Error('Google Drive 未返回有效的文件编号');
  return file;
}

type DriveRequest = (target: URL, init?: RequestInit) => Promise<Response>;

async function existing(parent: RemoteFile, key: string, visit: DriveRequest): Promise<RemoteFile | undefined> {
  const response = await visit(url(FILES, {
    q: `'${parent.id}' in parents and trashed=false and appProperties has { key='openChatCutKey' and value='${key}' }`,
    supportsAllDrives: 'true', includeItemsFromAllDrives: 'true', fields: 'files(id,name,mimeType,webViewLink,driveId)',
    ...(parent.driveId && { corpora: 'drive', driveId: parent.driveId }),
  }));
  if (!response.ok) { await response.body?.cancel(); throw new Error(`无法检查 Drive 中已上传的素材（HTTP ${response.status}）`); }
  const result = await response.json() as { files?: RemoteFile[] };
  return result.files?.find(file => canUseId(file.id));
}

function nextByte(response: Response, sentThrough: number, total: number): number {
  const match = /^bytes=0-(\d+)$/.exec(response.headers.get('range') ?? '');
  const offset = match ? Number(match[1]) + 1 : 0;
  if (!Number.isSafeInteger(offset) || offset > sentThrough + 1 || offset >= total) throw new Error('Drive 返回的续传偏移无效');
  return offset;
}

async function uploadOne(file: UploadFile, dir: RemoteFile, key: string, visit: DriveRequest): Promise<RemoteFile> {
  const found = await existing(dir, key, visit);
  if (found) return found;
  const started = await visit(url(UPLOAD, { uploadType: 'resumable', supportsAllDrives: 'true', fields: 'id,name,webViewLink' }), {
    method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8', 'x-upload-content-length': String(file.size) },
    body: JSON.stringify({ name: file.name, parents: [dir.id], appProperties: { openChatCutKey: key } }),
  });
  if (!started.ok) { await started.body?.cancel(); throw new Error(`无法开始 Drive 上传（HTTP ${started.status}）`); }
  const resumable = endpoint(started.headers.get('location'));
  await started.body?.cancel();
  const source = await open(file.path, 'r');
  try {
    let offset = 0, stalled = 0;
    while (offset < file.size) {
      const current = await source.stat();
      if (current.size !== file.size || current.mtimeMs !== file.modifiedAt) throw new Error('上传期间素材发生变化，请重新选择');
      const data = new Uint8Array(Math.min(CHUNK_BYTES, file.size - offset));
      let filled = 0;
      while (filled < data.length) {
        const read = await source.read(data, filled, data.length - filled, offset + filled);
        if (!read.bytesRead) throw new Error('上传期间素材提前结束');
        filled += read.bytesRead;
      }
      const end = offset + filled - 1;
      let response: Response;
      try {
        response = await visit(resumable, { method: 'PUT', headers: { 'content-range': `bytes ${offset}-${end}/${file.size}` }, body: data });
        if (response.status >= 500) { await response.body?.cancel(); throw new Error('Drive 暂时无法接收上传'); }
      } catch {
        if (++stalled > 3) throw new Error('Drive 上传连接中断，请重试该制作任务');
        response = await visit(resumable, { method: 'PUT', headers: { 'content-range': `bytes */${file.size}`, 'content-length': '0' } });
      }
      if (response.status !== 308) return outcome(response);
      const next = nextByte(response, end, file.size);
      await response.body?.cancel();
      if (next <= offset && ++stalled > 3) throw new Error('Drive 上传未继续，请重试该制作任务');
      if (next > offset) stalled = 0;
      offset = next;
    }
    throw new Error('Drive 未确认上传完成');
  } finally { await source.close(); }
}

export async function uploadTaskMedia(taskId: string, title: string, files: UploadFile[], signal?: AbortSignal): Promise<{ folderUrl: string; uploaded: RemoteFile[] }> {
  const rootConfig = driveFolderConfig();
  if (!rootConfig) throw new Error('请先设置 Google Drive 公司素材文件夹');
  const token = await driveAccessToken(true);
  const stop = signal ? AbortSignal.any([signal, AbortSignal.timeout(60 * 60_000)]) : AbortSignal.timeout(60 * 60_000);
  const visit: DriveRequest = (target, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    if (rootConfig.resourceKey) headers.set('x-goog-drive-resource-keys', `${rootConfig.id}/${rootConfig.resourceKey}`);
    return fetch(target, { ...init, headers, signal: stop, redirect: 'manual' });
  };
  const root = await outcome(await visit(url(`${FILES}/${rootConfig.id}`, { supportsAllDrives: 'true', fields: 'id,mimeType,driveId,capabilities(canAddChildren)' })));
  if (root.id !== rootConfig.id || root.mimeType !== FOLDER || root.capabilities?.canAddChildren === false) throw new Error('当前账号无法向公司素材文件夹上传');
  const folderKey = `task-${taskId}`;
  const located = await existing(root, folderKey, visit);
  const dir = located ?? await outcome(await visit(url(FILES, { supportsAllDrives: 'true', fields: 'id,name,mimeType,driveId,webViewLink' }), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: `${title} - ${taskId.slice(0, 8)}`, mimeType: FOLDER, parents: [root.id], appProperties: { openChatCutKey: folderKey } }),
  }));
  if (dir.mimeType !== FOLDER) throw new Error('制作任务的 Drive 存放位置无效');
  const uploaded: RemoteFile[] = [];
  for (const file of files) {
    const key = createHash('sha256').update(JSON.stringify([taskId, file.path, file.name, file.size, file.modifiedAt])).digest('hex');
    uploaded.push(await uploadOne(file, dir, key, visit));
  }
  return { folderUrl: `https://drive.google.com/drive/folders/${dir.id}`, uploaded };
}
