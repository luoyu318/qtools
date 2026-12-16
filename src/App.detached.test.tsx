// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Bootstrap, PluginLaunch, PluginWindowFrame } from './types';

const api = vi.hoisted(() => ({ request: vi.fn(), close: vi.fn(), listeners: new Map<string, (payload: unknown) => void>(), frameCallbacks: new Map<string, (frame: PluginWindowFrame) => void>() }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ label: 'plugin-initial-session', close: api.close }) }));
vi.mock('./services/api', () => ({ desktop: true, request: api.request, errorText: (error: unknown) => String(error) }));
vi.mock('./hooks', () => ({
  useTheme: () => {},
  useEvent: (event: string, listener: (payload: unknown) => void) => { api.listeners.set(event, listener); },
}));
vi.mock('./components/WindowFrame', () => ({ WindowFrame: ({ children, custom, nativeShadow, customShadow }: { children: ReactNode; custom?: boolean; nativeShadow?: boolean; customShadow?: boolean }) => <div className="window-frame-stub" data-custom={String(Boolean(custom))} data-native-shadow={String(Boolean(nativeShadow))} data-custom-shadow={String(Boolean(customShadow))}>{children}</div> }));
vi.mock('./features/Settings', () => ({ SettingsView: () => <main className="settings-stub" /> }));
vi.mock('./features/PluginHostDialogs', () => ({ PluginHostDialogs: () => null }));
vi.mock('./features/PluginView', () => ({ PluginView: ({ launch, onBack, onWindowFrameChanged }: { launch: PluginLaunch; onBack: (sessionId: string) => void; onWindowFrameChanged: (frame: PluginWindowFrame) => void }) => {
  api.frameCallbacks.set(launch.activation.sessionId, onWindowFrameChanged);
  return <section className="plugin-stub" data-session={launch.activation.sessionId}><button onClick={() => onBack(launch.activation.sessionId)}>关闭插件</button></section>;
} }));

const bootstrap: Bootstrap = {
  preferences: { hotkey: 'Alt+Space', theme: 'light', skin: 'classic', accentColor: '#695CDB', hideOnBlur: true, autostart: false, pinyin: true, fileSearchEnabled: false, screen: 'mouse' },
  status: { scanning: false, count: 0, updatedAt: null, error: null, shortcutError: null }, version: 'test',
};
const launch = (sessionId: string): PluginLaunch => ({
  activation: { sessionId, commandId: 'main', invocation: 'search', query: '', context: null, theme: 'light', accentColor: '#695CDB' },
  runtime: { manifest: { manifestVersion: 1, id: 'local-plugin', name: '本地插件', version: '1.0.0', entry: 'index.html', engines: { qtools: '*' }, contributes: { commands: [] }, permissions: [] }, entryHtml: '', files: [] },
  runtimeUrl: 'about:blank', grantedPermissions: [],
  development: { projectId: 'local-project', projectRoot: 'D:\\Plugins\\local', mode: 'static', entry: 'src/index.html', activeView: { viewId: `view-${sessionId}`, pluginSessionId: sessionId, generation: 1, windowLabel: 'plugin-initial-session' } },
});

