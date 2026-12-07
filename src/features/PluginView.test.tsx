// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"enableIframePageLoading":true}}
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginView, pluginFailure } from './PluginView';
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

  const mount = async (detached = false, strict = false, currentLaunch = launch) => {
    const view = <PluginView launch={currentLaunch} detached={detached} onBack={onBack} onError={onError} />;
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
      protocol: 'qtools.plugin/1',
    };
    framePostMessage.mockImplementation((...args: unknown[]) => {
      const [message, , ports] = args as [{ type?: string; protocol?: string; escapeToHost?: boolean }, unknown, MemoryPort[]];
      if (message?.type === 'qtools:state-init') {
        runtime.statePort = ports[0];
        runtime.escapeToHost = message.escapeToHost === true;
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

  it('uses stable permission errors when legacy clipboard or URL confirmation is declined', async () => {
    const runtime = simulateRuntime();
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    const legacy: PluginLaunch = { ...launch, grantedPermissions: ['clipboard.readText', 'shell.openUrl'], runtime: { ...launch.runtime, manifest: { ...launch.runtime.manifest, permissions: [{ id: 'clipboard.readText', reason: '读取用户复制的内容' }, { id: 'shell.openUrl', reason: '打开用户选择的网页' }] } } };
    await mount(false, false, legacy); await becomeReady();
    for (const [index, method] of ['clipboard.readText', 'shell.openUrl'].entries()) {
      const id = String(index + 1);
      await act(async () => { runtime.pluginPort!.postMessage({ protocol: runtime.protocol, id, method, params: { url: 'https://example.com' } }); });
      expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ id, ok: false, error: expect.objectContaining({ code: 'E_PERMISSION_DENIED' }) }));
    }
    expect(api.request.mock.calls.some(([method]) => method === 'plugin_request')).toBe(false);
  });

  it('shows the declared permission purpose in host consent and allows rejection', async () => {
    const runtime = simulateRuntime();
    await mount(false, false, v2Launch([{ id: 'network.request', reason: '声明中的网络用途说明' }]));
    await becomeReady();
    await act(async () => { runtime.pluginPort!.postMessage({ protocol: runtime.protocol, id: '1', method: 'permissions.request', params: { permission: 'network.request', reason: '伪造的用途', scope: { kind: 'all-public' } } }); });
    expect(api.request).toHaveBeenCalledWith('plugin_request', expect.objectContaining({ method: 'permissions.request' }));
    const dialog = container.querySelector('[role=dialog]')!;
    expect(dialog.textContent).toContain('声明中的网络用途说明');
    expect(dialog.textContent).not.toContain('伪造的用途');
    const radio = [...dialog.querySelectorAll<HTMLInputElement>('input[type=radio]')];
    expect(radio[0].checked).toBe(true);
    expect(radio[1].checked).toBe(false);
    await press(button('拒绝'));
    expect(container.querySelector('[role=dialog]')).toBeNull();
    expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ id: '1', ok: false, error: expect.objectContaining({ code: 'E_PERMISSION_DENIED' }) }));
    expect(api.request.mock.calls.some(([method]) => method === 'grant_plugin_permission')).toBe(false);
  });

  it('grants only the range and lifetime selected by the user in host consent', async () => {
    const runtime = simulateRuntime();
    api.request.mockImplementation(async (method: string) => method === 'grant_plugin_permission' ? { grantId: 'host-grant', permission: 'network.request' } : undefined);
    await mount(false, false, v2Launch([{ id: 'network.request', reason: '读取指定网络接口的数据' }]));
    await becomeReady();
    await act(async () => { runtime.pluginPort!.postMessage({ protocol: runtime.protocol, id: '1', method: 'permissions.request', params: { permission: 'network.request', scope: { origins: ['https://example.com'], methods: ['GET'] } } }); });
    await act(async () => { container.querySelector<HTMLFormElement>('[role=dialog] form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(api.request).toHaveBeenCalledWith('grant_plugin_permission', {
      pluginId: 'base64', sessionId: launch.activation.sessionId,
      spec: { permission: 'network.request', lifetime: 'once', scope: { kind: 'origins', origins: ['https://example.com'], methods: ['GET'], allowHttp: false } },
    });
    expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ event: 'host.permissionsChanged' }));
  });

  it('keeps runtime consent open and the plugin request pending when the host cannot save a grant', async () => {
    const runtime = simulateRuntime();
    await mount(false, false, v2Launch([{ id: 'storage', reason: '保存用户指定的插件偏好' }]));
    await becomeReady();
    api.request.mockImplementation(async (method: string) => {
      if (method === 'grant_plugin_permission') throw new Error('授权存储暂时不可用');
    });
    await act(async () => { runtime.pluginPort!.postMessage({ protocol: runtime.protocol, id: '1', method: 'permissions.request', params: { permission: 'storage' } }); });
    await act(async () => { container.querySelector<HTMLFormElement>('[role=dialog] form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(container.querySelector('[role=dialog]')).not.toBeNull();
    expect(container.querySelector('[role=alert]')?.textContent).toBe('授权存储暂时不可用');
    expect(runtime.hostEvents.some(message => 'id' in message && message.id === '1')).toBe(false);
    expect(container.querySelector('iframe')?.hasAttribute('inert')).toBe(true);
    await press(button('拒绝'));
    expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ id: '1', ok: false, error: expect.objectContaining({ code: 'E_PERMISSION_DENIED' }) }));
  });

  it('does not accept plugin-provided native execution confirmation', async () => {
    const runtime = simulateRuntime();
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    await mount(false, false, v2Launch([{ id: 'process.execute', reason: '执行已获信任的本地工具' }]));
    await becomeReady();
    api.request.mockImplementation(async (method: string) => method === 'get_plugin_execution_details' ? { executable: 'C:\\example.exe', sha256: 'trusted-host-hash', args: [], cwd: null } : undefined);
    await act(async () => { runtime.pluginPort!.postMessage({ protocol: runtime.protocol, id: '1', method: 'process.execute', params: { executable: 'C:\\example.exe', confirmed: true } }); });
    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('不受插件文件或网络范围约束'));
    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('trusted-host-hash'));
    expect(api.request.mock.calls.some(([method]) => method === 'plugin_request')).toBe(false);
    expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ id: '1', ok: false, error: expect.objectContaining({ code: 'E_CANCELLED' }) }));
  });

  it('executes with the hash and arguments verified by the host', async () => {
    const runtime = simulateRuntime();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await mount(false, false, v2Launch([{ id: 'process.execute', reason: '执行用户已经授权的本地工具' }]));
    await becomeReady();
    api.request.mockImplementation(async (method: string) => method === 'get_plugin_execution_details' ? { executable: 'C:\\example.exe', sha256: 'actual-host-hash', args: ['--version'], cwd: null } : null);
    await act(async () => { runtime.pluginPort!.postMessage({ protocol: runtime.protocol, id: '1', method: 'process.execute', params: { executable: 'C:\\example.exe', args: ['--version'], sha256: 'plugin-claimed-hash', confirmed: true } }); });
    expect(api.request).toHaveBeenCalledWith('plugin_request', expect.objectContaining({ method: 'process.execute', params: { executable: 'C:\\example.exe', args: ['--version'], sha256: 'actual-host-hash', cwd: null, confirmed: true } }));
  });

  it('requires host confirmation before recursive deletion and sets its own confirmation', async () => {
    const runtime = simulateRuntime();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await mount(false, false, v2Launch([{ id: 'fs.delete', reason: '删除指定目录中的文件' }]));
    await becomeReady();
    await act(async () => { runtime.pluginPort!.postMessage({ protocol: runtime.protocol, id: '1', method: 'fs.delete', params: { path: 'C:\\selected', recursive: true, confirmed: false } }); });
    expect(api.request).toHaveBeenCalledWith('plugin_request', expect.objectContaining({ method: 'fs.delete', params: { path: 'C:\\selected', recursive: true, confirmed: true } }));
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
    const detach = button('独立窗口');
    expect(detach).toBeDefined();
    expect(detach.classList.contains('icon-button')).toBe(true);
    expect(detach.textContent?.trim()).toBe('');
    expect(detach.getAttribute('aria-label')).toBe('独立窗口');
    expect(detach.title).toBe('独立窗口');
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

  it('keeps frame Escape from dismissing host consent and lets dialog Escape reject the request', async () => {
    const runtime = simulateRuntime();
    await mount(false, false, v2Launch([{ id: 'storage', reason: '保存插件偏好' }]));
    await becomeReady();
    await act(async () => { runtime.pluginPort!.postMessage({ protocol: runtime.protocol, id: '1', method: 'permissions.request', params: { permission: 'storage' } }); });
    await act(async () => { runtime.statePort!.postMessage({ event: 'runtime.escape' }); });
    const dialog = container.querySelector('[role=dialog]')!;
    expect(dialog).not.toBeNull();
    expect(onBack).not.toHaveBeenCalled();
    await act(async () => { dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(container.querySelector('[role=dialog]')).toBeNull();
    expect(onBack).not.toHaveBeenCalled();
    expect(runtime.hostEvents).toContainEqual(expect.objectContaining({ id: '1', ok: false, error: expect.objectContaining({ code: 'E_PERMISSION_DENIED' }) }));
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
