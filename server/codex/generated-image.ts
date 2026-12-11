import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { mintUploadReceipt } from '../external-agent/import-token';
import { uploadDir } from '../media-dir';
import { CODEX_HOME } from './app-server';
import type { CodexImageSink } from './turn-manager';

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** Accept only an image saved by this Codex thread, then use the editor's normal upload receipt flow. */
export async function stageCodexImage(image: Parameters<CodexImageSink>[0], projectId: string) {
  if (!/^[\da-f-]{36}$/i.test(image.threadId) || !isAbsolute(image.savedPath)) {
    throw new Error('Invalid Codex image path.');
  }
  const generated = await realpath(join(CODEX_HOME, 'generated_images'));
  const source = await realpath(image.savedPath);
  if (relative(join(generated, image.threadId), dirname(source)) !== '' || !/^exec-[\w-]+\.png$/i.test(basename(source))) {
    throw new Error('The image is outside the Codex thread’s image directory.');
  }
  const handle = await open(source, 'r');
  let data: Buffer;
  try {
    const file = await handle.stat();
    if (!file.isFile() || file.size < 33 || file.size > MAX_IMAGE_BYTES) throw new Error('Invalid Codex image size.');
    data = Buffer.alloc(file.size);
    const { bytesRead } = await handle.read({ buffer: data });
    if (bytesRead !== data.length || !data.subarray(0, 8).equals(PNG_SIGNATURE)
      || data.readUInt32BE(8) !== 13 || data.toString('ascii', 12, 16) !== 'IHDR') {
      throw new Error('Invalid Codex PNG image.');
    }
  } finally {
    await handle.close();
  }
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  if (!width || !height || width > 8192 || height > 8192) throw new Error('Invalid Codex image dimensions.');

  const assetId = randomUUID();
  const name = `codex-${assetId}.png`;
  const directory = uploadDir();
  const part = join(directory, `.${name}.part`);
  const path = `/media/uploads/${name}`;
  const contentHash = createHash('sha256').update(data).digest('hex');
  await mkdir(directory, { recursive: true });
  try {
    await writeFile(part, data, { flag: 'wx' });
    const receipt = mintUploadReceipt({
      sessionId: `sess_${assetId}`, assetId, assetType: 'image', projectId,
      filename: `Codex-${assetId.slice(0, 8)}.png`, method: 'POST', contentType: 'image/png', expectedBytes: data.length,
    }, { path, fileKey: `uploads/${name}`, bytes: data.length, contentHash });
    await rename(part, join(directory, name));
    return { assetId, path, args: { receipt, assetType: 'image', width, height } };
  } finally {
    await unlink(part).catch(() => undefined);
  }
}
