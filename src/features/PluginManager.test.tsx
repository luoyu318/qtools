// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PluginManager } from './PluginManager';
import type { InspectedPlugin, PluginDescriptor } from '../types';

const api = vi.hoisted(() => ({
  request: vi.fn(), listen: vi.fn(),
  handlers: [] as ((event: { payload: unknown }) => void)[], stops: [] as ReturnType<typeof vi.fn>[],
}));
vi.mock('../services/api', () => ({
  desktop: true, request: api.request, errorText: String,
  subscribe: async () => () => {},
}));
vi.mock('@tauri-apps/api/webview', () => ({ getCurrentWebview: () => ({ onDragDropEvent: api.listen }) }));

const installed: PluginDescriptor = {
  id: 'dev.test.update', name: 'Update test', version: '1.0.0', description: '', publisher: '',
  manifestVersion: 2, packageHash: 'old', enabled: false, commands: [],
  permissions: [{ id: 'storage', reason: 'settings' }, { id: 'fs.read', reason: 'files' }, { id: 'ui.notify', reason: 'removed' }],
  grantedPermissions: ['storage', 'fs.read', 'ui.notify'],
};
const inspected: InspectedPlugin = {
  packageHash: 'new', compressedBytes: 1, unpackedBytes: 1,
  existing: { version: '1.0.0', packageHash: 'old', grantedPermissions: installed.grantedPermissions },
  manifest: {
    id: installed.id, name: installed.name, version: '1.1.0', manifestVersion: 2,
    engines: { qtools: '*' }, entry: 'index.html', contributes: { commands: [] },
    permissions: [{ id: 'storage', reason: 'settings' }, { id: 'fs.read', reason: 'files' }, { id: 'network.request', reason: 'new' }],
  },
};

let container: HTMLDivElement;
let root: Root;
const notify = vi.fn();
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  api.request.mockReset();
  api.listen.mockReset(); api.handlers.length = 0; api.stops.length = 0;
  api.listen.mockImplementation(async (handler: (event: { payload: unknown }) => void) => {
    const stop = vi.fn(); api.handlers.push(handler); api.stops.push(stop); return stop;
  });
  notify.mockReset();
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => window.setTimeout(() => callback(performance.now()), 0));
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(handle => window.clearTimeout(handle));
  window.history.replaceState({}, '', '/');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mockPackages(existing: boolean) {
  api.request.mockImplementation(async (method: string) => {
    if (method === 'list_plugins') return existing ? [installed] : [];
    if (method === 'inspect_plugin') return existing ? inspected : { ...inspected, existing: undefined };
    if (method === 'list_plugin_repositories') return [];
    return {};
  });
}

async function choosePackage(size?: number) {
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  input.focus();
  const file = new File(['package'], 'update.qplugin');
  if (size !== undefined) Object.defineProperty(file, 'size', { value: size });
  Object.defineProperty(file, 'arrayBuffer', { value: async () => new ArrayBuffer(1) });
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
}

async function inspectPackage(existing: boolean) {
  mockPackages(existing);
  await act(async () => root.render(<PluginManager notify={notify} />));
  await choosePackage();
}

const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find(element => element.textContent?.trim() === label)!;
const click = async (element: HTMLElement) => { await act(async () => element.click()); };
const settleFocus = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); }); };
const press = async (key: string, shiftKey = false) => {
  const event = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true });
  await act(async () => { (document.activeElement ?? document).dispatchEvent(event); });
  return event;
};
const reviewDialog = () => container.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
const sendNativeDropEvent = async (payload: unknown) => {
  await act(async () => { api.handlers.at(-1)!({ payload }); });
};

it('shows declared capabilities as information and installs without granting them', async () => {
  await inspectPackage(true);
  const capabilities = container.querySelector('[aria-label="插件能力说明"]')!;
  expect(capabilities.querySelectorAll('input')).toHaveLength(0);
  expect(capabilities.querySelectorAll('.plugin-permission')).toHaveLength(3);
  expect(capabilities.textContent).toContain('network.request');
  expect(capabilities.textContent).toContain('未声明的调用也可执行');
  await click(button('确认更新'));
  expect(api.request).toHaveBeenCalledWith('install_plugin', expect.objectContaining({
    grantedPermissions: [], resetData: false, expectedHash: 'new',
  }));
  expect(api.request.mock.calls.some(([method]) => method === 'set_plugin_permissions' || method === 'grant_plugin_permission')).toBe(false);
});

