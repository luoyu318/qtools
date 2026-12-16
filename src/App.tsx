import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, X } from 'lucide-react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { BrandLogo } from './components/BrandLogo';
import { WindowFrame } from './components/WindowFrame';
import { Launcher } from './features/Launcher';
import { SettingsView } from './features/Settings';
import { PluginView } from './features/PluginView';
import { PluginHostDialogs } from './features/PluginHostDialogs';
import { desktop, errorText, request } from './services/api';
import { useEvent, useTheme } from './hooks';
import type { Bootstrap, PluginLaunch, PluginWindowFrame, PluginWindowState, Preferences } from './types';

const params = new URLSearchParams(location.search);
const detachedPluginSessionId = params.get('pluginSession');

export function App() {
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const [fatal, setFatal] = useState('');
  const [toast, setToast] = useState('');
  const [previewPage, setPreviewPage] = useState<'launcher' | 'settings'>('launcher');
  const [pluginLaunch, setPluginLaunch] = useState<PluginLaunch | null>(null);
  const [pluginFrame, setPluginFrame] = useState<PluginWindowFrame | null>(null);
  const [pluginNativeState, setPluginNativeState] = useState<{ sessionId: string; state: PluginWindowState } | null>(null);
  const pluginLaunchRef = useRef<PluginLaunch | null>(null);
  const pluginFrameRevision = useRef(0);
  const detachedLaunchReceived = useRef(false);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const nativeWindows = desktop && /Windows/i.test(navigator.userAgent);
  const nativeWindowShadow = nativeWindows && (bootstrap?.nativeWindowShadow ?? true);
  const customLauncherShadow = nativeWindows && !nativeWindowShadow;
  const notify = useCallback((message: string) => { clearTimeout(toastTimer.current); setToast(message); toastTimer.current = setTimeout(() => setToast(''), 5000); }, []);
  useTheme(bootstrap?.preferences.theme ?? 'system', bootstrap?.preferences.skin ?? 'classic', bootstrap?.preferences.accentColor ?? '#695CDB');
  useEvent<Preferences>('preferences-changed', preferences => setBootstrap(current => current ? { ...current, preferences } : current));
  useEvent<string>('quit-cancelled', notify);
  useEvent<number>('prepare-quit', nonce => {
    // Geometry is persisted natively. Acknowledge without closing a window
    // before the host has received all other windows' acknowledgements.
    if (!desktop || !detachedPluginSessionId) return;
    void request('quit_flushed', { nonce, failure: null }).catch(error => notify(errorText(error)));
  });
  useEvent<string>('launch-error', notify);
  useEvent<{ title: string; message: string }>('plugin-notify', value => notify(`${value.title}：${value.message}`));
  useEvent<{ launch: PluginLaunch }>('dev-command-launch', ({ launch }) => {
    if (!detachedPluginSessionId || !launch.development) return;
    const ownerLabel = launch.development.activeView?.windowLabel;
    if (desktop && ownerLabel && ownerLabel !== getCurrentWindow().label) return;
    detachedLaunchReceived.current = true;
    pluginLaunchRef.current = launch;
    setPluginLaunch(launch);
  });
  useEvent<{ sessionId: string; frame: PluginWindowFrame }>('plugin-window-frame-changed', value => {
    if (value.sessionId === pluginLaunchRef.current?.activation.sessionId) {
      pluginFrameRevision.current += 1;
      setPluginFrame(value.frame);
      setPluginNativeState(current => current?.sessionId === value.sessionId ? { ...current, state: { ...current.state, frame: value.frame } } : current);
    }
  });
  useEffect(() => {
    if (!desktop || !detachedPluginSessionId || !pluginLaunch) return;
    let disposed = false;
    const revision = ++pluginFrameRevision.current;
    const sessionId = pluginLaunch.activation.sessionId;
    void request<PluginWindowState>('get_plugin_window_state', { sessionId }).then(state => {
      if (!disposed && state && revision === pluginFrameRevision.current && sessionId === pluginLaunchRef.current?.activation.sessionId) {
        setPluginFrame(state.frame);
        setPluginNativeState({ sessionId, state });
      }
    }).catch(error => { if (!disposed) notify(errorText(error)); });
    return () => { disposed = true; };
  }, [pluginLaunch?.activation.sessionId, notify]);
  useEffect(() => {
    const suppressContextMenu = (event: MouseEvent) => event.preventDefault();
    document.addEventListener('contextmenu', suppressContextMenu, true);
    document.body.classList.toggle('browser-preview', !desktop);
    request<Bootstrap>('bootstrap').then(setBootstrap).catch(error => setFatal(errorText(error)));
    return () => {
      document.removeEventListener('contextmenu', suppressContextMenu, true);
      clearTimeout(toastTimer.current);
    };
  }, []);
  useEffect(() => {
    if (!desktop || !detachedPluginSessionId) return;
    request<PluginLaunch>('get_plugin_session_launch', { sessionId: detachedPluginSessionId })
      .then(launch => { if (!detachedLaunchReceived.current) { pluginLaunchRef.current = launch; setPluginLaunch(launch); } })
      .catch(error => { if (!detachedLaunchReceived.current) setFatal(errorText(error)); });
  }, []);
  const isSettings = params.has('settings') || previewPage === 'settings';
  if (fatal) return <main className="fatal-error"><AlertCircle /><h1>Qtools 未能加载</h1><p>{fatal}</p><button className="button primary" onClick={() => location.reload()}>重新加载</button></main>;
  if (!bootstrap) return <div className="startup-state">正在准备 Qtools…</div>;
  const toastView = toast && <div className="toast" role="status"><span>{toast}</span><button aria-label="关闭提示" onClick={() => setToast('')}><X size={14} /></button></div>;
  const activePluginFrame = pluginFrame ?? pluginNativeState?.state.frame ?? pluginLaunch?.runtime.manifest.window?.frame ?? 'host';
  const activePluginShadow = pluginLaunch && pluginNativeState?.sessionId === pluginLaunch.activation.sessionId
    ? pluginNativeState.state.shadow
    : pluginLaunch?.runtime.manifest.window?.shadow ?? ((pluginLaunch?.runtime.manifest.window?.frame ?? 'host') === 'host');
  if (detachedPluginSessionId) return <WindowFrame custom={activePluginFrame === 'custom'} nativeShadow={nativeWindowShadow && Boolean(activePluginShadow)} customShadow={customLauncherShadow && Boolean(activePluginShadow)}>{pluginLaunch
    ? <PluginView launch={pluginLaunch} detached windowFrame={pluginFrame ?? undefined} onWindowFrameChanged={next => {
      if (pluginLaunchRef.current?.activation.sessionId !== pluginLaunch.activation.sessionId) return;
      pluginFrameRevision.current += 1; setPluginFrame(next);
    }} onBack={sessionId => {
      if (pluginLaunchRef.current?.activation.sessionId === sessionId) void getCurrentWindow().close().catch(() => {});
    }} onError={notify} />
    : <div className="startup-state">正在准备插件窗口…</div>}{toastView}<PluginHostDialogs onError={notify} /></WindowFrame>;
  const content = <>
    {!desktop && !isSettings && <header className="preview-heading"><BrandLogo /><strong>Qtools</strong><span>浏览器预览 · 桌面功能请运行桌面版</span></header>}
    {isSettings ? <SettingsView bootstrap={bootstrap} notify={notify} onBack={!desktop ? () => setPreviewPage('launcher') : undefined} />
      : <Launcher bootstrap={bootstrap} notify={notify} onPreviewSettings={() => setPreviewPage('settings')} nativeShadow={nativeWindowShadow} customShadow={customLauncherShadow} />}
    {toastView}
    <PluginHostDialogs onError={notify} />
  </>;
  return desktop && isSettings ? <WindowFrame nativeShadow={nativeWindowShadow} customShadow={customLauncherShadow}>{content}</WindowFrame> : content;
}
