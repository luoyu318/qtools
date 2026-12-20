// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PluginCommandPanel } from './PluginCommandPanel';
import type { PluginDescriptor } from '../types';

const api = vi.hoisted(() => ({ request: vi.fn(), listeners: new Map<string, (payload: unknown) => void>() }));
vi.mock('../services/api', () => ({
  desktop: true, request: api.request, errorText: (error: unknown) => error instanceof Error ? error.message : String(error),
  subscribe: async (name: string, callback: (payload: unknown) => void) => { api.listeners.set(name, callback); return () => { api.listeners.delete(name); }; },
}));

const plugin: PluginDescriptor = {
  id: 'dev.test.commands', name: 'Commands', version: '1.0.0', description: '', publisher: '', enabled: true, packageHash: 'hash',
  permissions: [], grantedPermissions: [], commands: [{ id: 'main', title: '打开工具', keywords: ['tool'] }, { id: 'copy', title: '复制结果', keywords: ['copy'], mode: 'action' }, { id: 'sync', title: '同步数据', keywords: ['sync'], mode: 'background' }],
};
const binding = { pluginId: plugin.id, commandId: 'copy', shortcut: 'Ctrl+Alt+C', active: true, error: null };
let container: HTMLDivElement;
let root: Root;
const notify = vi.fn();
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  api.request.mockReset().mockResolvedValue([]); api.listeners.clear(); notify.mockReset();
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });
const mount = async (descriptor = plugin) => { await act(async () => root.render(<PluginCommandPanel plugin={descriptor} notify={notify} />)); };
const recorder = (title = '复制结果') => container.querySelector<HTMLButtonElement>(`[aria-label="${title}的全局快捷键"]`)!;
const button = (title: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find(element => element.textContent?.trim() === title)!;
const click = async (element: HTMLElement) => { await act(async () => element.click()); };
const keydown = async (key: string, options: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });
  await act(async () => { recorder().dispatchEvent(event); });
  return event;
};

it('shows command modes and saves or removes a normalized global shortcut', async () => {
  api.request.mockImplementation(async (command: string, args?: { shortcut: string | null }) => command === 'set_plugin_shortcut' && args?.shortcut ? [{ ...binding, shortcut: args.shortcut }] : []);
  await mount();
  expect(container.textContent).toContain('打开界面'); expect(container.textContent).toContain('快捷操作'); expect(container.textContent).toContain('后台任务');
  await click(recorder());
  expect((await keydown('c', { code: 'KeyC', ctrlKey: true, altKey: true })).defaultPrevented).toBe(true);
  expect(api.request).toHaveBeenCalledWith('set_plugin_shortcut', { pluginId: plugin.id, commandId: 'copy', shortcut: 'Ctrl+Alt+C' });
  expect(recorder().textContent).toBe('Ctrl + Alt + C'); expect(container.textContent).toContain('已注册');
  await click(button('解除绑定'));
  expect(api.request).toHaveBeenCalledWith('set_plugin_shortcut', { pluginId: plugin.id, commandId: 'copy', shortcut: null });
  expect(recorder().textContent).toBe('录制快捷键');
});

it('cancels recording on Escape or Tab and ignores modifier-only, composition and repeated keys', async () => {
  await mount(); await click(recorder());
  await keydown('Control', { code: 'ControlLeft', ctrlKey: true });
  await keydown('c', { code: 'KeyC', ctrlKey: true, isComposing: true });
  await keydown('c', { code: 'KeyC', ctrlKey: true, repeat: true });
  await keydown('c', { code: 'KeyC' });
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('请至少使用');
  expect(recorder().getAttribute('aria-pressed')).toBe('true');
  expect((await keydown('Escape')).defaultPrevented).toBe(true);
  expect(recorder().getAttribute('aria-pressed')).toBe('false');
  await click(recorder());
  expect((await keydown('Tab')).defaultPrevented).toBe(false);
  expect(recorder().getAttribute('aria-pressed')).toBe('false');
  expect(api.request.mock.calls.some(([command]) => command === 'set_plugin_shortcut')).toBe(false);
});

