import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { getKey } from './keystore.ts';
import { atomicWriteFile } from './plugins/project-store-durable.ts';
import { runtimeProfile } from './runtime-profile.ts';

const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const DRIVE_READONLY = 'https://www.googleapis.com/auth/drive.readonly';
const DRIVE_WRITE = 'https://www.googleapis.com/auth/drive';
const sessionFile = () => join(runtimeProfile().authDir, 'google-drive-oauth.json');

interface DriveSession { clientId: string; refreshToken: string; writable?: boolean }
interface AccessToken { value: string; expiry: number; clientId: string; writable: boolean }
let token: AccessToken | undefined, inFlight: Promise<AccessToken> | undefined;
let connectionError = '';
let cancelConnect: (() => void) | undefined;
let authEpoch = 0;
let sessionWrites = Promise.resolve();

function writeSessionInOrder(mutation: () => Promise<void>): Promise<void> {
  const next = sessionWrites.then(mutation, mutation);
  sessionWrites = next.catch(() => undefined);
  return next;
}

function credentials() {
  return { clientId: getKey('GOOGLE_DRIVE_CLIENT_ID'), clientSecret: getKey('GOOGLE_DRIVE_CLIENT_SECRET') };
}

async function readSession(): Promise<DriveSession | null> {
  try {
    const value = JSON.parse(await readFile(sessionFile(), 'utf8')) as Partial<DriveSession>;
    return typeof value.clientId === 'string' && typeof value.refreshToken === 'string' && value.refreshToken
      ? { clientId: value.clientId, refreshToken: value.refreshToken, writable: value.writable === true } : null;
  } catch { return null; }
}

export async function driveAuthStatus() {
  const { clientId, clientSecret } = credentials();
  const saved = await readSession();
  return {
    configured: !!clientId && !!clientSecret,
    signedIn: !!clientId && saved?.clientId === clientId,
    uploadAuthorized: !!clientId && saved?.clientId === clientId && saved.writable === true,
    connecting: !!cancelConnect,
    ...(connectionError ? { error: connectionError } : {}),
  };
}

async function exchange(values: Record<string, string>, clientId: string, clientSecret: string, retainedWrite = false) {
  const response = await fetch(TOKEN, {
    method: 'POST', signal: AbortSignal.timeout(20_000), redirect: 'error',
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...values }),
  });
  const result = await response.json().catch(() => ({})) as { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; error?: string };
  if (!response.ok || !result.access_token) {
    throw new Error(result.error === 'invalid_grant' ? 'Google Drive 授权已失效，请重新连接' : 'Google Drive 授权失败，请检查桌面应用 OAuth 配置');
  }
  const scopes = result.scope?.split(/\s+/);
  if (scopes && !scopes.includes(DRIVE_READONLY) && !scopes.includes(DRIVE_WRITE)) throw new Error('请在 Google 授权页允许读取 Drive 文件');
  const access = { value: result.access_token, expiry: Date.now() + (result.expires_in ?? 3600) * 1000, clientId,
    writable: scopes ? scopes.includes(DRIVE_WRITE) : retainedWrite };
  return { access, refreshToken: result.refresh_token };
}

export async function driveAccessToken(requireUpload = false): Promise<string> {
  const { clientId, clientSecret } = credentials();
  if (!clientId || !clientSecret) throw new Error('请在设置中配置 Google Drive 的桌面应用 OAuth');
  if (token?.clientId === clientId && token.expiry > Date.now() + 60_000) {
    if (requireUpload && !token.writable) throw new Error('请在 Google Drive 设置中授权上传素材');
    return token.value;
  }
  const saved = await readSession();
  if (saved?.clientId !== clientId) throw new Error('请先在 OpenChatCut 连接 Google Drive');
  if (requireUpload && !saved.writable) throw new Error('请在 Google Drive 设置中授权上传素材');
  const epoch = authEpoch;
  const refresh = inFlight ?? exchange({ grant_type: 'refresh_token', refresh_token: saved.refreshToken }, clientId, clientSecret, saved.writable)
    .then(result => result.access);
  inFlight = refresh;
  try {
    const access = await refresh;
    if (epoch !== authEpoch || access.clientId !== clientId) throw new Error('Drive 登录已变更，请重试');
    token = access;
    if (requireUpload && !access.writable) throw new Error('请在 Google Drive 设置中授权上传素材');
    return access.value;
  } finally { if (inFlight === refresh) inFlight = undefined; }
}

