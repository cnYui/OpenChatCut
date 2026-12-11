import type { AgentToolSchema } from '../src/agent/tool-schema';

export const PRODUCTION_STATUSES = ['planned', 'editing', 'review', 'done', 'published', 'cancelled'] as const;
export const LIST_PRODUCTION_TASKS = 'list_production_tasks';
export const CREATE_PRODUCTION_TASK = 'create_production_task';
export const UPDATE_PRODUCTION_TASK = 'update_production_task';

const date = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
const material = {
  type: 'object', description: 'Ask whether the user has source material. Record none only after they say there is none. Use drive for an existing file or folder URL, or local to upload only the explicitly provided media into the company Drive.',
  oneOf: [
    { properties: { kind: { const: 'none' } }, required: ['kind'], additionalProperties: false },
    { properties: { kind: { const: 'drive' }, url: { type: 'string', maxLength: 1500 } }, required: ['kind', 'url'], additionalProperties: false },
    { properties: {
      kind: { const: 'local' }, confirmUpload: { const: true },
      localPaths: { type: 'array', items: { type: 'string', maxLength: 2500 }, maxItems: 20 },
      assetIds: { type: 'array', items: { type: 'string', maxLength: 180 }, maxItems: 20 },
    }, required: ['kind', 'confirmUpload'], additionalProperties: false },
  ],
};
const fields = {
  title: { type: 'string', minLength: 1, maxLength: 120 },
  notes: { type: 'string', minLength: 1, maxLength: 2500, description: 'Specific editing task, acceptance criteria or content brief provided by the user.' },
  dueDate: date,
  dueTime: { type: 'string', pattern: '^(?:[01]\\d|2[0-3]):[0-5]\\d$', description: 'Exact delivery time in Beijing local time (UTC+08:00).' },
  assignee: { type: 'string', minLength: 1, maxLength: 60 },
  status: { type: 'string', enum: [...PRODUCTION_STATUSES], description: 'Use the status stated by the user. done means finished editing; published means the work has already been posted.' },
  materials: material,
  publishedUrl: { type: 'string', maxLength: 1500 },
};

export const PRODUCTION_TASK_SCHEMAS: AgentToolSchema[] = [
  { name: LIST_PRODUCTION_TASKS, description: 'Read Maitian production tasks by taskId, or list a date range in Beijing time. A range defaults to today through 27 days ahead. Returns the calendar task’s revision for updates.', input_schema: {
    type: 'object', properties: { taskId: { type: 'string', maxLength: 36 }, from: date, to: date },
  } },
  { name: CREATE_PRODUCTION_TASK, description: 'Create a production calendar task in Maitian. Ask the user for specific editing instructions, the date and time in Beijing, assignee, status and whether they have materials before calling. Never invent missing answers. If the user supplies an existing Drive link, attach it. If they explicitly ask to upload specified local files or project assets, use local and confirmUpload true. Wait for the result and relay any pending upload. Creation does not publish a video.', input_schema: {
    type: 'object', properties: fields, required: ['title', 'notes', 'dueDate', 'dueTime', 'assignee', 'status', 'materials'],
  } },
  { name: UPDATE_PRODUCTION_TASK, description: 'Update an existing production task in Maitian. Read the task first to get its revision, then pass only requested changes. Set done when editing is finished; set published only after the user or platform confirms publication. Supply the actual work URL if known. Can attach a Drive link or upload the specified user-authorized local files.', input_schema: {
    type: 'object', properties: { taskId: { type: 'string', maxLength: 36 }, revision: { type: 'integer', minimum: 1 },
      changes: { type: 'object', properties: fields, minProperties: 1, additionalProperties: false },
    }, required: ['taskId', 'revision', 'changes'],
  } },
];
export const PRODUCTION_TASK_NAMES = new Set(PRODUCTION_TASK_SCHEMAS.map(tool => tool.name));
