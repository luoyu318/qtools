// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"enableIframePageLoading":true}}
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginView } from './PluginView';
import type { PluginLaunch } from '../types';

const api = vi.hoisted(() => ({
  request: vi.fn(),
  listeners: new Map<string, (payload: unknown) => void>(),
  window: {
    startDragging: vi.fn(),
    minimize: vi.fn(),
    maximize: vi.fn(),
    unmaximize: vi.fn(),
    close: vi.fn(),
    isMaximized: vi.fn(),
    onResized: vi.fn(),
  },
}));

vi.mock('../services/api', () => ({
  desktop: true,
  request: api.request,
  errorText: (error: unknown) => error instanceof Error ? error.message : String(error),
  subscribe: async (name: string, callback: (payload: unknown) => void) => {
    api.listeners.set(name, callback);
    return () => { api.listeners.delete(name); };
  },
}));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => api.window }));

class MemoryPort {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  peer: MemoryPort | null = null;
  closed = false;
  messages: unknown[] = [];
  start() {}
  close() { this.closed = true; }
  postMessage(data: unknown) {
    this.messages.push(data);
    if (this.closed || !this.peer || this.peer.closed) return;
    const peer = this.peer;
    queueMicrotask(() => { if (!peer.closed) peer.onmessage?.({ data }); });
  }
}

class MemoryChannel {
  port1 = new MemoryPort();
  port2 = new MemoryPort();
  constructor() { this.port1.peer = this.port2; this.port2.peer = this.port1; }
}

const launch: PluginLaunch = {
  activation: {
    sessionId: 'plugin-session-test', commandId: 'encode-text', invocation: 'search',
    query: '', context: null, theme: 'light', accentColor: '#695CDB',
  },
  runtime: {
    manifest: {
      manifestVersion: 1, id: 'base64', name: 'Base64 文本转换', version: '1.0.0',
      entry: 'index.html', engines: { qtools: '*' }, contributes: { commands: [] }, permissions: [],
    },
    entryHtml: '', files: [],
  },
  runtimeUrl: 'about:blank', grantedPermissions: [],
};

