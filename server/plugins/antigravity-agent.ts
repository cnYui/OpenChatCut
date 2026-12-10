import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type { Plugin } from 'vite';
import { readJson, requireProjectId } from '../agent-runs/request.ts';
import { externalMcpToken } from '../editor-auth.ts';
import { BUILTIN_CLIENT_HEADER } from '../external-agent/builtin-approval-mode.ts';
import { projectStoreReadAuthorized } from '../project-store-http-auth.ts';

const run = promisify(execFile);
const loginHint = '请在终端运行 agy acp --login 登录 Google 账号，然后重新检测。';
const permissions = new Map<string, (approved: boolean) => void>();

function binary(): string {
  const candidates = process.platform === 'win32'
    ? [join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')]
    : [join(homedir(), '.local', 'bin', 'agy')];
  return candidates.find(existsSync) || (process.platform === 'win32' ? 'agy.exe' : 'agy');
}

function agentEnv(): NodeJS.ProcessEnv {
  const excluded = /^(?:npm_|vite_|openchatcut_|maitian_|electron_run_as_node)|(?:_api_key|_token|_secret|_password|_webhook)$/i;
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !excluded.test(key)));
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function explain(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/authenticat|sign[ -]?in|log[ -]?in|unauthori[sz]ed|\b401\b/i.test(message)) return loginHint;
  if (/ENOENT|not found|not installed|executable/i.test(message)) return '未检测到官方 Antigravity CLI，请安装后重新检测。';
  return message || 'Antigravity CLI 未能完成任务。';
}

type Rpc = Record<string, unknown>;
const object = (value: unknown): Rpc => value && typeof value === 'object' ? value as Rpc : {};

