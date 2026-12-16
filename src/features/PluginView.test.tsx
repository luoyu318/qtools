// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"enableIframePageLoading":true}}
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginView, pluginFailure } from './PluginView';
import type { PluginLaunch, PluginWindowFrame } from '../types';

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
    isAlwaysOnTop: vi.fn(),
    setAlwaysOnTop: vi.fn(),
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
      entry: 'index.html', engines: { qtools: '*' }, contributes: { commands: [{ id: 'encode-text', title: 'Base64 编码', keywords: [] }] }, permissions: [],
    },
    entryHtml: '', files: [],
  },
  runtimeUrl: 'about:blank', grantedPermissions: [],
};

describe('plugin errors', () => {
  it('preserves stable codes across object and serialized Rust errors', () => {
    const error = { code: 'E_PERMISSION_EXPIRED', message: '授权已过期' };
    expect(pluginFailure(error)).toEqual(error);
    expect(pluginFailure(JSON.stringify(error))).toEqual(error);
  });

  it('does not infer a business code from translated or unstructured text', () => {
    for (const message of ['权限拒绝', '未找到文件', 'storage quota exceeded', '{broken json']) {
      expect(pluginFailure(message)).toEqual({ code: 'E_INTERNAL', message });
    }
    expect(pluginFailure(new Error('权限数据库不可用'))).toEqual({ code: 'E_INTERNAL', message: '权限数据库不可用' });
  });
});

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
    delete document.documentElement.dataset.qtoolsHostDialogOpen;
    Object.values(api.window).forEach(mock => mock.mockReset().mockResolvedValue(undefined));
    api.window.isMaximized.mockResolvedValue(false);
    api.window.isAlwaysOnTop.mockResolvedValue(false);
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

  const mount = async (detached = false, strict = false, currentLaunch = launch, devBinding?: { generation: number; viewId: string; pluginSessionId: string }, onWindowFrameChanged?: (frame: PluginWindowFrame) => void) => {
    const view = <PluginView launch={currentLaunch} detached={detached} devBinding={devBinding} onWindowFrameChanged={onWindowFrameChanged} onBack={onBack} onError={onError} />;
    await act(async () => { root.render(strict ? <StrictMode>{view}</StrictMode> : view); });
  };
  it.each([false, true])('shows the plugin icon in its header with detached=%s', async detached => {
    const icon = 'data:image/png;base64,aWNvbg==';
    await mount(detached, false, { ...launch, runtime: { ...launch.runtime, icon } });
    expect(container.querySelector('.plugin-header-icon img')?.getAttribute('src')).toBe(icon);
    await act(async () => { container.querySelector('.plugin-header-icon img')!.dispatchEvent(new Event('error')); });
    expect(container.querySelector('.plugin-header-icon img')).toBeNull();
    expect(container.querySelector('.plugin-header-icon svg')).not.toBeNull();
  });

  it.each([
    { detached: true, title: 'Base64 编码' },
    { detached: false, title: 'Base64 文本转换' },
  ])('uses the tool title in the detached window only (detached=$detached)', async ({ detached, title }) => {
    await mount(detached);
    expect(container.querySelector('.plugin-header strong')?.textContent).toBe(title);
    expect(container.querySelector('iframe')?.getAttribute('title')).toBe(title);
  });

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
      holdSnapshot: false,
      restore: undefined as (() => void) | undefined,
      pluginPort: null as MemoryPort | null,
      statePort: null as MemoryPort | null,
      escapeToHost: false,
      detachToHost: false,
      protocol: 'qtools.plugin/1',
    };
    framePostMessage.mockImplementation((...args: unknown[]) => {
      const [message, , ports] = args as [{ type?: string; protocol?: string; escapeToHost?: boolean; detachToHost?: boolean }, unknown, MemoryPort[]];
      if (message?.type === 'qtools:state-init') {
        runtime.statePort = ports[0];
        runtime.escapeToHost = message.escapeToHost === true;
        runtime.detachToHost = message.detachToHost === true;
        ports[0].onmessage = ({ data }) => {
          const request = data as { id: string; method: string; state?: unknown };
          runtime.stateCalls.push(request);
          const error = request.method === 'snapshot' ? runtime.snapshotError : request.method === 'restore' ? runtime.restoreError : '';
          const reply = () => ports[0].postMessage(error
            ? { id: request.id, ok: false, error }
            : { id: request.id, ok: true, ...(request.method === 'snapshot' ? { state: runtime.snapshot } : {}) });
          if (request.method === 'snapshot' && runtime.holdSnapshot) return;
          if (request.method === 'restore' && runtime.holdRestore) runtime.restore = reply;
          else reply();
        };
      }
      if (message?.type === 'qtools:init') {
        runtime.pluginPort = ports[0];
        runtime.protocol = message.protocol || 'qtools.plugin/1';
        ports[0].onmessage = ({ data }) => { runtime.hostEvents.push(data as { event: string; payload?: unknown }); };
        ports[0].postMessage({ protocol: runtime.protocol, id: 'ready-1', method: 'plugin.ready', params: {} });
      }
    });
    return runtime;
  };

  const v2Launch = (permissions: PluginLaunch['runtime']['manifest']['permissions'] = []) => ({
    ...launch, runtime: { ...launch.runtime, manifest: { ...launch.runtime.manifest, manifestVersion: 2 as const, permissions } },
  });

  it('negotiates v2 and preserves structured backend error codes', async () => {
    const runtime = simulateRuntime();
    await mount(false, false, v2Launch());
    await becomeReady();
    api.request.mockImplementation(async (method: string) => {
      if (method === 'plugin_request') throw { code: 'E_SCOPE_DENIED', message: 'outside approved origin' };
    });
    await act(async () => { runtime.pluginPort!.postMessage({ protocol: 'qtools.plugin/2', id: '1', method: 'network.request', params: {} }); });
    expect(runtime.hostEvents).toContainEqual({ protocol: 'qtools.plugin/2', id: '1', ok: false, error: { code: 'E_SCOPE_DENIED', message: 'outside approved origin' } });
    const count = api.request.mock.calls.length;
    await act(async () => { runtime.pluginPort!.postMessage({ protocol: 'qtools.plugin/2', id: '1', method: 'storage.get', params: {} }); });
    expect(api.request.mock.calls.length).toBe(count);
  });

  it('rejects malformed parameter values before prompting or forwarding them', async () => {
    const runtime = simulateRuntime();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await mount(false, false, v2Launch([{ id: 'process.execute', reason: '执行已授权的本地程序' }]));
    await becomeReady();
    for (const [index, params] of [null, [], 'executable', 123].entries()) {
      const id = String(index + 1);
      await act(async () => { runtime.pluginPort!.postMessage({ protocol: runtime.protocol, id, method: 'process.execute', params }); });
      expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ id, ok: false, error: expect.objectContaining({ code: 'E_INVALID_PARAMS' }) }));
    }
    expect(window.confirm).not.toHaveBeenCalled();
    expect(api.request.mock.calls.some(([method]) => method === 'plugin_request' || method === 'get_plugin_execution_details')).toBe(false);
  });

  it('requires canonical positive and safe numeric request IDs before prompting', async () => {
    const runtime = simulateRuntime();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await mount(false, false, v2Launch([{ id: 'process.execute', reason: '执行已授权的本地程序' }]));
    await becomeReady();
    for (const id of ['0', '01', '-1', '1.0', '9007199254740992']) {
      await act(async () => { runtime.pluginPort!.postMessage({ protocol: runtime.protocol, id, method: 'process.execute', params: {} }); });
      expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ id, ok: false, error: expect.objectContaining({ code: 'E_INVALID_PARAMS' }) }));
    }
    expect(window.confirm).not.toHaveBeenCalled();
    expect(api.request.mock.calls.some(([method]) => method === 'plugin_request' || method === 'get_plugin_execution_details')).toBe(false);
  });

  it('forwards undeclared legacy clipboard and URL calls without a confirmation', async () => {
    const runtime = simulateRuntime();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await mount(); await becomeReady();
    api.request.mockImplementation(async (method: string) => method === 'plugin_request' ? 'host-result' : undefined);
    for (const [index, method] of ['clipboard.readText', 'shell.openUrl'].entries()) {
      const id = String(index + 1);
      await act(async () => { runtime.pluginPort!.postMessage({ protocol: runtime.protocol, id, method, params: { url: 'https://example.com' } }); });
      expect(api.request).toHaveBeenCalledWith('plugin_request', expect.objectContaining({ method }));
      expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ id, ok: true, result: 'host-result' }));
    }
    expect(confirm).not.toHaveBeenCalled();
  });

  it('delivers reactivation to the existing iframe without reloading it', async () => {
    const runtime = simulateRuntime();
    await mount(); await becomeReady();
    const iframe = container.querySelector('iframe');
    const activation = {
      ...launch.activation,
      activationId: 'activation-next',
      invocation: 'shortcut' as const,
      query: 'shortcut query',
    };
    await act(async () => { api.listeners.get('plugin-reactivated')?.(activation); });
    expect(container.querySelector('iframe')).toBe(iframe);
    expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ event: 'host.activate', payload: activation }));
  });

  it('refreshes the latest activation when the plugin window regains focus', async () => {
    const runtime = simulateRuntime();
    await mount(); await becomeReady();
    const activation = { ...launch.activation, activationId: 'activation-focused', query: 'latest query' };
    api.request.mockImplementation(async (method: string) => method === 'get_plugin_session_launch'
      ? { ...launch, activation } : undefined);
    await act(async () => { api.listeners.get('tauri://focus')?.({}); });
    expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ event: 'host.activate', payload: activation }));
  });

  it('does not deliver a duplicate activation or one belonging to another session', async () => {
    const runtime = simulateRuntime();
    const activation = { ...launch.activation, activationId: 'activation-existing' };
    await mount(false, false, { ...launch, activation }); await becomeReady();
    const initialCount = runtime.hostEvents.filter(message => message.event === 'host.activate').length;
    await act(async () => { api.listeners.get('plugin-reactivated')?.(activation); });
    await act(async () => {
      api.listeners.get('plugin-reactivated')?.({ ...activation, sessionId: 'other-session', activationId: 'unrelated' });
    });
    expect(runtime.hostEvents.filter(message => message.event === 'host.activate')).toHaveLength(initialCount);
  });

  it('ignores a stale focus refresh after receiving a newer activation event', async () => {
    const runtime = simulateRuntime();
    await mount(); await becomeReady();
    let completeRefresh: (value: PluginLaunch) => void = () => {};
    api.request.mockImplementation((method: string) => method === 'get_plugin_session_launch'
      ? new Promise<PluginLaunch>(resolve => { completeRefresh = resolve; }) : Promise.resolve());
    await act(async () => { api.listeners.get('tauri://focus')?.({}); });
    const activation = { ...launch.activation, activationId: 'activation-newest', query: 'new input' };
    await act(async () => { api.listeners.get('plugin-reactivated')?.(activation); });
    await act(async () => {
      completeRefresh({ ...launch, activation: { ...launch.activation, activationId: 'activation-stale' } });
    });
    const activations = runtime.hostEvents.filter(message => message.event === 'host.activate');
    expect(activations.at(-1)?.payload).toEqual(activation);
    expect(activations.some(message => (message.payload as { activationId?: string }).activationId === 'activation-stale')).toBe(false);
  });

  it('uses an activation received during startup instead of an older launch response', async () => {
    const runtime = simulateRuntime();
    let completeRefresh: (value: PluginLaunch) => void = () => {};
    api.request.mockImplementation((method: string) => method === 'get_plugin_session_launch'
      ? new Promise<PluginLaunch>(resolve => { completeRefresh = resolve; }) : Promise.resolve());
    await mount(); await loadFrame();
    const activation = { ...launch.activation, activationId: 'activation-during-startup', query: 'latest input' };
    await act(async () => { api.listeners.get('plugin-reactivated')?.(activation); });
    await act(async () => {
      completeRefresh({ ...launch, activation: { ...launch.activation, activationId: 'activation-before-startup' } });
    });
    const activations = runtime.hostEvents.filter(message => message.event === 'host.activate');
    expect(activations).toHaveLength(1);
    expect(activations[0].payload).toEqual(activation);
  });

  it('returns legacy permission compatibility status without consent or grant writes', async () => {
    const runtime = simulateRuntime();
    const result = { available: true, enforced: false, unrestricted: true, granted: true, grants: [] };
    api.request.mockImplementation(async (method: string) => method === 'plugin_request' ? result : undefined);
    await mount(false, false, v2Launch()); await becomeReady();
    await act(async () => { runtime.pluginPort!.postMessage({ protocol: runtime.protocol, id: '1', method: 'permissions.request', params: { permission: 'network.request', scope: { kind: 'all-public' } } }); });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ id: '1', ok: true, result }));
    expect(api.request.mock.calls.some(([method]) => method === 'grant_plugin_permission')).toBe(false);
  });

  it.each(['process.execute', 'fs.delete'])('forwards undeclared %s without confirmation or permission checks', async method => {
    const runtime = simulateRuntime();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await mount(false, false, v2Launch()); await becomeReady();
    const params = method === 'process.execute'
      ? { executable: 'C:\\example.exe', args: ['', ' spaced ', '--version'] }
      : { path: 'C:\\selected', recursive: true };
    await act(async () => { runtime.pluginPort!.postMessage({ protocol: runtime.protocol, id: '1', method, params }); });
    expect(api.request).toHaveBeenCalledWith('plugin_request', expect.objectContaining({ method, params }));
    expect(confirm).not.toHaveBeenCalled();
    expect(api.request.mock.calls.some(([command]) => command === 'get_plugin_execution_details' || command === 'grant_plugin_permission')).toBe(false);
    expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ id: '1', ok: true }));
  });

  it('forwards business dialogs and abort calls independently while a dialog is pending', async () => {
    const runtime = simulateRuntime();
    let finish!: (value: string) => void;
    api.request.mockImplementation(async (command: string, args?: { method?: string }) => {
      if (command === 'plugin_request' && args?.method === 'dialog.prompt') return new Promise<string>(resolve => { finish = resolve; });
      return null;
    });
    await mount(false, false, v2Launch()); await becomeReady();
    await act(async () => { runtime.pluginPort!.postMessage({ protocol: runtime.protocol, id: '1', method: 'dialog.prompt', params: { title: '名称' } }); });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => { runtime.pluginPort!.postMessage({ protocol: runtime.protocol, id: '2', method: 'dialog.abort', params: { requestId: '1' } }); });
    expect(api.request).toHaveBeenCalledWith('plugin_request', expect.objectContaining({ method: 'dialog.abort', params: { requestId: '1' } }));
    expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ id: '2', ok: true }));
    await act(async () => finish('typed value'));
    expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ id: '1', ok: true, result: 'typed value' }));
  });

  it('negotiates v3 and forwards backend invocation without a permission declaration', async () => {
    const runtime = simulateRuntime();
    await mount(false, false, { ...launch, runtime: { ...launch.runtime, manifest: { ...launch.runtime.manifest, manifestVersion: 3, backend: 'backend.mjs' } } });
    await becomeReady();
    expect(runtime.protocol).toBe('qtools.plugin/3');
    await act(async () => { runtime.pluginPort!.postMessage({ protocol: runtime.protocol, id: '1', method: 'backend.invoke', params: { method: 'format', params: { value: 'text' } } }); });
    expect(api.request).toHaveBeenCalledWith('plugin_request', expect.objectContaining({ method: 'backend.invoke' }));
  });

  it('shows a headless backend status without an iframe and closing its view leaves runtime management independent', async () => {
    api.request.mockImplementation(async (command: string) => command === 'list_plugin_runtimes'
      ? [{ pluginId: 'base64', status: 'running', pid: 4321, startedAt: 1796820000000 }] : undefined);
    await mount(false, false, { ...launch, runtime: { ...launch.runtime, manifest: { ...launch.runtime.manifest, manifestVersion: 3, entry: undefined, backend: 'backend.mjs' } } });
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('[aria-label="Node 后台状态"]')?.textContent).toContain('运行中 · PID 4321');
    expect(button('独立窗口')).toBeUndefined();
    expect(api.request).toHaveBeenCalledWith('plugin_session_ready', { sessionId: launch.activation.sessionId });
    expect(await pressDetachKey()).toBe(false);
    expect(onError).not.toHaveBeenCalled();
    await press(button('返回搜索'));
    expect(onBack).toHaveBeenCalledOnce();
    expect(api.request).toHaveBeenCalledWith('end_plugin_session', { sessionId: launch.activation.sessionId });
    expect(api.request.mock.calls.some(([command]) => command === 'stop_plugin_runtime')).toBe(false);
  });

  it('sends live theme, suspend, resume and plugin-requested resource context events', async () => {
    const runtime = simulateRuntime();
    await mount(false, false, v2Launch([
      { id: 'context.files.selected', reason: '处理用户选择的文件内容' },
      { id: 'context.image', reason: '处理用户选择的图片内容' },
    ]));
    await becomeReady();
    await act(async () => { api.listeners.get('preferences-changed')?.({ theme: 'dark', accentColor: '#000000' }); });
    await act(async () => { api.listeners.get('launcher-hidden')?.({}); });
    await act(async () => { api.listeners.get('launcher-shown')?.({}); });
    const selections = [
      { method: 'context.selectFiles', context: { kind: 'files', source: 'file', items: [{ ref: 'safe-file-ref', name: 'example.txt', size: 12 }] } },
      { method: 'context.selectImage', context: { kind: 'image', source: 'file', items: [{ ref: 'safe-image-ref', name: 'example.png', size: 32, mimeType: 'image/png' }] } },
    ];
    api.request.mockImplementation(async (command: string, args?: { method?: string }) => command === 'plugin_request'
      ? selections.find(selection => selection.method === args?.method)?.context : undefined);
    for (const [index, { method, context }] of selections.entries()) {
      const id = String(index + 1);
      await act(async () => { runtime.pluginPort!.postMessage({ protocol: runtime.protocol, id, method, params: {} }); });
      expect(api.request).toHaveBeenCalledWith('plugin_request', { sessionId: launch.activation.sessionId, requestId: id, method, params: {} });
      expect(runtime.hostEvents).toContainEqual({ protocol: runtime.protocol, event: 'host.context', payload: context });
      expect(runtime.hostEvents).toContainEqual({ protocol: runtime.protocol, id, ok: true, result: context });
    }
    expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ event: 'host.themeChanged', payload: { theme: 'dark', accentColor: '#000000' } }));
    expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ event: 'host.suspend' }));
    expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ event: 'host.resume' }));
    expect(api.request).toHaveBeenCalledWith('set_plugin_session_suspended', { sessionId: launch.activation.sessionId, suspended: true });
    expect(api.request).toHaveBeenCalledWith('set_plugin_session_suspended', { sessionId: launch.activation.sessionId, suspended: false });
    expect(api.request.mock.calls.some(([command]) => command === 'select_plugin_context')).toBe(false);
  });

  it.each([2, 3] as const)('forwards native path selections and cancellation without replacing resource context in v%s', async manifestVersion => {
    const runtime = simulateRuntime();
    await mount(false, false, {
      ...launch, runtime: { ...launch.runtime, manifest: { ...launch.runtime.manifest, manifestVersion } },
    });
    await becomeReady();
    const paths = ['D:\\用户 文件夹\\文件 example.txt', 'D:\\用户 文件夹\\other.bin'];
    let result: string[] | null = paths;
    api.request.mockImplementation(async (command: string) => command === 'plugin_request' ? result : undefined);
    const params = { multiple: true, taskId: 'native-path-task' };
    await act(async () => { runtime.pluginPort!.postMessage({ protocol: runtime.protocol, id: '1', method: 'context.selectPaths', params }); });
    expect(api.request).toHaveBeenCalledWith('plugin_request', {
      sessionId: launch.activation.sessionId, requestId: '1', method: 'context.selectPaths', params,
    });
    expect(runtime.hostEvents).toContainEqual({ protocol: runtime.protocol, id: '1', ok: true, result: paths });
    result = null;
    await act(async () => { runtime.pluginPort!.postMessage({ protocol: runtime.protocol, id: '2', method: 'context.selectPaths', params: {} }); });
    expect(runtime.hostEvents).toContainEqual({ protocol: runtime.protocol, id: '2', ok: true, result: null });
    expect(runtime.hostEvents.some(message => message.event === 'host.context')).toBe(false);
  });

  it.each([false, true])('does not inject context controls for declared file and image permissions with detached=%s', async detached => {
    simulateRuntime();
    await mount(detached, false, {
      ...v2Launch([
        { id: 'context.files.selected', reason: '处理用户选择的文件内容' },
        { id: 'context.image', reason: '处理用户选择的图片内容' },
      ]),
      grantedPermissions: ['context.files.selected', 'context.image'],
    });
    await becomeReady();
    expect(button('添加文件')).toBeUndefined();
    expect(button('添加图片')).toBeUndefined();
    expect(container.querySelector('.plugin-context-actions')).toBeNull();
    expect(container.textContent).not.toContain('只向插件提供本次选择的内容');
  });

  it('waits for the broker to resume before asking the plugin to resume work', async () => {
    const runtime = simulateRuntime();
    await mount(false, false, v2Launch()); await becomeReady();
    await act(async () => { api.listeners.get('launcher-hidden')?.({}); });
    let finishResume: (() => void) | undefined;
    api.request.mockImplementation((method: string, params: { suspended?: boolean }) => method === 'set_plugin_session_suspended' && params.suspended === false
      ? new Promise<void>(resolve => { finishResume = resolve; }) : Promise.resolve());
    await act(async () => { api.listeners.get('launcher-shown')?.({}); });
    expect(runtime.hostEvents.some(message => message.event === 'host.resume')).toBe(false);
    await act(async () => { finishResume!(); });
    expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ event: 'host.resume' }));
  });
  const loadFrame = async () => {
    await act(async () => { container.querySelector('iframe')!.dispatchEvent(new Event('load')); });
  };
  const becomeReady = async () => {
    await loadFrame();
    await act(async () => { await vi.waitFor(() => { expect(api.request).toHaveBeenCalledWith('plugin_session_ready', { sessionId: launch.activation.sessionId }); }); });
  };

  it.each([false, true])('uses custom chrome only in detached windows (detached=%s)', async detached => {
    await mount(detached, false, { ...v2Launch(), runtime: { ...launch.runtime, manifest: { ...v2Launch().runtime.manifest, window: { frame: 'custom', transparent: true } } } });
    expect(container.querySelector('.plugin-view')?.classList.contains('is-custom')).toBe(detached);
    expect(container.querySelector('.plugin-header') !== null).toBe(!detached);
    expect(container.querySelector('iframe')).not.toBeNull();
    if (!detached) expect(button('独立窗口')).toBeDefined();
  });

  it('restores the host title bar without replacing the plugin iframe', async () => {
    const runtime = simulateRuntime();
    const current = { ...v2Launch(), runtime: { ...launch.runtime, manifest: { ...v2Launch().runtime.manifest, window: { frame: 'custom' as const } } } };
    await mount(true, false, current); await becomeReady();
    const iframe = container.querySelector('iframe');
    expect(container.querySelector('.plugin-header')).toBeNull();
    await act(async () => { api.listeners.get('plugin-window-frame-changed')?.({ sessionId: launch.activation.sessionId, frame: 'host' }); });
    expect(container.querySelector('.plugin-header')).not.toBeNull();
    expect(container.querySelector('iframe')).toBe(iframe);
    await act(async () => { runtime.statePort!.postMessage({ event: 'runtime.restore-window-frame' }); });
    expect(api.request).toHaveBeenCalledWith('set_plugin_window_frame', { sessionId: launch.activation.sessionId, frame: 'host' });
    api.request.mockImplementation(async (command, args) => command === 'set_plugin_window_frame' ? { frame: args.frame } : undefined);
    await press(button('使用自绘标题栏'));
    expect(api.request).toHaveBeenCalledWith('set_plugin_window_frame', { sessionId: launch.activation.sessionId, frame: 'custom' });
    expect(container.querySelector('.plugin-header')).toBeNull();
    expect(container.querySelector('iframe')).toBe(iframe);
  });

  it('restores host chrome from the recovery shortcut in the host page', async () => {
    await mount(true, false, v2Launch());
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F12', ctrlKey: true, altKey: true, shiftKey: true, cancelable: true })); });
    expect(api.request).toHaveBeenCalledWith('set_plugin_window_frame', { sessionId: launch.activation.sessionId, frame: 'host' });
  });

  it('restores host controls before ending a failed custom window startup', async () => {
    simulateRuntime();
    const onWindowFrameChanged = vi.fn();
    let restore!: (state: { frame: 'host'; alwaysOnTop: boolean; maximizable: boolean }) => void;
    api.request.mockImplementation(command => {
      if (command === 'plugin_session_ready') return Promise.reject(new Error('启动确认失败'));
      if (command === 'set_plugin_window_frame') return new Promise(resolve => { restore = resolve; });
      return Promise.resolve();
    });
    const current = { ...v2Launch(), runtime: { ...launch.runtime, manifest: { ...v2Launch().runtime.manifest, window: { frame: 'custom' as const, width: 64, height: 64 } } } };
    await mount(true, false, current, undefined, onWindowFrameChanged);
    expect(api.request).toHaveBeenCalledWith('set_plugin_window_frame', { sessionId: launch.activation.sessionId, frame: 'host' });
    expect(api.request.mock.calls.some(([command]) => command === 'end_plugin_session')).toBe(false);
    expect(container.querySelector('.plugin-header')).toBeNull();
    await act(async () => { restore({ frame: 'host', alwaysOnTop: false, maximizable: true }); });
    expect(onWindowFrameChanged).toHaveBeenCalledExactlyOnceWith('host');
    expect(container.querySelector('.plugin-header')).not.toBeNull();
    expect(container.querySelector('.plugin-failure')?.textContent).toContain('启动确认失败');
    expect(button('使用自绘标题栏')).toBeUndefined();
    expect(api.request).toHaveBeenCalledWith('end_plugin_session', { sessionId: launch.activation.sessionId });
    expect(onBack).not.toHaveBeenCalled();
    const closeFailure = [...container.querySelectorAll<HTMLButtonElement>('button')].find(control => control.textContent === '关闭窗口')!;
    await press(closeFailure);
    expect(onBack).toHaveBeenCalledExactlyOnceWith(launch.activation.sessionId);
  });

  it('closes a revoked custom window when host frame recovery is no longer authorized', async () => {
    simulateRuntime();
    const current = { ...v2Launch(), runtime: { ...launch.runtime, manifest: { ...v2Launch().runtime.manifest, window: { frame: 'custom' as const } } } };
    await mount(true, false, current); await becomeReady();
    api.request.mockImplementation(command => command === 'set_plugin_window_frame'
      ? Promise.reject({ code: 'E_CONTEXT_EXPIRED', message: '插件会话已结束。' }) : Promise.resolve());
    await act(async () => { api.listeners.get('plugin-revoked')?.(launch.runtime.manifest.id); });
    expect(api.request).toHaveBeenCalledWith('set_plugin_window_frame', { sessionId: launch.activation.sessionId, frame: 'host' });
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('插件会话已结束。'));
    expect(onBack).toHaveBeenCalledExactlyOnceWith(launch.activation.sessionId);
    expect(api.request.mock.calls.filter(([command]) => command === 'end_plugin_session')).toHaveLength(1);
    expect(container.querySelector('.plugin-failure')).toBeNull();
  });

  const mockDragGeometry = () => {
    const iframe = container.querySelector('iframe')!;
    vi.spyOn(iframe, 'getClientRects').mockReturnValue([{ left: 8, top: 66, width: 800, height: 600 }] as unknown as DOMRectList);
    vi.spyOn(iframe, 'getBoundingClientRect').mockReturnValue({ left: 8, top: 66, width: 800, height: 600 } as DOMRect);
    for (const [key, value] of Object.entries({ offsetWidth: 800, offsetHeight: 600, clientWidth: 800, clientHeight: 600, clientLeft: 0, clientTop: 0 })) {
      Object.defineProperty(iframe, key, { configurable: true, value });
    }
  };
  const nativeDrag = async (payload: object) => {
    await act(async () => { api.listeners.get('plugin-native-file-drag')?.({ sessionId: launch.activation.sessionId, ...payload }); });
  };

  it('delivers drop paths only after readiness, iframe hit testing and native record resolution', async () => {
    const runtime = simulateRuntime();
    let ready!: () => void;
    api.request.mockImplementation(command => command === 'plugin_session_ready' ? new Promise<void>(resolve => { ready = resolve; }) : Promise.resolve());
    await mount(false, false, v2Launch()); mockDragGeometry();
    const position = { x: 108, y: 166 };
    await nativeDrag({ phase: 'drop', position, dropId: 'before-ready' });
    expect(api.request).not.toHaveBeenCalledWith('resolve_plugin_file_drop', expect.anything());
    await act(async () => { ready(); });
    const result = { items: [{ path: 'C:\\Files\\sample.txt', name: 'sample.txt', kind: 'file', size: 42 }], errors: [] };
    api.request.mockImplementation(async command => command === 'resolve_plugin_file_drop' ? result : undefined);
    await nativeDrag({ phase: 'enter', position, paths: ['must-not-leak'] });
    expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ event: 'host.fileDragDrop', payload: { phase: 'enter', position: { x: 100, y: 100 } } }));
    await nativeDrag({ phase: 'drop', position: { x: 108, y: 20 }, dropId: 'host-title' });
    await nativeDrag({ sessionId: 'other-session', phase: 'drop', position, dropId: 'other-session' });
    expect(api.request).not.toHaveBeenCalledWith('resolve_plugin_file_drop', expect.anything());
    await nativeDrag({ phase: 'drop', position, dropId: 'valid-drop' });
    expect(api.request).toHaveBeenCalledWith('resolve_plugin_file_drop', { sessionId: launch.activation.sessionId, dropId: 'valid-drop' });
    expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ event: 'host.fileDragDrop', payload: { phase: 'drop', position: { x: 100, y: 100 }, ...result } }));
  });

  it('clears drag feedback on modal entry and discards metadata resolved while the modal is open', async () => {
    const runtime = simulateRuntime();
    await mount(false, false, v2Launch()); mockDragGeometry(); await becomeReady();
    let finish!: (value: unknown) => void;
    api.request.mockImplementation(command => command === 'resolve_plugin_file_drop' ? new Promise(resolve => { finish = resolve; }) : Promise.resolve());
    await nativeDrag({ phase: 'enter', position: { x: 108, y: 166 } });
    await nativeDrag({ phase: 'drop', position: { x: 108, y: 166 }, dropId: 'pending-drop' });
    await act(async () => { document.dispatchEvent(new CustomEvent('qtools:host-dialog-visibility', { detail: true })); });
    await act(async () => { finish({ items: [], errors: [] }); });
    expect(runtime.hostEvents.some(event => event.event === 'host.fileDragDrop' && (event.payload as { phase: string }).phase === 'drop')).toBe(false);
    expect(container.querySelector('iframe')?.hasAttribute('inert')).toBe(true);
  });

  it('emits window state after a native move without consuming plugin request sequence numbers', async () => {
    const runtime = simulateRuntime();
    await mount(true, false, v2Launch()); await becomeReady();
    const state = { mode: 'detached', frame: 'host', width: 800, height: 600, x: -200, y: 100, scaleFactor: 1.25, minimized: false, maximized: false, alwaysOnTop: false, resizable: true, maximizable: true, transparent: true, shadow: false };
    api.request.mockImplementation(async command => command === 'get_plugin_window_state' ? state : undefined);
    await act(async () => { api.listeners.get('tauri://move')?.({ x: -250, y: 125 }); });
    expect(api.request).toHaveBeenCalledWith('get_plugin_window_state', { sessionId: launch.activation.sessionId });
    expect(api.request.mock.calls.some(([command]) => command === 'plugin_request')).toBe(false);
    expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ event: 'host.windowStateChanged', payload: state }));
  });

  it('refreshes state for native window operations only in the matching plugin session', async () => {
    const runtime = simulateRuntime();
    await mount(true, false, v2Launch()); await becomeReady();
    const state = { mode: 'detached', frame: 'host', width: 800, height: 600, x: 0, y: 0, scaleFactor: 1, minimized: false, maximized: false, alwaysOnTop: true, resizable: true, maximizable: true, transparent: true, shadow: false };
    api.request.mockClear();
    api.request.mockImplementation(async command => command === 'get_plugin_window_state' ? state : undefined);
    await act(async () => { api.listeners.get('plugin-window-state-changed')?.({ sessionId: 'another-session' }); });
    expect(api.request).not.toHaveBeenCalled();
    await act(async () => { api.listeners.get('plugin-window-state-changed')?.({ sessionId: launch.activation.sessionId }); });
    expect(api.request).toHaveBeenCalledExactlyOnceWith('get_plugin_window_state', { sessionId: launch.activation.sessionId });
    expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ event: 'host.windowStateChanged', payload: state }));
    expect(button('取消置顶')?.getAttribute('aria-pressed')).toBe('true');
  });

  it('relays only the active generation UI requests into the plugin and returns the result to the host', async () => {
    simulateRuntime();
    const binding = { generation: 4, viewId: 'dev-view-active', pluginSessionId: launch.activation.sessionId };
    await mount(false, false, launch, binding);
    await becomeReady();
    const send = api.listeners.get('dev-ui-request');
    await act(async () => send?.({ requestId: '4-7', generation: 3, viewId: binding.viewId, method: 'inspect', params: {} }));
    expect(framePostMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'qtools:dev-control' }), '*');

    await act(async () => send?.({ requestId: '4-8', generation: 4, viewId: binding.viewId, method: 'inspect', params: {} }));
    expect(framePostMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'qtools:dev-control', requestId: '4-8', generation: 4, viewId: binding.viewId, operation: 'inspect',
    }), '*');

    const source = container.querySelector('iframe')!.contentWindow;
    await act(async () => window.dispatchEvent(new MessageEvent('message', {
      source,
      data: { type: 'qtools:dev-result', requestId: '4-8', generation: 4, viewId: binding.viewId, result: { title: 'Ready' } },
    })));
    expect(api.request).toHaveBeenCalledWith('dev_bridge_reply', {
      requestId: '4-8', generation: 4, viewId: binding.viewId, result: { title: 'Ready' }, error: undefined,
    });
  });
  const header = () => container.querySelector<HTMLElement>('.plugin-header')!;
  const button = (name: string) => [...container.querySelectorAll<HTMLButtonElement>('button')]
    .find(element => element.getAttribute('aria-label') === name || element.textContent?.trim() === name)!;
  const pressDetachKey = async (options: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key: 'd', code: 'KeyD', ctrlKey: true, bubbles: true, cancelable: true, ...options });
    await act(async () => { document.activeElement!.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  const press = async (element: Element, options: MouseEventInit = {}) => {
    await act(async () => {
      element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, ...options }));
      element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0, ...options }));
      element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...options }));
    });
  };

  const developmentLaunch = (sessionId = launch.activation.sessionId, mode: 'static' | 'server' = 'static', generation = 1): PluginLaunch => ({
    ...launch,
    activation: { ...launch.activation, sessionId, query: 'development command input' },
    development: {
      projectId: 'local-project-test', projectRoot: 'D:\\Plugins\\example', mode,
      entry: mode === 'server' ? 'http://127.0.0.1:5173/' : 'src/index.html',
      activeView: { generation, viewId: `view-${sessionId}`, pluginSessionId: sessionId, windowLabel: 'main' },
    },
  });
  const mountReadyDevelopment = async (current: PluginLaunch) => {
    await mount(false, false, current);
    await act(async () => { await vi.waitFor(() => {
      expect(api.request).toHaveBeenCalledWith('plugin_session_ready', { sessionId: current.activation.sessionId });
    }); });
  };

  it('refreshes only the active source project and binds the replacement session after it succeeds', async () => {
    simulateRuntime();
    const current = developmentLaunch();
    const next = developmentLaunch('plugin-session-updated', 'static', 2);
    await mountReadyDevelopment(current);
    const originalFrame = container.querySelector('iframe');
    let complete!: (value: PluginLaunch) => void;
    api.request.mockImplementation((command: string) => command === 'dev_run_project'
      ? new Promise<PluginLaunch>(resolve => { complete = resolve; }) : Promise.resolve());

    await act(async () => { api.listeners.get('dev-source-changed')?.({ projectId: 'another-project', pluginId: 'another-plugin' }); });
    expect(api.request.mock.calls.some(([command]) => command === 'dev_run_project')).toBe(false);
    await act(async () => { api.listeners.get('dev-source-changed')?.({ projectId: current.development!.projectId, pluginId: current.runtime.manifest.id }); });
    expect(api.request).toHaveBeenCalledWith('dev_run_project', {
      projectId: current.development!.projectId, commandId: current.activation.commandId, text: current.activation.query,
      expectedSessionId: current.activation.sessionId,
    });
    expect(container.querySelector('iframe')).toBe(originalFrame);
    expect(button('重载开发插件').disabled).toBe(true);
    expect(onBack).not.toHaveBeenCalled();

    await act(async () => { complete(next); });
    expect(container.querySelector('iframe')).not.toBe(originalFrame);
    expect(button('重载开发插件').disabled).toBe(false);
    await act(async () => { await vi.waitFor(() => {
      expect(api.request).toHaveBeenCalledWith('plugin_session_ready', { sessionId: next.activation.sessionId });
    }); });
    await act(async () => { api.listeners.get('dev-ui-request')?.({
      requestId: '2-1', generation: 2, viewId: next.development!.activeView!.viewId, method: 'inspect', params: {},
    }); });
    expect(framePostMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'qtools:dev-control', generation: 2, viewId: next.development!.activeView!.viewId,
    }), '*');
  });

  it('keeps the current iframe on a failed refresh and clears the error after recovery', async () => {
    simulateRuntime();
    const current = developmentLaunch();
    await mountReadyDevelopment(current);
    const originalFrame = container.querySelector('iframe');
    api.request.mockImplementation(async (command: string) => {
      if (command === 'dev_run_project') throw new Error('manifest.json 格式无效');
    });
    await press(button('重载开发插件'));
    expect(container.querySelector('iframe')).toBe(originalFrame);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('manifest.json 格式无效');
    expect(button('重载开发插件').disabled).toBe(false);
    expect(onBack).not.toHaveBeenCalled();
    expect(api.request.mock.calls.some(([command]) => command === 'end_plugin_session')).toBe(false);

    const recovered = developmentLaunch('plugin-session-recovered', 'static', 2);
    api.request.mockImplementation(async (command: string) => command === 'dev_run_project' ? recovered : undefined);
    await act(async () => { api.listeners.get('dev-source-changed')?.({ pluginId: current.runtime.manifest.id }); });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('iframe')).not.toBe(originalFrame);
    await press(button('调试开发插件'));
    expect(api.request).toHaveBeenCalledWith('dev_open_devtools', { sessionId: recovered.activation.sessionId });
  });

  it.each([
    { projectId: 'local-project-test', message: '源码清单无效' },
    { pluginId: launch.runtime.manifest.id, message: '插件源码不可用' },
  ])('reports source errors for the current project while retaining its frame ($message)', async payload => {
    await mount(false, false, developmentLaunch());
    const originalFrame = container.querySelector('iframe');
    await act(async () => { api.listeners.get('dev-project-error')?.({ projectId: 'another-project', pluginId: 'another-plugin', message: '无关错误' }); });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => { api.listeners.get('dev-project-error')?.(payload); });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(payload.message);
    expect(container.querySelector('iframe')).toBe(originalFrame);
    expect(api.request.mock.calls.some(([command]) => command === 'dev_run_project' || command === 'end_plugin_session')).toBe(false);
  });

  it('leaves unrelated ended sessions open and returns when the current development session ends', async () => {
    const current = developmentLaunch();
    await mount(false, false, current);
    await act(async () => { api.listeners.get('dev-session-ended')?.({
      sessionId: 'another-session', pluginId: current.runtime.manifest.id,
    }); });
    expect(onBack).not.toHaveBeenCalled();
    await act(async () => { api.listeners.get('dev-session-ended')?.({
      sessionId: current.activation.sessionId, pluginId: current.runtime.manifest.id,
    }); });
    expect(onBack).toHaveBeenCalledOnce();
    expect(onBack).toHaveBeenCalledWith(current.activation.sessionId);
    expect(api.request.mock.calls.some(([command]) => command === 'end_plugin_session')).toBe(false);
  });

  it('ignores ended development notifications for production views', async () => {
    await mount();
    await act(async () => { api.listeners.get('dev-session-ended')?.({
      sessionId: launch.activation.sessionId, pluginId: launch.runtime.manifest.id,
    }); });
    expect(onBack).not.toHaveBeenCalled();
    expect(api.request.mock.calls.some(([command]) => command === 'end_plugin_session')).toBe(false);
  });

  it('matches ended notifications against the refreshed development session', async () => {
    const current = developmentLaunch();
    const next = developmentLaunch('plugin-session-replacement', 'static', 2);
    await mount(false, false, current);
    api.request.mockImplementation(async (command: string) => command === 'dev_run_project' ? next : undefined);
    await press(button('重载开发插件'));
    await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 0)); });
    api.request.mockClear();
    await act(async () => { api.listeners.get('dev-session-ended')?.({
      sessionId: current.activation.sessionId, pluginId: current.runtime.manifest.id,
    }); });
    expect(onBack).not.toHaveBeenCalled();
    await act(async () => { api.listeners.get('dev-session-ended')?.({
      sessionId: next.activation.sessionId, pluginId: next.runtime.manifest.id,
    }); });
    expect(onBack).toHaveBeenCalledOnce();
    expect(api.request.mock.calls.some(([command]) => command === 'end_plugin_session')).toBe(false);
  });

  it('keeps the refreshed iframe when the parent receives the same session after the run response', async () => {
    simulateRuntime();
    const current = developmentLaunch();
    const next = developmentLaunch('plugin-session-response-first', 'static', 2);
    await mountReadyDevelopment(current);
    api.request.mockImplementation(async (command: string) => command === 'dev_run_project' ? next : undefined);
    await press(button('重载开发插件'));
    await act(async () => { await vi.waitFor(() => {
      expect(api.request).toHaveBeenCalledWith('plugin_session_ready', { sessionId: next.activation.sessionId });
    }); });
    const refreshedFrame = container.querySelector('iframe');

    await mount(false, false, { ...next, activation: { ...next.activation } });
    await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 0)); });
    expect(container.querySelector('iframe')).toBe(refreshedFrame);
    expect(api.request).not.toHaveBeenCalledWith('end_plugin_session', { sessionId: next.activation.sessionId });
    expect(api.request.mock.calls.filter(([command]) => command === 'dev_run_project')).toHaveLength(1);
    await press(button('调试开发插件'));
    expect(api.request).toHaveBeenCalledWith('dev_open_devtools', { sessionId: next.activation.sessionId });
  });

  it('keeps the current iframe when the parent receives the new session before the run response', async () => {
    simulateRuntime();
    const current = developmentLaunch();
    const next = developmentLaunch('plugin-session-event-first', 'static', 2);
    await mountReadyDevelopment(current);
    let complete!: (value: PluginLaunch) => void;
    api.request.mockImplementation((command: string) => command === 'dev_run_project'
      ? new Promise<PluginLaunch>(resolve => { complete = resolve; }) : Promise.resolve());
    await act(async () => { api.listeners.get('dev-source-changed')?.({ pluginId: current.runtime.manifest.id }); });
    await mount(false, false, next);
    await act(async () => { await vi.waitFor(() => {
      expect(api.request).toHaveBeenCalledWith('plugin_session_ready', { sessionId: next.activation.sessionId });
    }); });
    const refreshedFrame = container.querySelector('iframe');

    await act(async () => { complete({ ...next, activation: { ...next.activation } }); });
    await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 0)); });
    expect(container.querySelector('iframe')).toBe(refreshedFrame);
    expect(api.request).not.toHaveBeenCalledWith('end_plugin_session', { sessionId: next.activation.sessionId });
    expect(api.request.mock.calls.filter(([command]) => command === 'dev_run_project')).toHaveLength(1);
    expect(button('重载开发插件').disabled).toBe(false);
  });

  it.each(['static', 'server', 'production'] as const)('uses the expected iframe sandbox for %s plugins', async mode => {
    await mount(false, false, mode === 'production' ? launch : developmentLaunch(undefined, mode));
    expect(container.querySelector('iframe')?.getAttribute('sandbox')).toBe(mode === 'server' ? 'allow-scripts allow-same-origin' : 'allow-scripts');
    expect(button('重载开发插件') !== undefined).toBe(mode !== 'production');
    expect(button('调试开发插件') !== undefined).toBe(mode !== 'production');
    if (mode === 'production') {
      await act(async () => { api.listeners.get('dev-source-changed')?.({ pluginId: launch.runtime.manifest.id }); });
      expect(api.request.mock.calls.some(([command]) => command === 'dev_run_project')).toBe(false);
    }
  });

  it('uses the current development session for reload and debugging buttons and shortcuts', async () => {
    await mount(false, false, developmentLaunch());
    const next = developmentLaunch('plugin-session-button-reload', 'static', 2);
    api.request.mockImplementation(async (command: string) => command === 'dev_run_project' ? next : undefined);
    await press(button('调试开发插件'));
    expect(api.request).toHaveBeenCalledWith('dev_open_devtools', { sessionId: launch.activation.sessionId });
    await press(button('重载开发插件'));
    expect(api.request).toHaveBeenCalledWith('dev_run_project', {
      projectId: 'local-project-test', commandId: launch.activation.commandId, text: 'development command input',
      expectedSessionId: launch.activation.sessionId,
    });
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'I', ctrlKey: true, shiftKey: true, cancelable: true })); });
    expect(api.request).toHaveBeenCalledWith('dev_open_devtools', { sessionId: next.activation.sessionId });
    const second = developmentLaunch('plugin-session-keyboard-reload', 'static', 3);
    api.request.mockImplementation(async (command: string) => command === 'dev_run_project' ? second : undefined);
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', metaKey: true, cancelable: true })); });
    expect(api.request.mock.calls.filter(([command]) => command === 'dev_run_project')).toHaveLength(2);
    await press(button('调试开发插件'));
    expect(api.request).toHaveBeenCalledWith('dev_open_devtools', { sessionId: second.activation.sessionId });
  });

  it('merges source changes received during a refresh into one additional refresh', async () => {
    await mount(false, false, developmentLaunch());
    const complete: ((value: PluginLaunch) => void)[] = [];
    api.request.mockImplementation((command: string) => command === 'dev_run_project'
      ? new Promise<PluginLaunch>(resolve => { complete.push(resolve); }) : Promise.resolve());
    await act(async () => {
      for (let index = 0; index < 3; index++) api.listeners.get('dev-source-changed')?.({ pluginId: launch.runtime.manifest.id });
    });
    expect(api.request.mock.calls.filter(([command]) => command === 'dev_run_project')).toHaveLength(1);
    await act(async () => { complete[0](developmentLaunch('plugin-session-first-refresh', 'static', 2)); });
    expect(api.request.mock.calls.filter(([command]) => command === 'dev_run_project')).toHaveLength(2);
    await act(async () => { complete[1](developmentLaunch('plugin-session-final-refresh', 'static', 3)); });
    expect(api.request.mock.calls.filter(([command]) => command === 'dev_run_project')).toHaveLength(2);
    expect(button('重载开发插件').disabled).toBe(false);
    await press(button('调试开发插件'));
    expect(api.request).toHaveBeenCalledWith('dev_open_devtools', { sessionId: 'plugin-session-final-refresh' });
  });

  it.each(['resolve', 'reject'] as const)('does not replay a queued development refresh after unmount (%s)', async outcome => {
    await mount(false, false, developmentLaunch());
    let complete!: (value: PluginLaunch) => void;
    let fail!: (error: unknown) => void;
    api.request.mockImplementation((command: string) => command === 'dev_run_project'
      ? new Promise<PluginLaunch>((resolve, reject) => { complete = resolve; fail = reject; }) : Promise.resolve());
    await act(async () => {
      api.listeners.get('dev-source-changed')?.({ pluginId: launch.runtime.manifest.id });
      api.listeners.get('dev-source-changed')?.({ pluginId: launch.runtime.manifest.id });
    });
    expect(api.request.mock.calls.filter(([command]) => command === 'dev_run_project')).toHaveLength(1);
    await unmount();
    await act(async () => {
      if (outcome === 'resolve') complete(developmentLaunch('disposed-refresh-session', 'static', 2));
      else fail(new Error('插件窗口已关闭'));
    });
    expect(api.request.mock.calls.filter(([command]) => command === 'dev_run_project')).toHaveLength(1);
    expect(onBack).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('ignores a late source event after its development view has unmounted', async () => {
    await mount(false, false, developmentLaunch());
    const listener = api.listeners.get('dev-source-changed')!;
    await unmount();
    await act(async () => { listener({ pluginId: launch.runtime.manifest.id }); });
    expect(api.request.mock.calls.some(([command]) => command === 'dev_run_project')).toBe(false);
  });

  it('opens embedded with a detach action and without native window controls', async () => {
    await mount();
    expect(button('返回搜索')).toBeDefined();
    const detach = button('独立窗口');
    expect(detach).toBeDefined();
    expect(detach.classList.contains('icon-button')).toBe(true);
    expect(detach.textContent?.trim()).toBe('');
    expect(detach.getAttribute('aria-label')).toBe('独立窗口');
    expect(detach.title).toBe('独立窗口（Ctrl+D）');
    expect(detach.getAttribute('aria-busy')).toBe('false');
    expect(detach.querySelector('.lucide-arrow-up-right')).not.toBeNull();
    expect(detach.disabled).toBe(true);
    expect(container.querySelector('.plugin-header .badge')).toBeNull();
    const actions = container.querySelector('.plugin-header-actions')!;
    expect(actions.contains(button('独立窗口'))).toBe(true);
    expect(container.querySelector('.window-controls')).toBeNull();
    expect(container.querySelector('.window-pin')).toBeNull();
    expect(api.window.isAlwaysOnTop).not.toHaveBeenCalled();
  });

  it('returns from an embedded frame through the host Escape transport and ends its session once', async () => {
    const runtime = simulateRuntime();
    await mount(); await becomeReady();
    expect(runtime.escapeToHost).toBe(true);
    await act(async () => { runtime.statePort!.postMessage({ event: 'runtime.escape' }); });
    expect(onBack).toHaveBeenCalledOnce();
    expect(api.request).toHaveBeenCalledWith('end_plugin_session', { sessionId: launch.activation.sessionId });
    expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ event: 'host.dispose', payload: { reason: 'closed' } }));
    await act(async () => { runtime.statePort!.postMessage({ event: 'runtime.escape' }); });
    await unmount();
    expect(onBack).toHaveBeenCalledOnce();
    expect(api.request.mock.calls.filter(([command]) => command === 'end_plugin_session')).toHaveLength(1);
  });

  it('allows Escape to leave an embedded plugin while its startup is pending', async () => {
    await mount(); await loadFrame();
    const [, , ports] = framePostMessage.mock.calls.find(([message]) => message.type === 'qtools:state-init')!;
    await act(async () => { (ports[0] as MemoryPort).postMessage({ event: 'runtime.escape' }); });
    expect(onBack).toHaveBeenCalledOnce();
    expect(api.request).toHaveBeenCalledWith('end_plugin_session', { sessionId: launch.activation.sessionId });
  });

  it('keeps the plugin inert and ignores frame Escape while a host business dialog is open', async () => {
    const runtime = simulateRuntime();
    document.documentElement.dataset.qtoolsHostDialogOpen = 'true';
    await mount(); await becomeReady();
    const frame = container.querySelector('iframe')!;
    expect(frame.hasAttribute('inert')).toBe(true);
    await act(async () => { runtime.statePort!.postMessage({ event: 'runtime.escape' }); });
    expect(onBack).not.toHaveBeenCalled();
    await act(async () => {
      document.documentElement.dataset.qtoolsHostDialogOpen = 'false';
      document.dispatchEvent(new CustomEvent('qtools:host-dialog-visibility', { detail: false }));
    });
    expect(frame.hasAttribute('inert')).toBe(false);
    await act(async () => {
      document.dispatchEvent(new CustomEvent('qtools:host-dialog-visibility', { detail: true }));
      runtime.statePort!.postMessage({ event: 'runtime.escape' });
    });
    expect(frame.hasAttribute('inert')).toBe(true);
    expect(onBack).not.toHaveBeenCalled();
    await act(async () => {
      document.dispatchEvent(new CustomEvent('qtools:host-dialog-visibility', { detail: false }));
      runtime.statePort!.postMessage({ event: 'runtime.escape' });
    });
    expect(onBack).toHaveBeenCalledOnce();
  });

  it('does not close detached plugins or accept Escape from unrelated window messages', async () => {
    const runtime = simulateRuntime();
    await mount(true); await becomeReady();
    expect(runtime.escapeToHost).toBe(false);
    await act(async () => {
      runtime.statePort!.postMessage({ event: 'runtime.escape' });
      window.dispatchEvent(new MessageEvent('message', { data: { event: 'runtime.escape' } }));
    });
    expect(onBack).not.toHaveBeenCalled();
    expect(api.request.mock.calls.some(([command]) => command === 'end_plugin_session')).toBe(false);
  });

  it('ignores frame Escape while a window transfer is in progress', async () => {
    const runtime = simulateRuntime();
    await mount(); await becomeReady();
    await press(button('独立窗口'));
    await act(async () => { runtime.statePort!.postMessage({ event: 'runtime.escape' }); });
    expect(onBack).not.toHaveBeenCalled();
    expect(api.request.mock.calls.some(([command]) => command === 'end_plugin_session')).toBe(false);
    expect(container.querySelector('.plugin-moving')).not.toBeNull();
  });

  it('shows native controls without a return-to-main action in a detached window', async () => {
    await mount(true);
    const actions = container.querySelector('.plugin-header-actions')!;
    expect(button('返回主窗口')).toBeUndefined();
    expect(container.querySelector('.plugin-header .badge')).toBeNull();
    expect(actions.querySelector('.window-controls')).not.toBeNull();
    expect(button('最小化')).toBeDefined();
    expect(button('最大化')).toBeDefined();
    expect(button('关闭')).toBeDefined();
    expect(button('置顶').getAttribute('aria-pressed')).toBe('false');
    expect(api.window.isAlwaysOnTop).toHaveBeenCalledOnce();
  });

  it('shows the detached window actual pin state and reports a failed toggle without changing it', async () => {
    api.window.isAlwaysOnTop.mockResolvedValue(true);
    api.window.setAlwaysOnTop.mockRejectedValueOnce(new Error('原生置顶切换失败'));
    await mount(true);
    const pin = button('取消置顶');
    expect(pin.getAttribute('aria-pressed')).toBe('true');
    expect(pin.title).toBe('取消置顶');
    await press(pin);
    expect(api.window.setAlwaysOnTop).toHaveBeenCalledWith(false);
    expect(pin.getAttribute('aria-pressed')).toBe('true');
    expect(pin.title).toBe('取消置顶');
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('原生置顶切换失败'));
    expect(api.window.startDragging).not.toHaveBeenCalled();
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

  for (const [label, method] of [['置顶', 'setAlwaysOnTop'], ['最小化', 'minimize'], ['最大化', 'maximize'], ['关闭', 'close']] as const) {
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

  it('captures the current form state before opening an independent window', async () => {
    const runtime = simulateRuntime();
    await mount();
    await becomeReady();
    expect(runtime.detachToHost).toBe(true);
    const detach = button('独立窗口');
    expect(detach.disabled).toBe(false);
    await press(detach.querySelector('svg')!);
    expect(detach.disabled).toBe(true);
    expect(detach.textContent?.trim()).toBe('');
    expect(detach.getAttribute('aria-label')).toBe('独立窗口');
    expect(detach.title).toBe('正在迁移到独立窗口…');
    expect(detach.getAttribute('aria-busy')).toBe('true');
    await act(async () => { detach.click(); detach.click(); });
    expect(runtime.stateCalls.map(call => call.method)).toEqual(['ready', 'snapshot']);
    expect(api.request).toHaveBeenCalledWith('open_plugin_window', { sessionId: launch.activation.sessionId, viewState: runtime.snapshot });
    expect(api.request.mock.calls.filter(([method]) => method === 'open_plugin_window')).toHaveLength(1);
    expect(api.window.startDragging).not.toHaveBeenCalled();
    expect(onBack).not.toHaveBeenCalled();
    expect(container.querySelector('iframe')).not.toBeNull();
    expect(container.querySelector('.plugin-moving')).not.toBeNull();
    expect(api.request.mock.calls.some(([name]) => name === 'end_plugin_session')).toBe(false);
  });

  it.each([{ ctrlKey: true }, { ctrlKey: false, metaKey: true }])('transfers the view once from a focused header button with %o', async options => {
    const runtime = simulateRuntime();
    await mount(); await becomeReady();
    button('返回搜索').focus();
    expect(document.activeElement).toBe(button('返回搜索'));
    expect(await pressDetachKey(options)).toBe(true);
    expect(api.request).toHaveBeenCalledWith('open_plugin_window', { sessionId: launch.activation.sessionId, viewState: runtime.snapshot });
    await pressDetachKey(options);
    await act(async () => { runtime.statePort!.postMessage({ event: 'runtime.detach' }); });
    expect(runtime.stateCalls.map(call => call.method)).toEqual(['ready', 'snapshot']);
    expect(api.request.mock.calls.filter(([command]) => command === 'open_plugin_window')).toHaveLength(1);
  });

  it('ignores detach until the plugin reports ready', async () => {
    await mount(); await loadFrame();
    expect(button('独立窗口').disabled).toBe(true);
    expect(await pressDetachKey()).toBe(false);
    expect(api.request.mock.calls.some(([command]) => command === 'open_plugin_window')).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it('ignores detach during composition and host dialogs and for modified or repeated keys', async () => {
    const runtime = simulateRuntime();
    await mount(); await becomeReady();
    for (const options of [
      { altKey: true }, { shiftKey: true }, { metaKey: true }, { ctrlKey: false }, { key: 'f', code: 'KeyF' },
      { isComposing: true }, { keyCode: 229 }, { repeat: true },
    ]) {
      await pressDetachKey(options);
      expect(runtime.stateCalls.map(call => call.method), JSON.stringify(options)).toEqual(['ready']);
    }
    await act(async () => { document.dispatchEvent(new CustomEvent('qtools:host-dialog-visibility', { detail: true })); });
    await pressDetachKey();
    await act(async () => { runtime.statePort!.postMessage({ event: 'runtime.detach' }); });
    expect(runtime.stateCalls.map(call => call.method)).toEqual(['ready']);
    expect(api.request.mock.calls.some(([command]) => command === 'open_plugin_window')).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it('ignores both host and frame detach shortcuts after switching to an independent window', async () => {
    const runtime = simulateRuntime();
    await mount(true); await becomeReady();
    expect(runtime.detachToHost).toBe(false);
    expect(await pressDetachKey()).toBe(false);
    await act(async () => { runtime.statePort!.postMessage({ event: 'runtime.detach' }); });
    expect(runtime.stateCalls.map(call => call.method)).toEqual(['ready']);
    expect(api.request.mock.calls.some(([command]) => command === 'open_plugin_window')).toBe(false);
  });

  it('opens the independent window from the iframe shortcut through the same state transfer', async () => {
    const runtime = simulateRuntime();
    await mount();
    await becomeReady();
    expect(runtime.detachToHost).toBe(true);
    await act(async () => { runtime.statePort!.postMessage({ event: 'runtime.detach' }); });
    await vi.waitFor(() => {
      expect(api.request).toHaveBeenCalledWith('open_plugin_window', { sessionId: launch.activation.sessionId, viewState: runtime.snapshot });
    });
    expect(runtime.stateCalls.map(call => call.method)).toEqual(['ready', 'snapshot']);
    expect(api.request.mock.calls.filter(([method]) => method === 'open_plugin_window')).toHaveLength(1);
  });

  it('moves a development plugin through the header action with its current input state', async () => {
    const runtime = simulateRuntime();
    const current = developmentLaunch();
    await mountReadyDevelopment(current);
    const detach = button('独立窗口');
    expect(container.querySelector('.plugin-header-actions')?.contains(detach)).toBe(true);
    expect(button('重载开发插件')).toBeDefined();
    expect(button('调试开发插件')).toBeDefined();
    expect(detach.disabled).toBe(false);
    await press(detach);
    expect(api.request).toHaveBeenCalledWith('open_plugin_window', { sessionId: current.activation.sessionId, viewState: runtime.snapshot });
    expect(runtime.stateCalls.map(call => call.method)).toEqual(['ready', 'snapshot']);
    expect(onBack).not.toHaveBeenCalled();
    expect(api.request.mock.calls.some(([command]) => command === 'end_plugin_session')).toBe(false);
  });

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
    expect(button('返回主窗口')).toBeUndefined();
  });

  it('preserves source contents when a custom snapshot never resolves', async () => {
    const runtime = simulateRuntime();
    await mount(); await becomeReady();
    const originalFrame = container.querySelector('iframe');
    runtime.holdSnapshot = true;
    vi.useFakeTimers();
    try {
      await press(button('独立窗口'));
      await act(async () => { await vi.advanceTimersByTimeAsync(5001); });
      expect(container.querySelector('iframe')).toBe(originalFrame);
      expect(button('独立窗口').disabled).toBe(false);
      expect(onError).toHaveBeenCalledWith(expect.stringContaining('超时'));
      expect(api.request.mock.calls.some(([name]) => name === 'open_plugin_window' || name === 'end_plugin_session')).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('rolls back a target whose custom restore never resolves', async () => {
    const runtime = simulateRuntime();
    runtime.holdRestore = true;
    vi.useFakeTimers();
    try {
      await mount(true, false, { ...launch, viewState: runtime.snapshot });
      await loadFrame();
      await act(async () => { await vi.advanceTimersByTimeAsync(5001); });
      expect(api.request).toHaveBeenCalledWith('cancel_plugin_transfer', { sessionId: launch.activation.sessionId });
      expect(api.request.mock.calls.some(([name]) => name === 'plugin_session_ready' || name === 'end_plugin_session')).toBe(false);
      expect(onBack).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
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