describe('detached development window', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });
    vi.resetModules();
    window.history.replaceState(null, '', '/?pluginSession=initial-session');
    api.request.mockReset(); api.close.mockReset().mockResolvedValue(undefined); api.listeners.clear(); api.frameCallbacks.clear();
    container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove(); window.history.replaceState(null, '', '/'); vi.unstubAllGlobals();
  });
  const mount = async () => {
    const { App } = await import('./App');
    await act(async () => { root.render(<App />); });
  };
  const emit = async (next: PluginLaunch) => { await act(async () => { api.listeners.get('dev-command-launch')?.({ launch: next }); }); };

  it('acknowledges the host quit nonce without closing the detached window early', async () => {
    api.request.mockImplementation(async (command: string) => command === 'bootstrap' ? bootstrap : launch('initial-session'));
    await mount();
    await act(async () => { api.listeners.get('prepare-quit')?.(731); });
    expect(api.request).toHaveBeenCalledWith('quit_flushed', { nonce: 731, failure: null });
    expect(api.close).not.toHaveBeenCalled();
  });

  it('replaces the session after a source reload without remounting the plugin wrapper', async () => {
    api.request.mockImplementation(async (command: string) => command === 'bootstrap' ? bootstrap : launch('initial-session'));
    await mount();
    const view = container.querySelector('.plugin-stub');
    expect(view?.getAttribute('data-session')).toBe('initial-session');
    await emit(launch('refreshed-session'));
    expect(container.querySelector('.plugin-stub')).toBe(view);
    expect(view?.getAttribute('data-session')).toBe('refreshed-session');
    expect(api.request.mock.calls.filter(([command]) => command === 'get_plugin_session_launch')).toHaveLength(1);
  });

  it.each(['resolve', 'reject'] as const)('keeps the new session if the initial launch lookup finishes late (%s)', async outcome => {
    let complete!: (value: PluginLaunch) => void;
    let fail!: (error: unknown) => void;
    const pending = new Promise<PluginLaunch>((resolve, reject) => { complete = resolve; fail = reject; });
    api.request.mockImplementation((command: string) => command === 'bootstrap' ? Promise.resolve(bootstrap) : pending);
    await mount();
    await emit(launch('current-session'));
    await act(async () => { if (outcome === 'resolve') complete(launch('initial-session')); else fail('会话已结束'); });
    expect(container.querySelector('.fatal-error')).toBeNull();
    expect(container.querySelector('.plugin-stub')?.getAttribute('data-session')).toBe('current-session');
  });

  it.each(['main', 'plugin-another'])('ignores a launch owned by %s while its initial session is loading', async windowLabel => {
    let complete!: (value: PluginLaunch) => void;
    const pending = new Promise<PluginLaunch>(resolve => { complete = resolve; });
    api.request.mockImplementation((command: string) => command === 'bootstrap' ? Promise.resolve(bootstrap)
      : command === 'get_plugin_session_launch' ? pending : Promise.resolve({ frame: 'host' }));
    await mount();
    const unrelated = launch('unrelated-session');
    unrelated.development!.activeView!.windowLabel = windowLabel;
    await emit(unrelated);
    expect(container.querySelector('.plugin-stub')).toBeNull();
    await act(async () => { complete(launch('initial-session')); });
    expect(container.querySelector('.fatal-error')).toBeNull();
    expect(container.querySelector('.plugin-stub')?.getAttribute('data-session')).toBe('initial-session');
  });

  it('does not close a refreshed window when the previous view returns in the same event batch', async () => {
    api.request.mockImplementation(async (command: string) => command === 'bootstrap' ? bootstrap : launch('initial-session'));
    await mount();
    const previousBack = container.querySelector<HTMLButtonElement>('.plugin-stub button')!;
    await act(async () => {
      api.listeners.get('dev-command-launch')?.({ launch: launch('current-session') });
      previousBack.click();
    });
    expect(api.close).not.toHaveBeenCalled();
    expect(container.querySelector('.plugin-stub')?.getAttribute('data-session')).toBe('current-session');
    await act(async () => { container.querySelector<HTMLButtonElement>('.plugin-stub button')!.click(); });
    expect(api.close).toHaveBeenCalledOnce();
  });

  it('restores custom chrome in place and retains it across development reloads', async () => {
    const initial = launch('initial-session');
    initial.runtime.manifest.window = { frame: 'custom', transparent: true };
    api.request.mockImplementation(async command => command === 'bootstrap' ? bootstrap : command === 'get_plugin_session_launch' ? initial : { frame: 'custom' });
    await mount();
    const frame = container.querySelector('.window-frame-stub');
    const view = container.querySelector('.plugin-stub');
    expect(frame?.getAttribute('data-custom')).toBe('true');
    await act(async () => { api.listeners.get('plugin-window-frame-changed')?.({ sessionId: 'another-session', frame: 'host' }); });
    expect(frame?.getAttribute('data-custom')).toBe('true');
    await act(async () => { api.listeners.get('plugin-window-frame-changed')?.({ sessionId: 'initial-session', frame: 'host' }); });
    expect(frame?.getAttribute('data-custom')).toBe('false');
    expect(container.querySelector('.window-frame-stub')).toBe(frame);
    expect(container.querySelector('.plugin-stub')).toBe(view);
    const next = launch('refreshed-session'); next.runtime.manifest.window = { frame: 'custom' };
    api.request.mockImplementation(async command => command === 'get_plugin_window_state' ? { frame: 'host' } : undefined);
    await emit(next);
    expect(frame?.getAttribute('data-custom')).toBe('false');
    expect(container.querySelector('.plugin-stub')).toBe(view);
  });

  it('uses a CSS shadow fallback for a detached host window without native DWM shadows', async () => {
    const fallbackBootstrap = { ...bootstrap, nativeWindowShadow: false };
    api.request.mockImplementation(async command => command === 'bootstrap' ? fallbackBootstrap
      : command === 'get_plugin_session_launch' ? launch('initial-session') : { frame: 'host', shadow: true });
    await mount();
    const frame = container.querySelector('.window-frame-stub');
    expect(frame?.getAttribute('data-native-shadow')).toBe('false');
    expect(frame?.getAttribute('data-custom-shadow')).toBe('true');
  });

  it('uses a CSS shadow fallback for the settings window without native DWM shadows', async () => {
    const fallbackBootstrap = { ...bootstrap, nativeWindowShadow: false };
    window.history.replaceState(null, '', '/?settings');
    api.request.mockImplementation(async command => command === 'bootstrap' ? fallbackBootstrap : undefined);
    await mount();
    const frame = container.querySelector('.window-frame-stub');
    expect(frame?.getAttribute('data-native-shadow')).toBe('false');
    expect(frame?.getAttribute('data-custom-shadow')).toBe('true');
  });

  it.each(['same-batch', 'late'] as const)('ignores a previous session frame callback after a development reload (%s)', async timing => {
    api.request.mockImplementation(async command => command === 'bootstrap' ? bootstrap : command === 'get_plugin_session_launch' ? launch('initial-session') : { frame: 'host' });
    await mount();
    const previousFrame = api.frameCallbacks.get('initial-session')!;
    await act(async () => {
      api.listeners.get('dev-command-launch')?.({ launch: launch('current-session') });
      if (timing === 'same-batch') previousFrame('custom');
    });
    if (timing === 'late') await act(async () => { previousFrame('custom'); });
    const frame = container.querySelector('.window-frame-stub');
    expect(frame?.getAttribute('data-custom')).toBe('false');
    await act(async () => { api.frameCallbacks.get('current-session')!('custom'); });
    expect(frame?.getAttribute('data-custom')).toBe('true');
  });
});