it('displays all declarations without approval controls on first installation', async () => {
  await inspectPackage(false);
  const capabilities = container.querySelector('[aria-label="插件能力说明"]')!;
  expect(capabilities.querySelectorAll('.plugin-permission')).toHaveLength(3);
  expect(capabilities.querySelector('input, select, button')).toBeNull();
  expect(button('安装插件').disabled).toBe(false);
});

it('accepts Node packages above the previous size cap and rejects packages larger than 256 MiB before reading', async () => {
  mockPackages(false);
  await act(async () => root.render(<PluginManager notify={notify} />));
  await choosePackage(32 * 1024 * 1024);
  expect(api.request).toHaveBeenCalledWith('inspect_plugin', expect.anything());
  expect(reviewDialog()).not.toBeNull();
  await click(button('取消'));
  api.request.mockClear();
  await choosePackage(256 * 1024 * 1024 + 1);
  expect(api.request).not.toHaveBeenCalledWith('inspect_plugin', expect.anything());
  expect(notify).toHaveBeenCalledWith('插件包不能超过 256 MiB。');
});

it('accepts a dropped .qplugin through the same review and install flow at 200% display scaling', async () => {
  mockPackages(false);
  vi.stubGlobal('devicePixelRatio', 2);
  await act(async () => root.render(<PluginManager notify={notify} />));
  const workspace = container.querySelector<HTMLElement>('.plugin-manager-workspace')!;
  vi.spyOn(workspace, 'getBoundingClientRect').mockReturnValue({
    left: 10, top: 20, right: 900, bottom: 800, width: 890, height: 780, x: 10, y: 20, toJSON() {},
  });

  workspace.scrollTop = 500;
  await sendNativeDropEvent({ type: 'enter', paths: ['C:\\Tools\\update.QPLUGIN'], position: { x: 1200, y: 1000 } });
  expect(workspace.classList.contains('plugin-drop-active')).toBe(true);
  const overlay = container.querySelector('.plugin-drop-overlay')!;
  expect(overlay.textContent).toContain('松开即可检查插件包');
  expect(workspace.contains(overlay)).toBe(false);
  expect(workspace.scrollTop).toBe(500);
  await sendNativeDropEvent({ type: 'drop', paths: ['C:\\Tools\\update.QPLUGIN'], position: { x: 1200, y: 1000 } });

  expect(api.request).toHaveBeenCalledWith('inspect_plugin', { packagePath: 'C:\\Tools\\update.QPLUGIN' });
  expect(reviewDialog()).not.toBeNull();
  await click(button('安装插件'));
  expect(api.request).toHaveBeenCalledWith('install_plugin', expect.objectContaining({
    packagePath: 'C:\\Tools\\update.QPLUGIN', expectedHash: 'new', grantedPermissions: [],
  }));
  expect(reviewDialog()).toBeNull();
});

it('keeps the first package when native drops arrive before the inspection state renders and while its preview is open', async () => {
  mockPackages(false);
  await act(async () => root.render(<PluginManager notify={notify} />));
  const workspace = container.querySelector<HTMLElement>('.plugin-manager-workspace')!;
  vi.spyOn(workspace, 'getBoundingClientRect').mockReturnValue({
    left: 10, top: 20, right: 900, bottom: 800, width: 890, height: 780, x: 10, y: 20, toJSON() {},
  });
  let finish!: (result: InspectedPlugin) => void;
  const pending = new Promise<InspectedPlugin>(resolve => { finish = resolve; });
  const fallback = api.request.getMockImplementation()!;
  api.request.mockImplementation((method: string, ...args: unknown[]) => method === 'inspect_plugin' ? pending : fallback(method, ...args));
  const drop = (name: string) => api.handlers.at(-1)!({ payload: { type: 'drop', paths: [`C:\\Tools\\${name}.qplugin`], position: { x: 400, y: 250 } } });

  await act(async () => { drop('first'); drop('second'); });
  expect(api.request.mock.calls.filter(([method]) => method === 'inspect_plugin')).toHaveLength(1);
  expect(api.request).toHaveBeenCalledWith('inspect_plugin', { packagePath: 'C:\\Tools\\first.qplugin' });
  expect(reviewDialog()).toBeNull();
  await act(async () => finish({ ...inspected, existing: undefined }));
  expect(reviewDialog()?.querySelector('#plugin-review-title')?.textContent).toBe(inspected.manifest.name);
  await act(async () => drop('third'));
  expect(api.request.mock.calls.filter(([method]) => method === 'inspect_plugin')).toHaveLength(1);
  await click(button('安装插件'));
  expect(api.request).toHaveBeenCalledWith('install_plugin', expect.objectContaining({ packagePath: 'C:\\Tools\\first.qplugin' }));
  expect(reviewDialog()).toBeNull();
});

