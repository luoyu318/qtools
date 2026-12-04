import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, X } from 'lucide-react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { BrandLogo } from './components/BrandLogo';
import { Launcher } from './features/Launcher';
import { SettingsView } from './features/Settings';
import { ToolView } from './features/Tools';
import { PluginView } from './features/PluginView';
import { desktop, errorText, request } from './services/api';
import { useEvent, useTheme } from './hooks';
import { isToolId, type Bootstrap, type PluginLaunch, type Preferences, type ToolId } from './types';

const params = new URLSearchParams(location.search);
const detachedId = params.get('tool');
const detachedPluginSessionId = params.get('pluginSession');

export function App() {
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const [fatal, setFatal] = useState('');
  const [toast, setToast] = useState('');
  const [previewPage, setPreviewPage] = useState<'launcher' | 'settings' | ToolId>('launcher');
  const [pluginLaunch, setPluginLaunch] = useState<PluginLaunch | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const notify = useCallback((message: string) => { clearTimeout(toastTimer.current); setToast(message); toastTimer.current = setTimeout(() => setToast(''), 5000); }, []);
  useTheme(bootstrap?.preferences.theme ?? 'system', bootstrap?.preferences.skin ?? 'classic', bootstrap?.preferences.accentColor ?? '#695CDB');
  useEvent<Preferences>('preferences-changed', preferences => setBootstrap(current => current ? { ...current, preferences } : current));
  useEvent<string>('quit-cancelled', notify);
  useEvent<string>('launch-error', notify);
  useEvent<{ title: string; message: string }>('plugin-notify', value => notify(`${value.title}：${value.message}`));
  useEffect(() => {
    document.body.classList.toggle('browser-preview', !desktop);
    request<Bootstrap>('bootstrap').then(setBootstrap).catch(error => setFatal(errorText(error)));
    return () => clearTimeout(toastTimer.current);
  }, []);
  useEffect(() => {
    if (!desktop || !detachedPluginSessionId) return;
    request<PluginLaunch>('get_plugin_session_launch', { sessionId: detachedPluginSessionId })
      .then(setPluginLaunch)
      .catch(error => setFatal(errorText(error)));
  }, []);
  useEffect(() => {
    if (!bootstrap || !desktop || params.has('settings') || isToolId(detachedId) || detachedPluginSessionId) return;
    void request('frontend_ready').catch(error => notify(errorText(error)));
  }, [Boolean(bootstrap), notify]);

  const isSettings = params.has('settings') || previewPage === 'settings';
  const tool = isToolId(detachedId) ? detachedId : isToolId(previewPage) ? previewPage : null;
  if (fatal) return <main className="fatal-error"><AlertCircle /><h1>Qtools 未能加载</h1><p>{fatal}</p><button className="button primary" onClick={() => location.reload()}>重新加载</button></main>;
  if (!bootstrap) return <div className="startup-state">正在准备 Qtools…</div>;
  const toastView = toast && <div className="toast" role="status"><span>{toast}</span><button aria-label="关闭提示" onClick={() => setToast('')}><X size={14} /></button></div>;
  if (detachedPluginSessionId) return <>{pluginLaunch
    ? <PluginView launch={pluginLaunch} detached onBack={() => { void getCurrentWindow().close().catch(() => {}); }} onError={notify} />
    : <div className="startup-state">正在准备插件窗口…</div>}{toastView}</>;
  return <>
    {!desktop && !isSettings && !tool && <header className="preview-heading"><BrandLogo /><strong>Qtools</strong><span>浏览器预览 · 桌面功能请运行桌面版</span></header>}
    {isSettings ? <SettingsView bootstrap={bootstrap} notify={notify} onBack={!desktop ? () => setPreviewPage('launcher') : undefined} onTryTool={id => setPreviewPage(id)} />
      : tool ? <ToolView key={tool} id={tool} detached={desktop && isToolId(detachedId)} onBack={() => setPreviewPage('launcher')} onError={notify} />
      : <Launcher bootstrap={bootstrap} notify={notify} onPreviewSettings={() => setPreviewPage('settings')} />}
    {toastView}
  </>;
}