function statesMatch(a: string, b: string): boolean {
  const first = Buffer.from(a), second = Buffer.from(b);
  return first.length === second.length && timingSafeEqual(first, second);
}

export async function beginDriveAuth(upload = false): Promise<{ authUrl: string }> {
  const { clientId, clientSecret } = credentials();
  if (!clientId || !clientSecret) throw new Error('请先保存 Google Drive OAuth 客户端 ID 和密钥');
  cancelConnect?.();
  connectionError = '';
  const state = randomBytes(32).toString('base64url'), verifier = randomBytes(32).toString('base64url');
  const epoch = ++authEpoch;
  let redirectUri: string, waiting = true;
  const listener = createServer(async (req, res) => {
    let url: URL;
    try { url = new URL(req.url || '/', 'http://127.0.0.1'); }
    catch { res.writeHead(400).end(); return; }
    const code = url.searchParams.get('code');
    if (req.method !== 'GET' || url.pathname !== '/oauth/google-drive' || !statesMatch(url.searchParams.get('state') ?? '', state) || !waiting) {
      res.writeHead(404).end();
      return;
    }
    waiting = false;
    let success = false;
    try {
      if (!code) throw new Error('Google Drive 授权已取消');
      const result = await exchange({ code, code_verifier: verifier, redirect_uri: redirectUri, grant_type: 'authorization_code' }, clientId, clientSecret);
      if (epoch !== authEpoch || credentials().clientId !== clientId || credentials().clientSecret !== clientSecret) throw new Error('OAuth 配置已变更，请重新连接');
      if (!result.refreshToken) throw new Error('Google 未返回离线授权，请重新连接并允许读取 Drive');
      if (upload && !result.access.writable) throw new Error('Google 未授予 Drive 上传权限，请重新授权');
      await writeSessionInOrder(async () => {
        if (epoch !== authEpoch) throw new Error('已取消 Google Drive 连接');
        const path = sessionFile();
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await atomicWriteFile(path, JSON.stringify({ clientId, refreshToken: result.refreshToken, writable: result.access.writable }), { mode: 0o600 });
        if (epoch === authEpoch) token = result.access;
      });
      if (epoch !== authEpoch) throw new Error('已取消 Google Drive 连接');
      success = true;
    } catch (error) {
      if (epoch === authEpoch) connectionError = error instanceof Error ? error.message : 'Google Drive 授权失败';
    } finally {
      res.writeHead(success ? 200 : 400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', connection: 'close' });
      res.end(success ? 'Google Drive 已连接，可以关闭此页并返回 OpenChatCut。' : '未连接 Google Drive，请返回 OpenChatCut 检查设置并重试。');
      finish();
    }
  });
  const finish = () => {
    waiting = false;
    clearTimeout(timeout);
    listener.close();
    if (cancelConnect === finish) cancelConnect = undefined;
  };
  const timeout = setTimeout(() => {
    if (epoch === authEpoch) { connectionError = 'Google Drive 授权等待超时，请重新连接'; authEpoch += 1; }
    finish();
  }, 5 * 60_000).unref();
  cancelConnect = finish;
  try {
    await new Promise<void>((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve); });
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('无法启动 Google 登录回调');
    redirectUri = `http://127.0.0.1:${address.port}/oauth/google-drive`;
    const authUrl = new URL(AUTH);
    authUrl.search = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: upload ? DRIVE_WRITE : DRIVE_READONLY,
      access_type: 'offline', prompt: 'consent select_account', state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    }).toString();
    return { authUrl: authUrl.href };
  } catch (error) { finish(); throw error; }
}

export async function disconnectDrive(): Promise<void> {
  ++authEpoch;
  cancelConnect?.();
  connectionError = '';
  token = undefined;
  inFlight = undefined;
  await writeSessionInOrder(() => unlink(sessionFile()).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; }));
}
