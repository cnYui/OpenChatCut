import type { DirectoryImportedFile } from './directory-import';

export interface DriveMediaSource { readonly fileId: string; readonly version: string; readonly folderId: string }
export interface DriveFolderRef { readonly id: string; readonly name: string; readonly url: string }
export interface DriveMediaEntry extends DriveFolderRef {
  readonly kind: 'folder' | 'video' | 'audio' | 'image' | 'gif' | 'svg';
  readonly version: string;
  readonly size?: number;
  readonly modifiedAt?: string;
  readonly cachedPath?: string;
}
export interface DriveMediaPage {
  readonly path: DriveFolderRef[];
  readonly files: DriveMediaEntry[];
  readonly nextPageToken?: string;
}
export interface DriveMediaImportResult {
  readonly source: DriveMediaSource;
  readonly localPath: string;
  readonly file?: DirectoryImportedFile;
  readonly duplicate: boolean;
}
export interface DriveMediaStatus {
  readonly configured: boolean;
  readonly signedIn: boolean;
  readonly connecting: boolean;
  readonly uploadAuthorized: boolean;
  readonly folderConfigured: boolean;
  readonly uploadsPath: string;
  readonly cachePath: string;
  readonly error?: string;
}
export interface DriveImportRequest { fileId: string; version?: string; knownHashes?: readonly string[]; cachedOnly?: boolean }
export interface DriveImportProgress { stage: 'download' | 'import'; received?: number; total?: number }