it('allows retrying a dropped package after inspection fails and choosing another after cancellation', async () => {
  mockPackages(false);
  await act(async () => root.render(<PluginManager notify={notify} />));
  const workspace = container.querySelector<HTMLElement>('.plugin-manager-workspace')!;
  vi.spyOn(workspace, 'getBoundingClientRect').mockReturnValue({
    left: 10, top: 20, right: 900, bottom: 800, width: 890, height: 780, x: 10, y: 20, toJSON() {},
  });
  const fallback = api.request.getMockImplementation()!;
  let attempts = 0;
  api.request.mockImplementation((method: string, ...args: unknown[]) => {
    if (method === 'inspect_plugin' && ++attempts === 1) return Promise.reject(new Error('插件包读取失败'));
    return fallback(method, ...args);
  });
  const drop = { type: 'drop', paths: ['C:\\Tools\\update.qplugin'], position: { x: 400, y: 250 } };
  await sendNativeDropEvent(drop);
  expect(notify).toHaveBeenCalledWith(expect.stringContaining('插件包读取失败'));
  expect(reviewDialog()).toBeNull();
  await sendNativeDropEvent(drop);
  expect(reviewDialog()).not.toBeNull();
  await click(button('取消'));
  await sendNativeDropEvent({ ...drop, paths: ['C:\\Tools\\another.qplugin'] });
  expect(api.request).toHaveBeenCalledWith('inspect_plugin', { packagePath: 'C:\\Tools\\another.qplugin' });
  expect(reviewDialog()).not.toBeNull();
});

it.each(['resolve', 'reject'] as const)('ignores a late inspection %s after leaving plugin management', async outcome => {
  mockPackages(false);
  await act(async () => root.render(<PluginManager notify={notify} />));
  let finish!: (result: InspectedPlugin) => void;
  let fail!: (reason: Error) => void;
  const pending = new Promise<InspectedPlugin>((resolve, reject) => { finish = resolve; fail = reject; });
  const fallback = api.request.getMockImplementation()!;
  api.request.mockImplementation((method: string, ...args: unknown[]) => method === 'inspect_plugin' ? pending : fallback(method, ...args));
  await choosePackage();
  expect(api.request).toHaveBeenCalledWith('inspect_plugin', expect.anything());
  await act(async () => root.render(<div>已返回搜索</div>));
  notify.mockClear();
  await act(async () => { if (outcome === 'resolve') finish(inspected); else fail(new Error('插件包读取失败')); });
  expect(notify).not.toHaveBeenCalled();
  expect(api.stops.at(-1)).toHaveBeenCalledTimes(1);
  expect(reviewDialog()).toBeNull();
  expect(container.textContent).toBe('已返回搜索');
});

it('clears plugin drag highlighting and ignores drops outside the workspace or without a .qplugin', async () => {
  mockPackages(false);
  await act(async () => root.render(<PluginManager notify={notify} />));
  const workspace = container.querySelector<HTMLElement>('.plugin-manager-workspace')!;
  vi.spyOn(workspace, 'getBoundingClientRect').mockReturnValue({
    left: 10, top: 20, right: 900, bottom: 800, width: 890, height: 780, x: 10, y: 20, toJSON() {},
  });

  await sendNativeDropEvent({ type: 'enter', paths: ['C:\\Tools\\update.qplugin'], position: { x: 400, y: 250 } });
  expect(workspace.classList.contains('plugin-drop-active')).toBe(true);
  await sendNativeDropEvent({ type: 'leave' });
  expect(workspace.classList.contains('plugin-drop-active')).toBe(false);
  await sendNativeDropEvent({ type: 'drop', paths: ['C:\\Tools\\update.qplugin'], position: { x: 5, y: 5 } });
  await sendNativeDropEvent({ type: 'drop', paths: ['C:\\Tools\\update.zip'], position: { x: 400, y: 250 } });
  expect(api.request).not.toHaveBeenCalledWith('inspect_plugin', expect.anything());
  expect(notify).toHaveBeenCalledWith('请一次拖入一个 .qplugin 插件包。');
});

