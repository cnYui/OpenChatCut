import { createHash } from 'node:crypto';
import { CREATE_PRODUCTION_TASK, LIST_PRODUCTION_TASKS, PRODUCTION_STATUSES, UPDATE_PRODUCTION_TASK } from '../shared/production-task-tools.ts';
import { resolveTaskUploadFiles, uploadTaskMedia } from './google-drive-upload.ts';
import { maitianOrigin, maitianTasks } from './maitian-connection.ts';

interface Task { id: string; title: string; revision: number; materialState: string; driveFolder: string; dueDate: string }
type Input = Record<string, unknown>;
type Media = {kind: 'none'} | {kind: 'drive'; url: string} | {kind: 'local'; localPaths: string[]; assetIds: string[]};

const asRecord = (value: unknown): Input => value && typeof value === 'object' && !Array.isArray(value) ? value as Input : {};
const trimmed = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const day = (ms: number) => new Date(ms + 8 * 60 * 60_000).toISOString().slice(0, 10);
const taskUrl = () => new URL('/p#/calendar', maitianOrigin()).href;
const fields = ['title', 'notes', 'dueDate', 'dueTime', 'assignee', 'status', 'publishedUrl'] as const;
const activeUploads = new Map<string, Promise<unknown>>();

function media(value: unknown, required: boolean): Media | undefined {
  const input = asRecord(value);
  if (value === undefined && !required) return undefined;
  if (input.kind === 'none') return { kind: 'none' };
  if (input.kind === 'drive' && trimmed(input.url)) return { kind: 'drive', url: trimmed(input.url) };
  if (input.kind === 'local' && input.confirmUpload === true) {
    const paths = input.localPaths ?? [], assets = input.assetIds ?? [];
    if (Array.isArray(paths) && Array.isArray(assets) && paths.length + assets.length > 0 && paths.length + assets.length <= 20
      && [...paths, ...assets].every(value => typeof value === 'string' && !!value.trim())) {
      return { kind: 'local', localPaths: paths, assetIds: assets };
    }
  }
  throw new Error('请先问用户是否有素材。有 Drive 链接就提供链接，有本机文件就确认要上传的具体文件，没有素材就明确选择暂无');
}

function fieldsOf(args: Input) {
  return Object.fromEntries(fields.filter(key => Object.hasOwn(args, key)).map(key => [key, trimmed(args[key])]));
}

function materialFields(choice?: Media) {
  if (!choice) return {};
  return choice.kind === 'drive' ? { materialState: 'drive', driveFolder: choice.url }
    : choice.kind === 'local' ? { materialState: 'uploading' } : { materialState: 'none', driveFolder: '' };
}

function result(task: Task, extra: Input = {}) { return { ok: true, task, calendarUrl: taskUrl(), ...extra }; }

async function uploadAndAttach(task: Task, files: Awaited<ReturnType<typeof resolveTaskUploadFiles>>, signal?: AbortSignal) {
  const active = activeUploads.get(task.id);
  if (active) return active;
  const work = (async () => {
    try {
      const uploaded = await uploadTaskMedia(task.id, task.title, files, signal);
      const latest = await maitianTasks<Task>({ id: task.id });
      if (latest.materialState !== 'uploading') {
        return { ok: false, task: latest, calendarUrl: taskUrl(), folderUrl: uploaded.folderUrl,
          error: '上传期间任务的素材设置已变更，已保留最新设置。请核对后再关联上传目录。' };
      }
      const saved = await maitianTasks<Task>({ id: task.id }, { revision: latest.revision, materialState: 'drive', driveFolder: uploaded.folderUrl });
      return result(saved, { uploaded: uploaded.uploaded.map(file => ({ id: file.id, name: file.name })) });
    } catch (error) {
      return { ok: false, task, calendarUrl: taskUrl(), uploadPending: true, error: error instanceof Error ? error.message : String(error) };
    }
  })();
  activeUploads.set(task.id, work);
  try { return await work; } finally { if (activeUploads.get(task.id) === work) activeUploads.delete(task.id); }
}

export async function runProductionTaskTool(name: string, args: Input, projectId?: string, signal?: AbortSignal): Promise<unknown> {
  if (name === LIST_PRODUCTION_TASKS) {
    if (trimmed(args.taskId)) return result(await maitianTasks<Task>({ id: trimmed(args.taskId) }));
    const now = Date.now();
    const from = trimmed(args.from) || day(now);
    const start = Date.parse(`${from}T00:00:00+08:00`);
    if (!Number.isFinite(start)) throw new Error('请输入 YYYY-MM-DD 格式的起始日期');
    const to = trimmed(args.to) || day(start + 27 * 864e5);
    return { ...await maitianTasks<{ tasks: Task[] }>({ from, to }), from, to, calendarUrl: taskUrl() };
  }
  if (name === CREATE_PRODUCTION_TASK) {
    const values = fieldsOf(args);
    const missing: string[] = fields.slice(0, 6).filter(key => !values[key]);
    if (args.materials === undefined) missing.push('materials');
    if (missing.length) return { error: '请先向用户询问缺失项，再创建制作任务', missingFields: missing };
    if (!PRODUCTION_STATUSES.some(status => status === values.status)) throw new Error('请确认制作状态');
    const choice = media(args.materials, true);
    const files = choice?.kind === 'local' ? await resolveTaskUploadFiles(choice.localPaths, choice.assetIds, projectId) : [];
    const key = createHash('sha256').update(JSON.stringify([values, choice, projectId ?? ''])).digest('hex').slice(0, 32);
    const createId = `${key.slice(0, 8)}-${key.slice(8, 12)}-${key.slice(12, 16)}-${key.slice(16, 20)}-${key.slice(20)}`;
    const task = await maitianTasks<Task>({ createId }, { ...values, ...materialFields(choice) });
    return files.length && task.materialState === 'uploading' ? uploadAndAttach(task, files, signal) : result(task);
  }
  if (name !== UPDATE_PRODUCTION_TASK || !trimmed(args.taskId) || !Number.isSafeInteger(args.revision)) throw new Error('请先查询制作任务编号和版本');
  const changes = asRecord(args.changes), values = fieldsOf(changes), choice = media(changes.materials, false);
  if (!Object.keys(values).length && !choice) throw new Error('请提供要更新的任务字段');
  const files = choice?.kind === 'local' ? await resolveTaskUploadFiles(choice.localPaths, choice.assetIds, projectId) : [];
  const task = await maitianTasks<Task>({ id: trimmed(args.taskId) }, { revision: args.revision, ...values, ...materialFields(choice) });
  return files.length ? uploadAndAttach(task, files, signal) : result(task);
}