it('keeps the previous binding visible when a conflicting replacement is rejected', async () => {
  api.request.mockImplementation(async (command: string) => {
    if (command === 'set_plugin_shortcut') throw new Error('此组合键已用于呼出 Qtools，请选择其他组合。');
    return [binding];
  });
  await mount(); await click(recorder());
  await keydown(' ', { code: 'Space', altKey: true });
  expect(recorder().textContent).toBe('Ctrl + Alt + C');
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('已用于呼出 Qtools');
  expect(notify).toHaveBeenCalledWith('此组合键已用于呼出 Qtools，请选择其他组合。');
});

it('shows inactive or system-conflicted bindings and retries registration on refresh', async () => {
  api.request.mockResolvedValue([{ ...binding, active: false, error: '组合键被系统或其他应用占用' }]);
  await mount();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('其他应用占用');
  expect(container.textContent).toContain('未注册');
  api.request.mockResolvedValue([binding]); await click(button('刷新快捷键'));
  expect(container.querySelector('[role="alert"]')).toBeNull(); expect(container.textContent).toContain('已注册');
  await mount({ ...plugin, enabled: false });
  expect(container.textContent).toContain('插件停用，快捷键已暂停');
  expect(recorder().disabled).toBe(false);
});

it('shows load failures and enables recording only after a successful retry', async () => {
  api.request.mockRejectedValueOnce(new Error('状态读取失败'));
  await mount();
  expect(recorder().disabled).toBe(true);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('状态读取失败');
  await click(button('刷新快捷键'));
  expect(recorder().disabled).toBe(false); expect(container.querySelector('[role="alert"]')).toBeNull();
});

it('ignores stale refreshes during a save and blocks repeated updates until it settles', async () => {
  let finishLoad!: (value: unknown) => void;
  let finishSave!: (value: unknown) => void;
  await mount();
  api.request.mockImplementation((command: string) => command === 'set_plugin_shortcut' ? new Promise(resolve => { finishSave = resolve; }) : new Promise(resolve => { finishLoad = resolve; }));
  await act(async () => api.listeners.get('plugin-shortcuts-changed')?.(null));
  await click(recorder()); await keydown('c', { code: 'KeyC', ctrlKey: true, altKey: true });
  expect(recorder().disabled).toBe(true);
  await keydown('c', { code: 'KeyC', ctrlKey: true, altKey: true });
  expect(api.request.mock.calls.filter(([command]) => command === 'set_plugin_shortcut')).toHaveLength(1);
  await act(async () => finishSave([binding]));
  await act(async () => finishLoad([]));
  expect(recorder().textContent).toBe('Ctrl + Alt + C'); expect(recorder().disabled).toBe(false);
});

it('releases event subscriptions and ignores an in-flight response when unmounted', async () => {
  let finishLoad!: (value: unknown) => void;
  api.request.mockImplementation(() => new Promise(resolve => { finishLoad = resolve; }));
  await mount(); await act(async () => root.unmount());
  expect(api.listeners.size).toBe(0);
  await act(async () => finishLoad([binding]));
  expect(notify).not.toHaveBeenCalled();
});

it('keeps internal child commands out of global shortcut controls', async () => {
  await mount({ ...plugin, commands: [...plugin.commands, { id: 'child', title: 'Internal child', keywords: [], internal: true }] });
  expect(container.textContent).not.toContain('Internal child');
  expect(recorder()).not.toBeNull();
  await mount({ ...plugin, commands: [{ id: 'child', title: 'Internal child', keywords: [], internal: true }] });
  expect(container.textContent).toContain('此插件没有注册可搜索命令');
  expect(container.querySelector('[data-shortcut-recording]')).toBeNull();
});