async function acpSession({ signal, mcp, prompt, emit }: {
  signal: AbortSignal;
  mcp?: { url: string; token: string };
  prompt?: string;
  emit: (event: Rpc) => void;
}): Promise<void> {
  const cwd = await mkdtemp(join(tmpdir(), 'occ-agy-'));
  const child = spawn(binary(), ['acp'], { cwd, env: agentEnv(), signal, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
  const pending = new Map<number, { resolve: (value: Rpc) => void; reject: (error: Error) => void }>();
  const waiting = new Set<string>();
  let sequence = 0, ended: Error | undefined, stderr = '';
  const fail = (error: Error) => {
    ended = error;
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  child.stderr.on('data', data => { stderr = (stderr + String(data)).slice(-2000); });
  child.once('error', fail);
  child.stdin.on('error', fail);
  child.once('exit', () => fail(new Error(/auth|sign.in|log.in/i.test(stderr) ? loginHint : 'Antigravity CLI 提前退出，请确认 CLI 版本支持 ACP。')));
  const write = (message: Rpc) => { if (child.stdin.writable) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'); };
  const rpc = (method: string, params: Rpc) => new Promise<Rpc>((resolve, reject) => {
    if (ended) return reject(ended);
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    write({ id, method, params });
  });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    let packet: Rpc;
    try { packet = object(JSON.parse(line)); } catch { return; }
    if (packet.method === 'session/update') {
      const update = object(object(packet.params).update), content = object(update.content);
      if (update.sessionUpdate === 'agent_message_chunk' && content.type === 'text' && typeof content.text === 'string') emit({ type: 'text', text: content.text });
      return;
    }
    if (packet.method === 'session/request_permission') {
      const params = object(packet.params);
      const options = (Array.isArray(params.options) ? params.options : []).map(object);
      const allow = options.find(option => option.kind === 'allow_once');
      if (!prompt || typeof allow?.optionId !== 'string') {
        write({ id: packet.id, result: { outcome: { outcome: 'cancelled' } } });
        return;
      }
      const approvalId = randomUUID();
      waiting.add(approvalId);
      permissions.set(approvalId, approved => {
        permissions.delete(approvalId);
        waiting.delete(approvalId);
        write({ id: packet.id, result: { outcome: approved ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' } } });
      });
      emit({ type: 'permission', id: approvalId, title: String(object(params.toolCall).title || '允许 Antigravity 执行此操作？').slice(0, 300) });
      return;
    }
    if (typeof packet.method === 'string') {
      if (packet.id !== undefined) write({ id: packet.id, error: { code: -32601, message: 'Unsupported ACP client method' } });
      return;
    }
    if (typeof packet.id !== 'number') return;
    const waiter = pending.get(packet.id);
    pending.delete(packet.id);
    if (packet.error) {
      const error = object(packet.error);
      waiter?.reject(new Error(error.code === -32000 || /auth/i.test(String(error.message)) ? loginHint : 'Antigravity CLI 拒绝了 ACP 请求，请检查版本和登录状态。'));
    } else waiter?.resolve(object(packet.result));
  });
  try {
    const initialized = await rpc('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'openchatcut', version: '1.0.0' } });
    if (initialized.protocolVersion !== 1) throw new Error('Antigravity CLI 的 ACP 协议版本不兼容。');
    const mcpServers = mcp ? [{ name: 'openchatcut', type: 'http', url: mcp.url, headers: [
      { name: 'Authorization', value: `Bearer ${mcp.token}` },
      { name: BUILTIN_CLIENT_HEADER, value: 'antigravity-builtin' },
    ] }] : [];
    const session = await rpc('session/new', { cwd, mcpServers });
    if (typeof session.sessionId !== 'string') throw new Error('Antigravity CLI 未返回会话。');
    if (prompt) {
      const result = await rpc('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: prompt }] });
      if (result.stopReason === 'refusal') throw new Error('Antigravity CLI 拒绝了本次任务。');
    }
  } finally {
    for (const id of waiting) permissions.delete(id);
    lines.close();
    child.kill();
    await exited;
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = new URL(req.url || '/', 'http://localhost').pathname;
  if (path === '/api/antigravity/status' && req.method === 'GET') {
    if (!projectStoreReadAuthorized(req)) return json(res, 403, { error: '仅支持本机编辑器' });
    let version: string;
    try { version = (await run(binary(), ['--version'], { windowsHide: true, env: agentEnv(), timeout: 5000 })).stdout.trim(); }
    catch (error) { return json(res, 200, { installed: false, error: explain(error) }); }
    try {
      await acpSession({ signal: AbortSignal.timeout(12000), emit: () => undefined });
      return json(res, 200, { installed: true, ready: true, version });
    } catch (error) { return json(res, 200, { installed: true, ready: false, version, error: explain(error) }); }
  }
  if (req.method !== 'POST') return json(res, 405, { error: '请求方法不支持' });
  const body = await readJson(req, 48_000).catch(() => null);
  if (!body) return json(res, 400, { error: '请求内容无效' });
  if (path === '/api/antigravity/permission') {
    const decide = typeof body.id === 'string' ? permissions.get(body.id) : undefined;
    if (!decide) return json(res, 404, { error: '请求已结束' });
    decide(body.allow === true);
    return json(res, 200, { ok: true });
  }
  if (path !== '/api/antigravity/prompt') return json(res, 404, { error: '请求不支持' });
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!prompt || prompt.length > 8000) return json(res, 400, { error: '任务需为 1 至 8000 字' });
  let projectId: string;
  try { projectId = requireProjectId(body.projectId); } catch { return json(res, 400, { error: '请先打开要剪辑的工程' }); }
  const stop = new AbortController();
  res.once('close', () => stop.abort());
  res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
  res.flushHeaders();
  const emit = (event: Rpc) => { if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(event) + '\n'); };
  try {
    const port = req.socket.localPort;
    const host = req.socket.localFamily === 'IPv6' ? '[::1]' : '127.0.0.1';
    await acpSession({
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(10 * 60_000)]),
      mcp: { url: `http://${host}:${port}/api/external-mcp/mcp`, token: externalMcpToken() },
      prompt: `You are editing the user's OpenChatCut project. Use the openchatcut MCP tools only. Bind the project first with target_project and projectId ${projectId}. For timeline edits use begin_edit_session with manual approval, then present the proposal for the editor to review. Preserve the user's language.\n\nUser request:\n${prompt}`,
      emit,
    });
    emit({ type: 'done' });
  } catch (error) { emit({ type: 'error', message: explain(error) }); }
  finally { if (!res.destroyed) res.end(); }
}

export function antigravityAgentPlugin(): Plugin {
  return { name: 'openchatcut-antigravity', configureServer(server) {
    server.middlewares.use((req, res, next) => {
      if (!req.url?.startsWith('/api/antigravity/')) return next();
      void handle(req, res).catch(() => {
        if (!res.headersSent) json(res, 500, { error: 'Antigravity CLI 暂时不可用' });
        else if (!res.writableEnded) res.end();
      });
    });
  } };
}