it('previews and installs a local package over the current repository page without changing its navigation or scroll', async () => {
  mockPackages(true);
  await act(async () => root.render(<PluginManager notify={notify} />));
  await click(button('从仓库安装'));
  const repositories = container.querySelector<HTMLElement>('.plugin-repositories')!;
  const workspace = container.querySelector<HTMLElement>('.plugin-manager-workspace')!;
  workspace.scrollTop = 217;
  const address = window.location.href;
  await choosePackage();

  const dialog = reviewDialog()!;
  expect(dialog).not.toBeNull();
  expect(dialog.getAttribute('aria-labelledby')).toBe('plugin-review-title');
  expect(dialog.querySelector('#plugin-review-title')?.textContent).toBe(installed.name);
  expect(dialog.querySelector('.plugin-review') ?? (dialog.matches('.plugin-review') ? dialog : null)).not.toBeNull();
  expect(button('仓库订阅').getAttribute('aria-pressed')).toBe('true');
  expect(repositories.hidden).toBe(false);
  expect(container.querySelector('.plugin-filterbar')).toBeNull();
  expect(window.location.href).toBe(address);
  expect(workspace.scrollTop).toBe(217);

  await click(button('取消'));
  expect(reviewDialog()).toBeNull();
  expect(repositories.hidden).toBe(false);
  expect(workspace.scrollTop).toBe(217);
  await choosePackage();
  await click(button('确认更新'));
  expect(reviewDialog()).toBeNull();
  expect(button('仓库订阅').getAttribute('aria-pressed')).toBe('true');
  expect(repositories.hidden).toBe(false);
  expect(container.querySelector('.plugin-filterbar')).toBeNull();
  expect(window.location.href).toBe(address);
  expect(workspace.scrollTop).toBe(217);
});

it('keeps local installation preview over the same plugin details and restores focus when the close button dismisses it', async () => {
  mockPackages(true);
  await act(async () => root.render(<PluginManager notify={notify} />));
  await click(container.querySelector<HTMLButtonElement>(`[aria-label="查看${installed.name}详情"]`)!);
  await settleFocus();
  const detail = container.querySelector('.plugin-detail-page');
  const workspace = container.querySelector<HTMLElement>('.plugin-manager-workspace')!;
  workspace.scrollTop = 321;
  const address = window.location.href;
  await choosePackage();
  await settleFocus();
  expect(reviewDialog()).not.toBeNull();
  expect(container.querySelector('.plugin-detail-page')).toBe(detail);
  expect(window.location.href).toBe(address);
  expect(workspace.scrollTop).toBe(321);
  await click(container.querySelector<HTMLButtonElement>('[aria-label="关闭安装预览"]')!);
  await settleFocus();
  expect(reviewDialog()).toBeNull();
  expect(container.querySelector('.plugin-detail-page')).toBe(detail);
  expect(window.location.href).toBe(address);
  expect(workspace.scrollTop).toBe(321);
  expect(document.activeElement).toBe(container.querySelector('input[type="file"]'));
});

it('saves plugin and command preferences separately and can recover a hidden window', async () => {
  const commands = ['main','small'].map(id => ({id, title: id, keywords: [id]}));
  let prefs = {};
  api.request.mockImplementation(async (method: string, payload) => {
    if (method === 'list_plugins') return [{ ...installed, commands }];
    if (method !== 'desktop_control') return [];
    if (payload.actionName === 'save') prefs = payload.value;
    return { prefs, tray: true, windows: [{command:'main',visible:false,hit:{mode:'normal'}}] };
  });
  await act(async () => root.render(<PluginManager notify={notify} />));
  await click(container.querySelector<HTMLButtonElement>(`[aria-label="查看${installed.name}详情"]`)!);
  const change = async (label: string, value: string) => {
    const el = container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
    await act(async () => { el.value = value; el.dispatchEvent(new Event('change', { bubbles: true })); });
  };
  await change('默认打开方式', 'detached');
  await change('打开方式 small', 'embedded');
  expect(prefs).toEqual({openMode:'detached', commands:{small:'embedded'}});
  expect(container.textContent).toContain('已隐藏');
  await click(Array.from(container.querySelectorAll('button')).find(el => el.textContent === '恢复可操作窗口')!);
  expect(api.request).toHaveBeenCalledWith('desktop_control', {actionName:'recover', pluginId:installed.id, value:null});
});

