import { useEffect, useState, type ReactNode } from 'react';
import type { DriveMediaStatus } from '../../../shared/drive-media';
import { useT } from '../../i18n/locale';
import { connectDriveMedia, disconnectDriveMedia, getDriveMediaStatus } from '../../media/driveMediaApi';
import { VendorIcon } from './vendorIcons';
import { fieldCardBox, pageNote, pane, testBtn, testRow } from './settingsVendorPane.styles';

export function DriveMediaSettingsPane({ configuration, children }: { configuration: unknown; children: ReactNode }) {
  const t = useT();
  const [status, setStatus] = useState<DriveMediaStatus>();
  const [link, setLink] = useState('');
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const refresh = async (signal?: AbortSignal) => {
    try {
      const next = await getDriveMediaStatus(signal);
      setStatus(next);
      if (!next.connecting) setLink('');
      setError(next.error || '');
    } catch (cause) { if (!signal?.aborted) setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [configuration]);
  useEffect(() => {
    if (!link && !status?.connecting) return;
    const controller = new AbortController();
    const timer = window.setInterval(() => void refresh(controller.signal), 1500);
    return () => { window.clearInterval(timer); controller.abort(); };
  }, [link, status?.connecting]);

  const connect = async (upload = false) => {
    setChecking(true); setError('');
    try { setLink((await connectDriveMedia(upload)).authUrl); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setChecking(false); }
  };

  const disconnect = async () => {
    setChecking(true);
    try { await disconnectDriveMedia(); await refresh(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setChecking(false); }
  };

  return <div style={pane}>
    <div className="cc-antigravity-heading"><VendorIcon vendor="gemini" size={18} /><b>Google Drive</b></div>
    <section style={fieldCardBox} className="cc-drive-settings-card">
      <p style={pageNote}>{t('填写公司 Google Cloud 的桌面应用 OAuth 客户端，启用 Drive API，保存后授权读取素材。')} <a href="https://developers.google.com/workspace/drive/api/quickstart/python#authorize_credentials_for_a_desktop_application" target="_blank" rel="noopener noreferrer">{t('Google 设置说明')}</a></p>
      {children}
      <div style={{ ...testRow, flexWrap: 'wrap' }}>
        <button style={testBtn} type="button" onClick={() => void connect()} disabled={checking || !status?.configured}>{status?.signedIn ? t('切换账号') : t('连接 Google Drive')}</button>
        <button style={testBtn} type="button" onClick={() => void connect(true)} disabled={checking || !status?.configured || !status.folderConfigured}>{t('授权上传素材')}</button>
        {status?.signedIn && <button style={testBtn} type="button" onClick={() => void disconnect()} disabled={checking}>{t('断开连接')}</button>}
        {link && <a href={link} target="_blank" rel="noopener noreferrer">{t('打开 Google 授权页')}</a>}
      </div>
      <div role="status">{error || (link || status?.connecting ? t('等待 Google 授权') : status?.signedIn ? (status.folderConfigured ? (status.uploadAuthorized ? t('Google Drive 已连接，可上传素材') : t('Google Drive 已连接')) : t('已连接，请填写素材文件夹')) : t('未连接 Google Drive'))}</div>
    </section>
  </div>;
}
