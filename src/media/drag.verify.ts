import assert from 'node:assert/strict';
import type { DragEvent } from 'react';
import { canDropMediaAsset, hasCompatibleMediaDrag, parseCachedDriveMediaDrag, parseMediaAssetDragText, setCachedDriveMediaDrag } from './drag';

assert.equal(parseMediaAssetDragText('{"v":1,"assetId":"asset_1"}'), 'asset_1');
assert.equal(parseMediaAssetDragText('{"v":2,"assetId":"asset_1"}'), null);
assert.equal(parseMediaAssetDragText('{"v":1,"assetId":""}'), null);
assert.equal(parseMediaAssetDragText('not-json'), null);

assert.equal(canDropMediaAsset({ kind: 'image' }, 'video'), true);
assert.equal(canDropMediaAsset({ kind: 'gif' }, 'video'), true);
assert.equal(canDropMediaAsset({ kind: 'audio' }, 'audio'), true);
assert.equal(canDropMediaAsset({ kind: 'image' }, 'audio'), false);
assert.equal(canDropMediaAsset({ kind: 'audio' }, 'video'), false);
assert.equal(canDropMediaAsset({ kind: 'document' }, 'video'), false);
assert.equal(canDropMediaAsset({ kind: 'file' }, 'audio'), false);

const data = new Map<string, string>();
const event = { dataTransfer: {
  setData: (type: string, value: string) => data.set(type, value),
  getData: (type: string) => data.get(type) ?? '',
  get types() { return [...data.keys()]; },
} } as unknown as DragEvent;
const driveVideo = { id: 'drive_clip', version: 'rev1', kind: 'video' as const, name: 'clip.mp4', url: '' };
setCachedDriveMediaDrag(event, driveVideo);
assert.equal(parseCachedDriveMediaDrag(event), null);
setCachedDriveMediaDrag(event, { ...driveVideo, cachedPath: '/cache/clip.mp4' });
assert.deepEqual(parseCachedDriveMediaDrag(event), { fileId: 'drive_clip', version: 'rev1' });
assert.equal(hasCompatibleMediaDrag(event, 'video'), true);
assert.equal(hasCompatibleMediaDrag(event, 'audio'), false);

console.log('media drag: payload validation and track compatibility OK');
