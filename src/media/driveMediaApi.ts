import type { DriveImportProgress, DriveImportRequest, DriveMediaImportResult, DriveMediaPage, DriveMediaStatus } from '../../shared/drive-media';
import type { MediaAsset } from '../editor/types';
import { directoryFileToAsset } from './directoryImportAsset';

const PATH = '/api/drive-media/';
function post(body?: object): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) };
}

async function json<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(PATH + path, init);
  const value = await response.json().catch(() => null);
  if (!response.ok || !value) throw new Error(value?.error || '无法连接 Drive 素材服务');
  return value as T;
}

export const getDriveMediaStatus = (signal?: AbortSignal) => json<DriveMediaStatus>('status', { signal });
export const connectDriveMedia = (upload = false) => json<{ authUrl: string }>('connect', post({ upload }));
export const disconnectDriveMedia = () => json<{ ok: boolean }>('disconnect', post());

export function listDriveMediaInEditor(input: { folderId?: string; pageToken?: string; query?: string }, signal?: AbortSignal): Promise<DriveMediaPage> {
  const query = new URLSearchParams();
  if (input.folderId) query.set('folderId', input.folderId);
  if (input.pageToken) query.set('pageToken', input.pageToken);
  if (input.query) query.set('query', input.query);
  return json(`files?${query}`, { signal });
}

export async function importDriveMediaInEditor(input: DriveImportRequest, options: { signal?: AbortSignal; progress?: (update: DriveImportProgress) => void } = {}): Promise<DriveMediaImportResult> {
  const response = await fetch(PATH + 'import', { ...post(input), signal: options.signal });
  if (!response.ok || !response.body) throw new Error((await response.json().catch(() => null))?.error || 'Drive 素材导入失败');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let partial = '', result: DriveMediaImportResult | undefined;
  const consume = (line: string) => {
    if (!line.trim()) return;
    const message = JSON.parse(line) as { result?: DriveMediaImportResult; progress?: DriveImportProgress; error?: string };
    if (message.error) throw new Error(message.error);
    if (message.progress) options.progress?.(message.progress);
    if (message.result) result = message.result;
  };
  try {
    for (;;) {
      const read = await reader.read();
      if (read.done) break;
      const lines = (partial + read.value).split('\n');
      partial = lines.pop() ?? '';
      for (const line of lines) consume(line);
    }
    consume(partial);
    if (!result) throw new Error('Drive 素材传输中断，请重试');
    return result;
  } finally { await reader.cancel().catch(() => undefined); }
}

export async function driveMediaAsset(result: DriveMediaImportResult, fps: number): Promise<MediaAsset | null> {
  if (!result.file) return null;
  const asset = await directoryFileToAsset(result.file, fps);
  return { ...asset, originalFilePath: result.localPath, googleDrive: result.source };
}
