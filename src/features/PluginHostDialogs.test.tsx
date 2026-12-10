// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PluginHostDialogs } from './PluginHostDialogs';

const api = vi.hoisted(() => ({ request: vi.fn(), listeners: new Map<string, (payload: unknown) => void>() }));
vi.mock('../services/api', () => ({
  request: api.request, errorText: (error: unknown) => error instanceof Error ? error.message : String(error),
  subscribe: async (name: string, callback: (payload: unknown) => void) => {
    api.listeners.set(name, callback);
    return () => { api.listeners.delete(name); };
  },
}));

let container: HTMLDivElement;
let root: Root;
const onError = vi.fn();
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  api.request.mockReset().mockResolvedValue(null); api.listeners.clear(); onError.mockReset();
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  await act(async () => root.render(<PluginHostDialogs onError={onError} />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove(); vi.unstubAllGlobals();
});
const emit = async (event: string, payload: unknown) => { await act(async () => { api.listeners.get(event)?.(payload); }); };
const click = async (label: string) => {
  const button = [...container.querySelectorAll('button')].find(item => item.textContent === label)!;
  await act(async () => button.click());
};
const dialog = (requestId: string, method = 'dialog.confirm', params: Record<string, unknown> = { title: '保存结果', message: '继续保存？' }) => ({
  requestId, pluginId: 'dev.example.background', pluginName: '后台工具', method, params,
});

it('shows business dialogs from a background plugin without mounting a plugin view', async () => {
  await emit('plugin-dialog-request', dialog('one'));
  expect(container.querySelector('[role="dialog"]')?.textContent).toContain('后台工具');
  expect(container.querySelector('[role="dialog"]')?.textContent).toContain('保存结果');
  expect(container.querySelector('iframe')).toBeNull();
  await click('确认');
  expect(api.request).toHaveBeenCalledWith('resolve_plugin_dialog', { requestId: 'one', result: true });
  expect(container.querySelector('[role="dialog"]')).toBeNull();
});

it('queues requests and returns the actual selection before showing the next prompt', async () => {
  await emit('plugin-dialog-request', dialog('select', 'dialog.select', { title: '目标', options: [{ id: 'file-a', label: '文件 A' }, { id: 'file-b', label: '文件 B' }] }));
  await emit('plugin-dialog-request', dialog('prompt', 'dialog.prompt', { title: '名称', defaultValue: '初始名称' }));
  expect(container.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  const select = container.querySelector('select')!;
  await act(async () => { select.value = 'file-b'; select.dispatchEvent(new Event('change', { bubbles: true })); });
  await click('选择');
  expect(api.request).toHaveBeenCalledWith('resolve_plugin_dialog', { requestId: 'select', result: 'file-b' });
  expect(container.querySelector('[role="dialog"]')?.textContent).toContain('名称');
  const input = container.querySelector('input')!;
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe('初始名称');
  await click('确定');
  expect(api.request).toHaveBeenCalledWith('resolve_plugin_dialog', { requestId: 'prompt', result: '初始名称' });
});

it('removes cancelled active and queued dialogs and ignores a late replay of an aborted request', async () => {
  await emit('plugin-dialog-request', dialog('one'));
  await emit('plugin-dialog-request', dialog('two'));
  await emit('plugin-dialog-cancelled', { requestId: 'two' });
  await emit('plugin-dialog-cancelled', { requestId: 'one' });
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  await emit('plugin-dialog-request', dialog('one'));
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(api.request).not.toHaveBeenCalled();
});

it('deduplicates active requests and keeps the answer visible if host delivery fails', async () => {
  api.request.mockRejectedValueOnce(new Error('宿主连接暂时不可用'));
  await emit('plugin-dialog-request', dialog('one'));
  await emit('plugin-dialog-request', dialog('one'));
  await click('确认');
  expect(onError).toHaveBeenCalledWith('宿主连接暂时不可用');
  expect(container.querySelector('[role="dialog"]')).not.toBeNull();
  await click('确认');
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(api.request).toHaveBeenCalledTimes(2);
});

it('cancels on Escape and resolves queued requests when the host view unmounts', async () => {
  await emit('plugin-dialog-request', dialog('one'));
  await emit('plugin-dialog-request', dialog('two', 'dialog.prompt', { title: '名称' }));
  await act(async () => { container.querySelector('[role="dialog"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
  expect(api.request).toHaveBeenCalledWith('resolve_plugin_dialog', { requestId: 'one', result: false });
  await act(async () => root.render(null));
  expect(api.request).toHaveBeenCalledWith('resolve_plugin_dialog', { requestId: 'two', result: null });
});

it('rejects malformed business dialog payloads without leaving the host request hanging', async () => {
  await emit('plugin-dialog-request', dialog('invalid', 'dialog.select', { title: '目标', options: [] }));
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(onError).toHaveBeenCalledOnce();
  expect(api.request).toHaveBeenCalledWith('resolve_plugin_dialog', { requestId: 'invalid', result: null });
});
