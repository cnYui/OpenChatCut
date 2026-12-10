import { request } from 'node:http';
import { getKey } from './keystore.ts';

export function maitianOrigin(): URL {
  const port = Number(getKey('MAITIAN_PORT') || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('麦田端口无效，请检查发布设置');
  return new URL(`http://127.0.0.1:${port}`);
}

export function maitianTasks<T>(params: Record<string, string>, body?: object): Promise<T> {
  const token = getKey('MAITIAN_OPENCHATCUT_TOKEN');
  if (!token) throw new Error('请在设置 → 发布到社交平台 → 麦田填写接入令牌');
  const target = new URL('/api/openchatcut/production-tasks', maitianOrigin());
  target.search = new URLSearchParams(params).toString();
  const content = body ? JSON.stringify(body) : undefined;
  return new Promise((resolve, reject) => {
    const req = request(target, { method: body ? 'POST' : 'GET', headers: {
      authorization: `Bearer ${token}`,
      ...(content && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(content) }),
    } }, res => {
      let chunks = '', bytes = 0;
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 5 * 1024 * 1024) { req.destroy(new Error('麦田返回了过多制作任务，请缩小查询日期范围')); return; }
        chunks += chunk;
      });
      res.once('error', reject);
      res.once('end', () => {
        let response: unknown;
        try { response = JSON.parse(chunks); } catch { reject(new Error('麦田未返回有效制作任务，请检查版本和端口')); return; }
        if (!res.statusCode || res.statusCode >= 400) {
          const detail = response as { error?: unknown } | null;
          reject(new Error(typeof detail?.error === 'string' ? detail.error : '麦田制作任务请求失败'));
        } else resolve(response as T);
      });
    });
    req.setTimeout(12_000, () => req.destroy(new Error('连接麦田制作日历超时')));
    req.once('error', () => reject(new Error('无法连接本机麦田制作日历，请检查服务和接入设置')));
    req.end(content);
  });
}
