import type { DragEvent } from 'react';
import type { MediaAsset, TrackKind } from '../editor/types';
import { isTimelineMediaAssetKind } from '../editor/mediaTypes';
import { setEditorDrag } from '../editor/editorDrag';
import type { DriveMediaEntry } from '../../shared/drive-media';

const MEDIA_DRAG_MIME = 'application/x-openchatcut-media-asset';
const CACHED_DRIVE_DRAG_MIME = 'application/x-openchatcut-drive-cache';
const MEDIA_DRAG_KIND_MIME: Record<'video' | 'audio', string> = {
  video: 'application/x-openchatcut-media-video',
  audio: 'application/x-openchatcut-media-audio',
};
const MAX_ASSET_ID_LENGTH = 200;

interface MediaDragPayload {
  v: 1;
  assetId: string;
}

export function mediaAssetTrackKind(asset: Pick<MediaAsset, 'kind'>): 'video' | 'audio' | null {
  if (!isTimelineMediaAssetKind(asset.kind)) return null;
  return asset.kind === 'audio' ? 'audio' : 'video';
}

export function setMediaAssetDrag(
  event: DragEvent,
  asset: Pick<MediaAsset, 'id' | 'kind' | 'name'>,
  assetIds?: readonly string[],
): void {
  const kind = mediaAssetTrackKind(asset);
  setEditorDrag(event, {
    source: 'media',
    id: asset.id,
    assetIds: assetIds ? [...assetIds] : undefined,
    name: asset.name,
    assetKind: asset.kind,
  });
  event.dataTransfer.setData(MEDIA_DRAG_MIME, JSON.stringify({ v: 1, assetId: asset.id }));
  if (kind) event.dataTransfer.setData(MEDIA_DRAG_KIND_MIME[kind], '1');
  // copyMove: timeline drop uses copy; media-pool folder drop uses move.
  // effectAllowed "copy" alone rejects folder dropEffect "move" in Chromium.
  event.dataTransfer.effectAllowed = 'copyMove';
}

export function hasCompatibleMediaDrag(event: DragEvent, trackKind: TrackKind): boolean {
  if (trackKind !== 'video' && trackKind !== 'audio') return false;
  return Array.from(event.dataTransfer.types ?? []).includes(MEDIA_DRAG_KIND_MIME[trackKind]);
}

export interface CachedDriveMediaDrag {
  fileId: string;
  version: string;
}

export function setCachedDriveMediaDrag(event: DragEvent, file: DriveMediaEntry): void {
  if (!file.cachedPath || file.kind === 'folder') return;
  const kind = file.kind === 'audio' ? 'audio' : 'video';
  event.dataTransfer.setData(CACHED_DRIVE_DRAG_MIME, JSON.stringify({ fileId: file.id, version: file.version }));
  event.dataTransfer.setData(MEDIA_DRAG_KIND_MIME[kind], '1');
  event.dataTransfer.effectAllowed = 'copyMove';
}

export function parseCachedDriveMediaDrag(event: DragEvent): CachedDriveMediaDrag | null {
  const raw = event.dataTransfer.getData(CACHED_DRIVE_DRAG_MIME);
  if (!raw || raw.length > 1024) return null;
  try {
    const value = JSON.parse(raw) as Partial<CachedDriveMediaDrag> | null;
    if (!value || typeof value.fileId !== 'string' || !/^[A-Za-z0-9_-]{1,180}$/.test(value.fileId)
        || typeof value.version !== 'string' || !value.version) return null;
    return { fileId: value.fileId, version: value.version };
  } catch { return null; }
}

export function parseMediaAssetDrag(event: DragEvent): string | null {
  return parseMediaAssetDragText(event.dataTransfer.getData(MEDIA_DRAG_MIME));
}

export function parseMediaAssetDragText(raw: string): string | null {
  if (!raw || raw[0] !== '{') return null;
  try {
    const payload = JSON.parse(raw) as Partial<MediaDragPayload>;
    if (payload.v !== 1 || typeof payload.assetId !== 'string') return null;
    const id = payload.assetId.trim();
    const validCharacters = Array.from(id).every((char) => {
      const code = char.charCodeAt(0);
      return code >= 32 && code !== 127;
    });
    return id && id.length <= MAX_ASSET_ID_LENGTH && validCharacters ? id : null;
  } catch {
    return null;
  }
}

export function canDropMediaAsset(asset: Pick<MediaAsset, 'kind'>, trackKind: TrackKind): boolean {
  return mediaAssetTrackKind(asset) === trackKind;
}
