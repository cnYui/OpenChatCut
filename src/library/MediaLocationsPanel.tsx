import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { DriveImportProgress, DriveMediaEntry, DriveMediaPage, DriveMediaStatus } from '../../shared/drive-media';
import { Icon } from '../components/icons';
import { isTimelineMediaAssetKind, type MediaAsset } from '../editor/mediaTypes';
import { useT } from '../i18n/locale';
import { setCachedDriveMediaDrag, setMediaAssetDrag } from '../media/drag';
import { driveMediaAsset, getDriveMediaStatus, importDriveMediaInEditor, listDriveMediaInEditor } from '../media/driveMediaApi';

function sizeLabel(value?: number): string {
  if (value === undefined) return '';
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GiB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
  return `${Math.max(1, Math.round(value / 1024))} KiB`;
}

interface DriveLocationsProps {
  status?: DriveMediaStatus;
  assets: readonly MediaAsset[];
  offlineAssetIds: ReadonlySet<string>;
  fps: number;
  onIngest: (asset: MediaAsset) => void;
  onAdd: (asset: MediaAsset) => void;
  onSettings: () => void;
  notify: (message: string) => void;
}

function DriveLocations({ status, assets, offlineAssetIds, fps, onIngest, onAdd, onSettings, notify }: DriveLocationsProps) {
  const t = useT();
  const [page, setPage] = useState<DriveMediaPage>();
  const [folderId, setFolderId] = useState<string>();
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState<(DriveImportProgress & { id: string }) | null>(null);
  const listing = useRef<AbortController | null>(null), transfer = useRef<AbortController | null>(null);
  const [revision, setRevision] = useState(0);
  const connected = status?.signedIn && status.folderConfigured;

  const load = async (pageToken?: string) => {
    listing.current?.abort();
    const controller = new AbortController();
    listing.current = controller;
    setLoading(true); setError('');
    if (!pageToken) setPage(previous => previous && { path: previous.path, files: [] });
    try {
      const next = await listDriveMediaInEditor({ folderId, query, pageToken }, controller.signal);
      if (controller.signal.aborted) return;
      setPage(previous => {
        if (!pageToken || !previous) return next;
        const seen = new Set(previous.files.map(file => file.id));
        return { ...next, files: [...previous.files, ...next.files.filter(file => !seen.has(file.id))] };
      });
    } catch (cause) { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (listing.current === controller && !controller.signal.aborted) setLoading(false); }
  };

  useEffect(() => {
    if (connected) void load();
    return () => listing.current?.abort();
  }, [connected, folderId, query, revision]);
  useEffect(() => () => transfer.current?.abort(), []);

  const selectFolder = (id: string) => { setFolderId(id); setSearch(''); setQuery(''); };
  const submitSearch = (event: FormEvent) => { event.preventDefault(); setQuery(search.trim()); };
  const download = async (file: DriveMediaEntry) => {
    if (transfer.current) return;
    const controller = new AbortController();
    transfer.current = controller;
    setProgress({ id: file.id, stage: 'download', total: file.size });
    setError('');
    try {
      const knownHashes = assets.map(asset => asset.sourceContentHash).filter((hash): hash is string => !!hash);
      const result = await importDriveMediaInEditor({ fileId: file.id, version: file.version, knownHashes }, { signal: controller.signal,
        progress: update => setProgress({ ...update, id: file.id }),
      });
      const asset = await driveMediaAsset(result, fps);
      if (controller.signal.aborted) return;
      if (asset) onIngest(asset);
      setPage(previous => previous && { ...previous, files: previous.files.map(row => row.id === file.id && row.version === file.version ? { ...row, cachedPath: result.localPath } : row) });
      notify(asset ? t('素材已加入当前工程') : t('相同素材已在当前工程'));
    } catch (cause) { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (transfer.current === controller) { transfer.current = null; setProgress(null); } }
  };

  if (!status) return <p>{t('正在读取 Drive 设置…')}</p>;
  if (!connected) return <div className="cc-media-location-empty">
    <p>{status.signedIn ? t('请选择公司的 Drive 素材文件夹。') : t('连接 Google Drive 后，可浏览并下载公司素材。')}</p>
    <button type="button" onClick={onSettings}>{t('Google Drive 设置')}</button>
  </div>;
  return <>
    <form className="cc-media-location-toolbar" onSubmit={submitSearch}>
      <input type="search" aria-label={t('搜索当前 Drive 目录')} placeholder={t('搜索当前 Drive 目录')} value={search} onChange={event => setSearch(event.target.value)} />
      <button type="submit">{t('搜索')}</button>
      <button type="button" onClick={() => setRevision(value => value + 1)}>{t('刷新')}</button>
      <button type="button" onClick={onSettings} aria-label={t('Google Drive 设置')}><Icon name="sliders" size={13} /></button>
    </form>
    {page && <nav aria-label={t('Drive 文件夹位置')} className="cc-media-location-breadcrumb">
      {page.path.map((folder, i) => <button type="button" key={folder.id} aria-current={i === page.path.length - 1 ? 'location' : undefined} onClick={() => selectFolder(folder.id)}>{folder.name}</button>)}
      <a href={page.path.at(-1)?.url} target="_blank" rel="noopener noreferrer">{t('在 Drive 打开')}</a>
    </nav>}
    {error && <p role="alert">{error}</p>}
    {loading && <p role="status">{t('正在读取 Drive 素材…')}</p>}
    {page && !page.files.length && !loading && !error && <p>{t('当前目录没有可导入的素材')}</p>}
    <ul className="cc-media-location-list">{page?.files.map(file => {
      if (file.kind === 'folder') return <li key={file.id}><button type="button" className="cc-media-location-folder" onClick={() => selectFolder(file.id)}><Icon name="folder" size={15} /><span>{file.name}</span><span aria-hidden>›</span></button></li>;
      const asset = assets.find(value => value.googleDrive?.fileId === file.id && value.googleDrive.version === file.version);
      const timelineAsset = asset && !offlineAssetIds.has(asset.id) && isTimelineMediaAssetKind(asset.kind) ? asset : undefined;
      const updating = progress?.id === file.id ? progress : null;
      const detail = updating ? (updating.stage === 'import' ? t('正在导入素材池…') : updating.total && updating.received !== undefined ? `${Math.round(updating.received / updating.total * 100)}%` : t('正在下载…'))
        : asset ? t('已导入当前工程') : file.cachedPath ? t('已下载到本机') : t('仅在云端');
      return <li key={file.id}>
        <div className="cc-media-location-description" draggable={!!(timelineAsset || file.cachedPath)} onDragStart={event => {
          if (timelineAsset) setMediaAssetDrag(event, timelineAsset);
          else setCachedDriveMediaDrag(event, file);
        }}>
          <strong className="cc-media-location-name" title={file.name}>{file.name}</strong>
          <span className="cc-media-location-detail">{[detail, sizeLabel(file.size)].filter(Boolean).join(' · ')}</span>
          {file.cachedPath && <code title={file.cachedPath}>{file.cachedPath}</code>}
        </div>
        <div className="cc-media-location-actions">{updating ? <button type="button" onClick={() => transfer.current?.abort()}>{t('取消')}</button>
          : timelineAsset ? <button type="button" onClick={() => onAdd(timelineAsset)} title={t('添加到时间线')} aria-label={t('添加到时间线')}><Icon name="plus" size={13} /></button>
          : !asset && <button type="button" disabled={!!progress} onClick={() => void download(file)}>{file.cachedPath ? t('导入工程') : t('下载并导入')}</button>}</div>
      </li>;
    })}</ul>
    {page?.nextPageToken && <button type="button" disabled={loading} onClick={() => void load(page.nextPageToken)}>{t('加载更多')}</button>}
  </>;
}

