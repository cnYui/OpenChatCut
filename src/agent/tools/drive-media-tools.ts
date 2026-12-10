import type { DriveImportRequest, DriveMediaImportResult, DriveMediaPage } from '../../../shared/drive-media';
import { driveMediaAsset, importDriveMediaInEditor, listDriveMediaInEditor } from '../../media/driveMediaApi';
import type { AgentContext } from '../context';
import type { AgentToolSchema } from '../tool-schema';

export const LIST_DRIVE_MEDIA = 'list_google_drive_media';
export const IMPORT_DRIVE_MEDIA = 'import_google_drive_media';
export const DRIVE_MEDIA_SCHEMAS: AgentToolSchema[] = [
  {
    name: LIST_DRIVE_MEDIA,
    description: 'List folders and editable media in the configured Google Drive media folder for this OpenChatCut installation. Omit folderId to start at the configured root. Use file and folder IDs from results and follow nextPageToken to continue the current folder. This only reads Drive metadata.',
    input_schema: { type: 'object', properties: {
      folderId: { type: 'string', maxLength: 180 }, query: { type: 'string', maxLength: 120 }, pageToken: { type: 'string', maxLength: 2500 },
    } },
  },
  {
    name: IMPORT_DRIVE_MEDIA,
    description: 'Download one video, audio file or image from the configured Google Drive media folder into the editor’s local cache, then add it to the current OpenChatCut project media pool. Pass a fileId from list_google_drive_media. Pass its version to protect against the source changing. Review the current edit session before relying on a newly added asset. Returns the local file path and imported asset ID.',
    input_schema: { type: 'object', properties: {
      fileId: { type: 'string', minLength: 1, maxLength: 180 }, version: { type: 'string', maxLength: 180 },
    }, required: ['fileId'] },
  },
];
export const DRIVE_MEDIA_TOOL_NAMES = new Set(DRIVE_MEDIA_SCHEMAS.map(tool => tool.name));

interface DriveMediaHost {
  list(input: { folderId?: string; pageToken?: string; query?: string }): Promise<DriveMediaPage>;
  import(input: DriveImportRequest): Promise<DriveMediaImportResult>;
}

export async function executeDriveMediaTool(name: string, args: Record<string, unknown>, ctx: AgentContext, host: DriveMediaHost): Promise<unknown> {
  try {
    if (name === LIST_DRIVE_MEDIA) return { ok: true, ...await host.list({
      folderId: typeof args.folderId === 'string' ? args.folderId : undefined,
      pageToken: typeof args.pageToken === 'string' ? args.pageToken : undefined,
      query: typeof args.query === 'string' ? args.query : undefined,
    }) };
    if (name !== IMPORT_DRIVE_MEDIA || typeof args.fileId !== 'string' || !args.fileId) return { error: 'fileId is required' };
    const projectId = ctx.getProjectId?.();
    if (!projectId) return { error: 'Open a project before importing Google Drive media.' };
    const knownHashes = ctx.getDoc().assets.map(asset => asset.sourceContentHash).filter((hash): hash is string => !!hash);
    const result = await host.import({ fileId: args.fileId, version: typeof args.version === 'string' ? args.version : undefined, knownHashes });
    if (ctx.getProjectId?.() !== projectId) return { error: 'The active project changed during import.', localPath: result.localPath };
    const existing = ctx.getDoc().assets.find(asset => asset.googleDrive?.fileId === result.source.fileId && asset.googleDrive.version === result.source.version);
    const asset = existing ?? await driveMediaAsset(result, ctx.getState().fps);
    if (asset && !existing) ctx.commands.addAsset(asset);
    return { ok: true, duplicate: !!existing || result.duplicate, localPath: result.localPath, source: result.source,
      ...(asset && { asset: { id: asset.id, name: asset.name, kind: asset.kind, src: asset.src } }) };
  } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
}

export function execEditorDriveMediaTool(name: string, args: Record<string, unknown>, ctx: AgentContext): Promise<unknown> {
  return executeDriveMediaTool(name, args, ctx, {
    list: listDriveMediaInEditor,
    import: input => importDriveMediaInEditor(input, { signal: AbortSignal.timeout(280_000) }),
  });
}
