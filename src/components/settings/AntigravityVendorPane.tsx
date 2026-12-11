import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useT } from '../../i18n/locale';
import { VendorIcon } from './vendorIcons';
import { fieldCardBox, input, pane, testBtn, testRow } from './settingsVendorPane.styles';

interface Status { installed: boolean; ready?: boolean; version?: string; error?: string }
interface Permission { id: string; title: string }

export function AntigravityVendorPane({ projectId }: { projectId?: string }) {
  const t = useT();
  const [status, setStatus] = useState<Status>();
  const [checking, setChecking] = useState(true);
  const [running, setRunning] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [result, setResult] = useState('');
  const [error, setError] = useState('');
  const [permissions, setPermissions] = useState<Permission[]>([]);
  const turn = useRef<AbortController | null>(null);
  const probe = useRef<AbortController | null>(null);

  const refresh = async () => {
    probe.current?.abort();
    const controller = new AbortController();
    probe.current = controller;
    setChecking(true);
    try {
      const response = await fetch('/api/antigravity/status', { signal: controller.signal });
      if (!response.ok) throw new Error(t('无法检测 Antigravity CLI'));
      setStatus(await response.json() as Status);
    } catch (cause) {
      if (!controller.signal.aborted) setStatus({ installed: false, error: cause instanceof Error ? cause.message : String(cause) });
    } finally { if (!controller.signal.aborted) setChecking(false); }
  };
  useEffect(() => {
    void refresh();
    return () => { probe.current?.abort(); turn.current?.abort(); };
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!prompt.trim() || !projectId || turn.current) return;
    const controller = new AbortController();
    turn.current = controller;
    setError(''); setResult(''); setPermissions([]); setRunning(true);
    let complete = false;
    const consume = (line: string) => {
      if (!line.trim()) return;
      const event = JSON.parse(line) as { type: string; text?: string; message?: string; id?: string; title?: string };
      if (event.type === 'text' && event.text) setResult(previous => previous + event.text);
      if (event.type === 'permission' && event.id && event.title) {
        const { id, title } = event;
        setPermissions(previous => [...previous, { id, title }]);
      }
      if (event.type === 'done' || event.type === 'error') complete = true;
      if (event.type === 'error') setError(t(event.message || 'Antigravity CLI 未能完成任务。'));
    };
    try {
      const response = await fetch('/api/antigravity/prompt', {
        method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, prompt: prompt.trim() }),
      });
      if (!response.ok || !response.body) throw new Error((await response.json().catch(() => ({}))).error || t('无法连接 Antigravity CLI'));
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let remainder = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          const lines = (remainder + value).split('\n');
          remainder = lines.pop() ?? '';
          lines.forEach(consume);
        }
        consume(remainder);
        if (!complete) throw new Error(t('Antigravity CLI 连接已中断'));
      } finally { await reader.cancel().catch(() => undefined); }
    } catch (cause) { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { turn.current = null; setRunning(false); setPermissions([]); }
  };

  const decide = async (id: string, allow: boolean) => {
    try {
      const response = await fetch('/api/antigravity/permission', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, allow }),
      });
      if (!response.ok) throw new Error(t('授权请求已结束'));
      setPermissions(previous => previous.filter(permission => permission.id !== id));
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };

  return <div style={pane}>
    <div className="cc-antigravity-heading"><VendorIcon vendor="gemini" size={18} /><b>Google · Antigravity CLI</b></div>
    <section style={fieldCardBox} className="cc-antigravity-card">
      <div role="status">{checking ? t('正在检测 Antigravity CLI…') : status?.ready ? t('Antigravity CLI 已就绪') : t(status?.error || '未连接')}{status?.version && ` · ${status.version}`}</div>
      <p>{t('登录或切换 Google 账号')} <code>agy acp --login</code></p>
      <div style={testRow}>
        <button type="button" style={testBtn} disabled={checking || running} onClick={() => void refresh()}>{t('重新检测')}</button>
        {!status?.installed && !checking && <a href="https://antigravity.google/download#antigravity-cli" target="_blank" rel="noopener">{t('安装官方 CLI')}</a>}
      </div>
    </section>
    {projectId ? <form style={fieldCardBox} className="cc-antigravity-card" onSubmit={event => void submit(event)}>
      <label htmlFor="cc-antigravity-prompt">{t('当前工程的剪辑任务')}</label>
      <textarea id="cc-antigravity-prompt" style={input} value={prompt} rows={4} maxLength={8000} disabled={running} onChange={event => setPrompt(event.target.value)} />
      <div style={testRow}>
        <button type="submit" style={testBtn} disabled={checking || !status?.ready || running || !prompt.trim()}>{t('发送给 Antigravity')}</button>
        {running && <button type="button" style={testBtn} onClick={() => turn.current?.abort()}>{t('停止')}</button>}
      </div>
      {permissions.map(permission => <div className="cc-antigravity-permission" key={permission.id}>
        <p>{permission.title}</p><div style={testRow}>
          <button type="button" style={testBtn} onClick={() => void decide(permission.id, true)}>{t('允许一次')}</button>
          <button type="button" style={testBtn} onClick={() => void decide(permission.id, false)}>{t('拒绝')}</button>
        </div>
      </div>)}
      {running && !result && !permissions.length && <p role="status">{t('Antigravity 正在处理…')}</p>}
      {result && <div className="cc-antigravity-result" aria-live="polite">{result}</div>}
      {error && <p role="alert">{error}</p>}
    </form> : <p>{t('打开一个剪辑工程后，即可在这里交给 Antigravity 执行。')}</p>}
  </div>;
}
