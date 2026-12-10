// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PluginRuntimePanel } from './PluginRuntimePanel';

const api = vi.hoisted(() => ({ request: vi.fn(), listeners: new Map<string, (payload: unknown) => void>() }));
vi.mock('../services/api', () => ({
  request: api.request, errorText: (error: unknown) => error instanceof Error ? error.message : String(error),
  subscribe: async (name: string, callback: (payload: unknown) => void) => {
    api.listeners.set(name, callback); return () => { api.listeners.delete(name); };
  },
}));

let container: HTMLDivElement;
let root: Root;
const onError = vi.fn();
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  api.request.mockReset().mockResolvedValue([]); api.listeners.clear(); onError.mockReset();
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });
const mount = async () => { await act(async () => root.render(<PluginRuntimePanel pluginId="dev.test.backend" onError={onError} />)); };
const button = (label: string) => [...container.querySelectorAll('button')].find(item => item.textContent === label)!;

it('starts an inactive backend and refreshes the real process status', async () => {
  let running = false;
  api.request.mockImplementation(async (command: string) => {
    if (command === 'restart_plugin_runtime') { running = true; return null; }
    if (command === 'list_plugin_runtimes') return running ? [{ pluginId: 'dev.test.backend', status: 'running', pid: 1234 }] : [];
  });
  await mount();
  expect(button('停止后台').disabled).toBe(true);
  await act(async () => button('启动后台').click());
  expect(api.request).toHaveBeenCalledWith('restart_plugin_runtime', { pluginId: 'dev.test.backend' });
  expect(container.textContent).toContain('运行中 · PID 1234');
  expect(button('重启后台')).toBeDefined();
  expect(button('停止后台').disabled).toBe(false);
});

it('tracks only the selected plugin runtime and stops it without changing plugin enablement', async () => {
  await mount();
  await act(async () => { api.listeners.get('plugin-runtime-changed')?.({ pluginId: 'other', status: 'running', pid: 999 }); });
  expect(container.textContent).not.toContain('999');
  await act(async () => { api.listeners.get('plugin-runtime-changed')?.({ pluginId: 'dev.test.backend', status: 'running', pid: 2345 }); });
  expect(container.textContent).toContain('PID 2345');
  await act(async () => button('停止后台').click());
  expect(api.request).toHaveBeenCalledWith('stop_plugin_runtime', { pluginId: 'dev.test.backend' });
  expect(api.request.mock.calls.some(([command]) => command === 'set_plugin_enabled')).toBe(false);
  expect(button('停止后台').disabled).toBe(true);
});

it('shows startup failures and allows a retry after a crashed runtime', async () => {
  api.request.mockImplementation(async (command: string) => {
    if (command === 'restart_plugin_runtime') throw new Error('Node 启动失败');
    return [{ pluginId: 'dev.test.backend', status: 'crashed', lastError: '后台异常退出' }];
  });
  await mount();
  expect(container.textContent).toContain('异常退出');
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('后台异常退出');
  await act(async () => button('启动后台').click());
  expect(onError).toHaveBeenCalledWith('Node 启动失败');
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('Node 启动失败');
  expect(button('启动后台').disabled).toBe(false);
});