describe('PluginView header interactions and lifecycle', () => {
  let container: HTMLDivElement;
  let root: Root;
  let mounted: boolean;
  let framePostMessage: ReturnType<typeof vi.fn>;
  const onBack = vi.fn();
  const onError = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('MessageChannel', MemoryChannel);
    api.request.mockReset().mockResolvedValue(undefined);
    api.listeners.clear();
    Object.values(api.window).forEach(mock => mock.mockReset().mockResolvedValue(undefined));
    api.window.isMaximized.mockResolvedValue(false);
    api.window.onResized.mockResolvedValue(() => {});
    framePostMessage = vi.fn();
    vi.spyOn(HTMLIFrameElement.prototype, 'contentWindow', 'get').mockReturnValue({ postMessage: framePostMessage } as unknown as Window);
    onBack.mockReset(); onError.mockReset();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    mounted = true;
  });

  afterEach(async () => {
    if (mounted) await act(async () => { root.unmount(); });
    await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 0)); });
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const mount = async (detached = false, strict = false, currentLaunch = launch) => {
    const view = <PluginView launch={currentLaunch} detached={detached} onBack={onBack} onError={onError} />;
    await act(async () => { root.render(strict ? <StrictMode>{view}</StrictMode> : view); });
  };
  const unmount = async () => {
    await act(async () => { root.unmount(); mounted = false; });
    await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 0)); });
  };
  const simulateRuntime = () => {
    const runtime = {
      stateCalls: [] as { id: string; method: string; state?: unknown }[],
      hostEvents: [] as { event: string; payload?: unknown }[],
      snapshot: { version: 1, fields: [{ id: 'input', value: 'edited input' }, { id: 'output', value: 'ZWRpdGVkIGlucHV0' }] },
      snapshotError: '',
      restoreError: '',
      holdRestore: false,
      restore: undefined as (() => void) | undefined,
    };
    framePostMessage.mockImplementation((...args: unknown[]) => {
      const [message, , ports] = args as [{ type?: string }, unknown, MemoryPort[]];
      if (message?.type === 'qtools:state-init') ports[0].onmessage = ({ data }) => {
        const request = data as { id: string; method: string; state?: unknown };
        runtime.stateCalls.push(request);
        const error = request.method === 'snapshot' ? runtime.snapshotError : request.method === 'restore' ? runtime.restoreError : '';
        const reply = () => ports[0].postMessage(error
          ? { id: request.id, ok: false, error }
          : { id: request.id, ok: true, ...(request.method === 'snapshot' ? { state: runtime.snapshot } : {}) });
        if (request.method === 'restore' && runtime.holdRestore) runtime.restore = reply;
        else reply();
      };
      if (message?.type === 'qtools:init') {
        ports[0].onmessage = ({ data }) => { runtime.hostEvents.push(data as { event: string; payload?: unknown }); };
        ports[0].postMessage({ protocol: 'qtools.plugin/1', id: 'ready-1', method: 'plugin.ready', params: {} });
      }
    });
    return runtime;
  };
  const loadFrame = async () => {
    await act(async () => { container.querySelector('iframe')!.dispatchEvent(new Event('load')); });
  };
  const becomeReady = async () => {
    await loadFrame();
    await act(async () => { await vi.waitFor(() => { expect(api.request).toHaveBeenCalledWith('plugin_session_ready', { sessionId: launch.activation.sessionId }); }); });
  };
  const header = () => container.querySelector<HTMLElement>('.plugin-header')!;
  const button = (name: string) => [...container.querySelectorAll<HTMLButtonElement>('button')]
    .find(element => element.getAttribute('aria-label') === name || element.textContent?.trim() === name)!;
  const press = async (element: Element, options: MouseEventInit = {}) => {
    await act(async () => {
      element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, ...options }));
      element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0, ...options }));
      element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...options }));
    });
  };

  it('opens embedded with a detach action and without native window controls', async () => {
    await mount();
    expect(button('返回搜索')).toBeDefined();
    expect(button('独立窗口')).toBeDefined();
    expect(container.querySelector('.window-controls')).toBeNull();
  });

  it('shows return-to-main and native controls only in a detached window', async () => {
    await mount(true);
    expect(button('返回主窗口')).toBeDefined();
    expect(container.querySelector('.window-controls')).not.toBeNull();
    expect(button('最小化')).toBeDefined();
    expect(button('最大化')).toBeDefined();
    expect(button('关闭')).toBeDefined();
  });

  for (const target of ['button', 'svg', 'path'] as const) {
    it(`returns to search from the back ${target} without dragging`, async () => {
      await mount();
      const back = button('返回搜索');
      const element = target === 'button' ? back : back.querySelector(target)!;
      expect(element).not.toBeNull();
      await press(element);
      expect(api.window.startDragging).not.toHaveBeenCalled();
      expect(onBack).toHaveBeenCalledTimes(1);
      expect(api.request.mock.calls.filter(([command]) => command === 'end_plugin_session')).toHaveLength(1);
    });
  }

  for (const [label, method] of [['最小化', 'minimize'], ['最大化', 'maximize'], ['关闭', 'close']] as const) {
    for (const target of ['button', 'svg', 'shape'] as const) {
      it(`activates ${label} from its ${target} without starting a window drag`, async () => {
        await mount(true);
        const control = button(label);
        const element = target === 'button' ? control : target === 'svg' ? control.querySelector('svg')! : control.querySelector('svg')!.firstElementChild!;
        expect(element).not.toBeNull();
        await press(element);
        expect(api.window[method]).toHaveBeenCalledTimes(1);
        expect(api.window.startDragging).not.toHaveBeenCalled();
      });
    }
  }

  it('excludes the detach SVG from header dragging while the plugin is connecting', async () => {
    await mount();
    const detach = button('独立窗口');
    await press(detach.querySelector('svg')!);
    expect(api.window.startDragging).not.toHaveBeenCalled();
    expect(api.request.mock.calls.some(([command]) => command === 'open_plugin_window')).toBe(false);
  });

  it('starts dragging from empty header space or its title', async () => {
    await mount();
    await press(header());
    await press(header().querySelector('strong')!);
    expect(api.window.startDragging).toHaveBeenCalledTimes(2);
  });

  it('ignores secondary mouse buttons in the drag region', async () => {
    await mount();
    await press(header(), { button: 2 });
    await press(header(), { button: 1 });
    expect(api.window.startDragging).not.toHaveBeenCalled();
  });

  it('reports a rejected drag without an unhandled rejection', async () => {
    api.window.startDragging.mockRejectedValueOnce(new Error('window drag failed'));
    await mount();
    await press(header());
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('window drag failed'));
  });

  it('keeps the session alive through StrictMode effect replay and ends it on final unmount', async () => {
    await mount(false, true);
    expect(api.request.mock.calls.filter(([command]) => command === 'end_plugin_session')).toHaveLength(0);
    await unmount();
    expect(api.request.mock.calls.filter(([command]) => command === 'end_plugin_session')).toHaveLength(1);
  });

  it('does not end an explicitly closed session again during unmount', async () => {
    await mount();
    await press(button('返回搜索'));
    await unmount();
    expect(api.request.mock.calls.filter(([command]) => command === 'end_plugin_session')).toHaveLength(1);
  });

  it('can initialize a plugin channel after StrictMode effect replay', async () => {
    simulateRuntime();
    await mount(false, true);
    const frame = container.querySelector('iframe')!;
    await act(async () => { frame.dispatchEvent(new Event('load')); await Promise.resolve(); await Promise.resolve(); });
    await vi.waitFor(() => { expect(api.request).toHaveBeenCalledWith('plugin_session_ready', { sessionId: launch.activation.sessionId }); });
    expect(framePostMessage.mock.calls.some(([message]) => (message as { type?: string }).type === 'qtools:init')).toBe(true);
    expect(api.request).toHaveBeenCalledWith('plugin_session_ready', { sessionId: launch.activation.sessionId });
    expect(api.request.mock.calls.filter(([command]) => command === 'end_plugin_session')).toHaveLength(0);
  });

  for (const detached of [false, true]) {
    it(`captures current form state before ${detached ? 'returning to main' : 'opening an independent window'}`, async () => {
      const runtime = simulateRuntime();
      await mount(detached);
      await becomeReady();
      const action = button(detached ? '返回主窗口' : '独立窗口');
      await press(action.querySelector('svg')!);
      const command = detached ? 'attach_plugin' : 'open_plugin_window';
      expect(runtime.stateCalls.map(call => call.method)).toEqual(['ready', 'snapshot']);
      expect(api.request).toHaveBeenCalledWith(command, { sessionId: launch.activation.sessionId, viewState: runtime.snapshot });
      expect(api.window.startDragging).not.toHaveBeenCalled();
      expect(onBack).not.toHaveBeenCalled();
      expect(container.querySelector('iframe')).not.toBeNull();
      expect(container.querySelector('.plugin-moving')).not.toBeNull();
      expect(api.request.mock.calls.some(([name]) => name === 'end_plugin_session')).toBe(false);
    });
  }

  it('preserves the source and re-enables its action when the transfer is cancelled', async () => {
    simulateRuntime();
    await mount();
    await becomeReady();
    const frame = container.querySelector('iframe');
    await press(button('独立窗口'));
    await act(async () => { api.listeners.get('plugin-transfer-cancelled')?.(launch.activation.sessionId); });
    expect(container.querySelector('iframe')).toBe(frame);
    expect(button('独立窗口').disabled).toBe(false);
    expect(container.querySelector('.plugin-moving')).toBeNull();
    expect(onBack).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('当前内容已保留'));
    expect(api.request.mock.calls.some(([name]) => name === 'end_plugin_session')).toBe(false);
  });

  it('does not open another window when capturing current input fails and allows retry', async () => {
    const runtime = simulateRuntime();
    runtime.snapshotError = '界面状态超过 256 KB';
    await mount();
    await becomeReady();
    await press(button('独立窗口'));
    expect(api.request.mock.calls.some(([command]) => command === 'open_plugin_window')).toBe(false);
    expect(onError).toHaveBeenCalledWith('界面状态超过 256 KB');
    expect(button('独立窗口').disabled).toBe(false);
    runtime.snapshotError = '';
    await press(button('独立窗口'));
    expect(api.request).toHaveBeenCalledWith('open_plugin_window', { sessionId: launch.activation.sessionId, viewState: runtime.snapshot });
  });

  it('waits for target state restoration before committing the transfer', async () => {
    const runtime = simulateRuntime();
    runtime.holdRestore = true;
    const targetLaunch = { ...launch, viewState: runtime.snapshot };
    await mount(true, false, targetLaunch);
    await loadFrame();
    await act(async () => { await vi.waitFor(() => { expect(runtime.restore).toBeTypeOf('function'); }); });
    expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ event: 'host.activate' }));
    expect(runtime.stateCalls).toContainEqual(expect.objectContaining({ method: 'restore', state: targetLaunch.viewState }));
    expect(api.request.mock.calls.some(([name]) => name === 'plugin_session_ready')).toBe(false);
    await act(async () => { runtime.restore!(); });
    expect(api.request).toHaveBeenCalledWith('plugin_session_ready', { sessionId: launch.activation.sessionId });
    expect(button('返回主窗口').disabled).toBe(false);
  });

  it('cancels a failed target restoration without ending the source session', async () => {
    const runtime = simulateRuntime();
    runtime.restoreError = '无法恢复输入';
    await mount(true, false, { ...launch, viewState: runtime.snapshot });
    await loadFrame();
    await act(async () => { await vi.waitFor(() => { expect(api.request).toHaveBeenCalledWith('cancel_plugin_transfer', { sessionId: launch.activation.sessionId }); }); });
    expect(api.request.mock.calls.some(([name]) => name === 'plugin_session_ready' || name === 'end_plugin_session')).toBe(false);
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('无法恢复输入'));
  });
});