it('keeps plugin details open when Escape cancels command shortcut recording', async () => {
  const commandPlugin = { ...installed, commands: [{ id: 'main', title: '打开工具', keywords: ['tool'] }] };
  api.request.mockImplementation(async (method: string) => method === 'list_plugins' ? [commandPlugin] : []);
  await act(async () => root.render(<PluginManager notify={notify} />));
  await click(container.querySelector<HTMLButtonElement>(`[aria-label="查看${installed.name}详情"]`)!);
  await settleFocus();
  const recorder = container.querySelector<HTMLButtonElement>('[aria-label="打开工具的全局快捷键"]')!;
  await click(recorder); recorder.focus();
  expect((await press('Escape')).defaultPrevented).toBe(true);
  expect(recorder.getAttribute('aria-pressed')).toBe('false');
  expect(container.querySelector('.plugin-detail-page')).not.toBeNull();
  expect(api.request.mock.calls.some(([method]) => method === 'set_plugin_shortcut')).toBe(false);
});

it('contains keyboard focus in the preview and uses Escape to dismiss it without leaving plugin details', async () => {
  mockPackages(true);
  await act(async () => root.render(<PluginManager notify={notify} />));
  await click(container.querySelector<HTMLButtonElement>(`[aria-label="查看${installed.name}详情"]`)!);
  await settleFocus();
  const address = window.location.href;
  await choosePackage();
  await settleFocus();
  const dialog = reviewDialog()!;
  expect(dialog).not.toBeNull();
  expect(dialog.contains(document.activeElement)).toBe(true);
  const controls = [...dialog.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]')];
  expect(controls.length).toBeGreaterThan(1);
  const first = controls[0];
  const last = controls.at(-1)!;
  last.focus();
  expect((await press('Tab')).defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(first);
  first.focus();
  expect((await press('Tab', true)).defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(last);

  expect((await press('Escape')).defaultPrevented).toBe(true);
  await settleFocus();
  expect(reviewDialog()).toBeNull();
  expect(container.querySelector('.plugin-detail-page')).not.toBeNull();
  expect(window.location.href).toBe(address);
  expect(document.activeElement).toBe(container.querySelector('input[type="file"]'));
});

it('keeps the capability preview fixed while installation is pending and prevents duplicate installation', async () => {
  await inspectPackage(true);
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  api.request.mockImplementation(async (method: string) => {
    if (method === 'install_plugin') return pending;
    if (method === 'list_plugins') return [installed];
    return {};
  });
  const dialog = reviewDialog()!;
  const disclosure = dialog.querySelector('.plugin-permissions')!.textContent;
  const confirm = button('确认更新');
  await click(confirm);
  const close = dialog.querySelector<HTMLButtonElement>('[aria-label="关闭安装预览"]')!;
  expect(close.disabled).toBe(true);
  expect(button('取消').disabled).toBe(true);
  expect(confirm.disabled).toBe(true);
  await click(close);
  await click(button('取消'));
  await click(confirm);
  await press('Escape');
  expect(reviewDialog()).toBe(dialog);
  expect(dialog.querySelector('.plugin-permissions')!.textContent).toBe(disclosure);
  expect(api.request.mock.calls.filter(([method]) => method === 'install_plugin')).toHaveLength(1);
  await act(async () => finish());
  expect(reviewDialog()).toBeNull();
  expect(api.request).toHaveBeenCalledWith('list_plugins');
});

it('retains the local capability preview after installation failure and retries the same package', async () => {
  await inspectPackage(true);
  const dialog = reviewDialog()!;
  const disclosure = dialog.querySelector('.plugin-permissions')!.textContent;
  let attempts = 0;
  api.request.mockImplementation(async (method: string) => {
    if (method === 'install_plugin' && ++attempts === 1) throw new Error('插件目录暂时不可写');
    if (method === 'list_plugins') return [installed];
    return {};
  });
  await click(button('确认更新'));
  expect(reviewDialog()).toBe(dialog);
  expect(dialog.querySelector('.plugin-permissions')!.textContent).toBe(disclosure);
  expect(button('确认更新').disabled).toBe(false);
  expect(notify).toHaveBeenCalledWith(expect.stringContaining('插件目录暂时不可写'));
  await click(button('确认更新'));
  const calls = api.request.mock.calls.filter(([method]) => method === 'install_plugin');
  expect(calls).toHaveLength(2);
  expect(calls[0][1]).toEqual(calls[1][1]);
  expect(calls[1][1]).toMatchObject({ grantedPermissions: [], expectedHash: 'new' });
  expect(reviewDialog()).toBeNull();
});
