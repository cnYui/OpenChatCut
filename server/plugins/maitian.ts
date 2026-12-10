import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { request, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import { getKey } from '../keystore.ts';
import { resolveUploadFile, uploadNameOfSource } from '../media-dir.ts';
import { readJson } from '../agent-runs/request.ts';
import { PRODUCTION_TASK_NAMES } from '../../shared/production-task-tools.ts';
import { maitianOrigin } from '../maitian-connection.ts';

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const route = new URL(req.url || '/', 'http://openchatcut.invalid');
  if (req.method === 'POST' && route.pathname === '/api/maitian/production-tasks') {
    const body = await readJson(req, 96 * 1024);
    if (typeof body.tool !== 'string' || !PRODUCTION_TASK_NAMES.has(body.tool) || !body.args || typeof body.args !== 'object' || Array.isArray(body.args)) return json(res, 400, { error: '制作任务请求无效' });
    const { runProductionTaskTool } = await import('../production-task-tools.ts');
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try { return json(res, 200, await runProductionTaskTool(body.tool, body.args as Record<string, unknown>, typeof body.projectId === 'string' ? body.projectId : undefined, controller.signal)); }
    catch (error) { return json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
  }
  const id = route.searchParams.get('id') || '';
  const isCheck = req.method === 'HEAD' && route.pathname === '/api/maitian/status';
  if (!isCheck && !(req.method === 'PUT' && route.pathname === '/api/maitian/draft')) return json(res, 404, { error: '请求不支持' });
  const token = getKey('MAITIAN_OPENCHATCUT_TOKEN');
  if (!token) return json(res, 503, { error: '请在设置 → 发布到社交平台 → 麦田填写接入令牌' });
  const name = route.searchParams.get('name') || '';
  if (!isCheck && (!/^[a-f0-9-]{36}$/.test(id) || !name.trim() || name.length > 240)) return json(res, 400, { error: '成片信息无效' });
  const source = route.searchParams.get('source');
  let file: string | null = null;
  let length = req.headers['content-length'];
  if (!isCheck && source) {
    const upload = uploadNameOfSource(source);
    file = upload?.toLowerCase().endsWith('.mp4') ? resolveUploadFile(upload) : null;
    if (!file) return json(res, 404, { error: '找不到导出的 MP4 成片' });
    const info = await stat(file);
    if (!info.isFile()) return json(res, 404, { error: '找不到导出的 MP4 成片' });
    length = String(info.size);
  } else if (!isCheck && req.headers['content-type'] !== 'video/mp4') {
    return json(res, 415, { error: '请发送 MP4 成片' });
  }
  const target = new URL('/api/openchatcut/import', maitianOrigin());
  if (!isCheck) target.search = new URLSearchParams({ id, name }).toString();
  await new Promise<void>((resolve) => {
    const upstream = request(target, {
      method: isCheck ? 'HEAD' : 'PUT',
      headers: { authorization: `Bearer ${token}`, ...(!isCheck && { 'content-type': 'video/mp4' }), ...(length && { 'content-length': length }) },
    }, response => {
      const status = response.statusCode || 502;
      if (response.headers['content-type']?.startsWith('application/json') || isCheck && status === 204) {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
          ...(isCheck && status === 204 && { 'x-maitian-origin': target.origin }) });
        response.pipe(res);
      } else {
        response.resume();
        json(res, 502, { error: '当前端口的服务不支持 OpenChatCut 导入' });
      }
    });
    const input = file ? createReadStream(file) : isCheck ? null : req;
    upstream.setTimeout(isCheck ? 5000 : 60000, () => upstream.destroy(new Error('Maitian timed out')));
    upstream.once('error', () => {
      if (!res.headersSent && !res.destroyed) json(res, 502, { error: '无法连接麦田，请检查本地服务、端口和令牌' });
      else if (!res.writableEnded) res.destroy();
    });
    res.once('close', () => {
      upstream.destroy();
      if (file) input?.destroy();
      else req.resume();
      resolve();
    });
    if (!input) upstream.end();
    else {
      input.once('error', (error: Error) => upstream.destroy(error));
      input.pipe(upstream);
    }
  });
}

export function maitianPlugin(): Plugin {
  return { name: 'openchatcut-maitian', configureServer(server) {
    server.middlewares.use((req, res, next) => {
      if (!req.url?.startsWith('/api/maitian/')) return next();
      void handle(req, res).catch(error => {
        if (!res.headersSent && !res.destroyed) json(res, 500, { error: error.message });
      });
    });
  } };
}