export function MediaLocationsPanel({ children, ...driveProps }: Omit<DriveLocationsProps, 'status' | 'notify'> & { children: ReactNode }) {
  const t = useT();
  const [tab, setTab] = useState<'local' | 'drive'>('local');
  const [openedDrive, setOpenedDrive] = useState(false);
  const [status, setStatus] = useState<DriveMediaStatus>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    if (!openedDrive) return;
    const controller = new AbortController();
    const refresh = () => { void getDriveMediaStatus(controller.signal).then(result => { setStatus(result); setError(''); }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    }); };
    refresh();
    window.addEventListener('focus', refresh);
    const timer = window.setInterval(refresh, 2500);
    return () => { controller.abort(); window.removeEventListener('focus', refresh); window.clearInterval(timer); };
  }, [openedDrive]);
  return <section className="cc-media-sources" aria-label={t('我的素材')}>
    <div className="cc-media-location-tabs" role="group" aria-label={t('素材来源')}>
      <button type="button" aria-pressed={tab === 'local'} onClick={() => { setNotice(''); setTab('local'); }}>{t('本机')}</button>
      <button type="button" aria-pressed={tab === 'drive'} onClick={() => { setNotice(''); setOpenedDrive(true); setTab('drive'); }}>Google Drive</button>
    </div>
    {notice && <p className="cc-media-status" role="status">{notice}</p>}
    {tab === 'local' && children}
    {openedDrive && <div className="cc-media-locations" hidden={tab !== 'drive'}>
      {error && <p role="alert">{error}</p>}
      <DriveLocations {...driveProps} status={status} notify={setNotice} />
    </div>}
  </section>;
}
