import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import { readJson } from '../agent-runs/request.ts';
import { clientErrorMessage } from '../error-scrub.ts';
import { beginDriveAuth, disconnectDrive, driveAuthStatus } from '../google-drive-auth.ts';
import { driveCachePath, driveFolderConfig, importDriveMedia, listDriveMedia } from '../google-drive-media.ts';
import { resolveUploadFile, uploadDir, uploadNameOfSource } from '../media-dir.ts';
import { projectStoreHttpAuthorized, projectStoreReadAuthorized } from '../project-store-http-auth.ts';

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(value));
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const route = new URL(req.url ?? '/', 'http://openchatcut.invalid');
  const read = req.method === 'GET';
  if (!(read ? projectStoreReadAuthorized(req) : projectStoreHttpAuthorized(req))) return json(res, 403, { error: '仅支持本机编辑器' });
  const name = route.pathname.slice('/api/drive-media/'.length);
  if (read && name === 'status') return json(res, 200, {
    ...await driveAuthStatus(), folderConfigured: !!driveFolderConfig(), uploadsPath: uploadDir(), cachePath: driveCachePath(),
  });
  if (read && name === 'files') {
    const folderId = route.searchParams.get('folderId') || undefined, pageToken = route.searchParams.get('pageToken') || undefined;
    const query = route.searchParams.get('query') || undefined;
    if ((pageToken?.length ?? 0) > 2500) return json(res, 400, { error: '分页参数无效' });
    return json(res, 200, await listDriveMedia({ folderId, pageToken, query }));
  }
  if (req.method !== 'POST') return json(res, 405, { error: '请求方法不支持' });
  if (name === 'connect') return json(res, 200, await beginDriveAuth((await readJson(req, 2048)).upload === true));
  if (name === 'disconnect') { await disconnectDrive(); return json(res, 200, { ok: true }); }
  const payload = await readJson(req, 2 * 1024 * 1024).catch(() => null);
  if (!payload) return json(res, 400, { error: '请求格式无效' });
  if (name === 'locations') {
    const sources = payload.sources;
    if (!Array.isArray(sources) || sources.length > 200 || !sources.every(source => typeof source === 'string' && source.length < 4096)) return json(res, 400, { error: '素材位置请求无效' });
    return json(res, 200, { locations: sources.map((source: string) => {
      const diskName = uploadNameOfSource(source);
      return { source, localPath: diskName ? resolveUploadFile(diskName) : null };
    }) });
  }
  if (name !== 'import') return json(res, 404, { error: '接口不存在' });
  if (typeof payload.fileId !== 'string' || (payload.version !== undefined && typeof payload.version !== 'string')
      || (payload.knownHashes !== undefined && !Array.isArray(payload.knownHashes))
      || (payload.cachedOnly !== undefined && typeof payload.cachedOnly !== 'boolean')) return json(res, 400, { error: 'Drive 导入参数无效' });
  const abort = new AbortController();
  res.once('close', () => abort.abort());
  res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
  res.flushHeaders();
  const emit = (message: object) => { if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(message) + '\n'); };
  try {
    const result = await importDriveMedia({ fileId: payload.fileId, version: payload.version, knownHashes: payload.knownHashes, cachedOnly: payload.cachedOnly }, {
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(60 * 60_000)]),
      progress: progress => emit({ progress }),
    });
    emit({ result });
  } catch (error) { if (!abort.signal.aborted) emit({ error: clientErrorMessage(error) }); }
  finally { if (!res.destroyed) res.end(); }
}

export function driveMediaPlugin(): Plugin {
  return { name: 'openchatcut-drive-media', configureServer(server) {
    server.middlewares.use((req, res, next) => {
      if (!req.url?.startsWith('/api/drive-media/')) return next();
      void handle(req, res).catch(error => {
        if (!res.headersSent && !res.destroyed) json(res, 400, { error: clientErrorMessage(error) });
        else if (!res.destroyed) res.end();
      });
    });
  } };
}
