// @vitest-environment happy-dom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WindowControls } from './WindowControls';
import desktopCapability from '../../src-tauri/capabilities/desktop.json';
import pluginCapability from '../../src-tauri/capabilities/plugin-window-controls.json';

const api = vi.hoisted(() => ({
  getCurrentWindow: vi.fn(),
  window: {
    minimize: vi.fn(), maximize: vi.fn(), unmaximize: vi.fn(), close: vi.fn(),
    isMaximized: vi.fn(), onResized: vi.fn(), isAlwaysOnTop: vi.fn(), setAlwaysOnTop: vi.fn(),
  },
}));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: api.getCurrentWindow }));
vi.mock('../services/api', () => ({ desktop: true, errorText: (error: unknown) => error instanceof Error ? error.message : String(error) }));

let root: Root;
let container: HTMLDivElement;
let mounted: boolean;
const onError = vi.fn();
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.values(api.window).forEach(mock => mock.mockReset().mockResolvedValue(undefined));
  api.window.isMaximized.mockResolvedValue(false);
  api.window.onResized.mockResolvedValue(() => {});
  api.window.isAlwaysOnTop.mockResolvedValue(false);
  api.getCurrentWindow.mockReset().mockReturnValue(api.window);
  onError.mockReset();
  container = document.createElement('div'); document.body.append(container);
  root = createRoot(container); mounted = true;
});
afterEach(async () => {
  if (mounted) await act(async () => root.unmount());
  container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((finish, fail) => { resolve = finish; reject = fail; });
  return { promise, resolve, reject };
}
const render = async (allowAlwaysOnTop = true, strict = false) => {
  const controls = <WindowControls allowAlwaysOnTop={allowAlwaysOnTop} onError={onError} />;
  await act(async () => root.render(strict ? <StrictMode>{controls}</StrictMode> : controls));
};
const pin = () => container.querySelector<HTMLButtonElement>('.window-pin')!;
const clickPin = async () => { await act(async () => pin().click()); };

it('keeps the default controls limited to minimize, maximize and close without reading or changing pin state', async () => {
  await act(async () => root.render(<WindowControls />));
  expect(container.querySelector('.window-pin')).toBeNull();
  expect([...container.querySelectorAll('button')].map(button => button.getAttribute('aria-label'))).toEqual(['最小化', '最大化', '关闭']);
  expect(api.window.isAlwaysOnTop).not.toHaveBeenCalled();
  expect(api.window.setAlwaysOnTop).not.toHaveBeenCalled();
});

it('ignores an older maximize read after a resize and preserves the correct restore action', async () => {
  const initial = deferred<boolean>();
  let resized!: () => void;
  api.window.isMaximized.mockReturnValueOnce(initial.promise);
  api.window.onResized.mockImplementationOnce(async (callback: () => void) => { resized = callback; return () => {}; });
  await render(false);
  api.window.isMaximized.mockResolvedValue(true);
  await act(async () => resized());
  expect(container.querySelector('[aria-label="还原"]')).not.toBeNull();
  await act(async () => initial.resolve(false));
  const restore = container.querySelector<HTMLButtonElement>('[aria-label="还原"]')!;
  expect(restore).not.toBeNull();
  await act(async () => restore.click());
  expect(api.window.unmaximize).toHaveBeenCalledOnce();
  expect(api.window.maximize).not.toHaveBeenCalled();
});

it('catches maximize read failures, retains the last known state and recovers on a later resize', async () => {
  let resized!: () => void;
  api.window.isMaximized.mockRejectedValueOnce(new Error('初始状态读取失败'));
  api.window.onResized.mockImplementationOnce(async (callback: () => void) => { resized = callback; return () => {}; });
  await render(false);
  expect(onError).toHaveBeenCalledWith('读取窗口状态失败：初始状态读取失败');
  expect(container.querySelector('[aria-label="最大化"]')).not.toBeNull();
  api.window.isMaximized.mockResolvedValue(true);
  await act(async () => resized());
  expect(container.querySelector('[aria-label="还原"]')).not.toBeNull();
  api.window.isMaximized.mockRejectedValueOnce(new Error('窗口暂不可用'));
  await act(async () => resized());
  expect(onError).toHaveBeenCalledWith('读取窗口状态失败：窗口暂不可用');
  expect(container.querySelector('[aria-label="还原"]')).not.toBeNull();
});

it('catches a failed resize subscription and reports it through the host callback', async () => {
  api.window.onResized.mockRejectedValueOnce(new Error('事件通道不可用'));
  await render(false);
  expect(onError).toHaveBeenCalledWith('监听窗口状态失败：事件通道不可用');
  expect(container.querySelector('[aria-label="最大化"]')).not.toBeNull();
});

it('ignores maximize read and subscription failures arriving after unmount', async () => {
  const initial = deferred<boolean>();
  const subscription = deferred<() => void>();
  api.window.isMaximized.mockReturnValueOnce(initial.promise);
  api.window.onResized.mockReturnValueOnce(subscription.promise);
  await render(false);
  await act(async () => { root.unmount(); mounted = false; });
  await act(async () => { initial.reject(new Error('读取时窗口已关闭')); subscription.reject(new Error('监听时窗口已关闭')); });
  expect(onError).not.toHaveBeenCalled();
});

it('immediately releases a resize listener registered after the controls unmount', async () => {
  const subscription = deferred<() => void>();
  const stop = vi.fn();
  api.window.onResized.mockReturnValueOnce(subscription.promise);
  await render(false);
  await act(async () => { root.unmount(); mounted = false; });
  await act(async () => subscription.resolve(stop));
  expect(stop).toHaveBeenCalledOnce();
});

it('keeps resize observation failures in diagnostics when no host error callback is supplied', async () => {
  const error = new Error('事件通道不可用');
  const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {});
  api.window.onResized.mockRejectedValueOnce(error);
  await act(async () => root.render(<WindowControls />));
  expect(diagnostic).toHaveBeenCalledWith('监听窗口状态失败', error);
});

it('waits for the real initial window state before allowing a toggle', async () => {
  const initial = deferred<boolean>();
  api.window.isAlwaysOnTop.mockReturnValueOnce(initial.promise);
  await render();
  expect(pin().disabled).toBe(true);
  expect(pin().hasAttribute('aria-pressed')).toBe(false);
  expect(pin().title).toBe('正在读取置顶状态');
  await clickPin();
  expect(api.window.setAlwaysOnTop).not.toHaveBeenCalled();
  await act(async () => initial.resolve(true));
  expect(pin().disabled).toBe(false);
  expect(pin().getAttribute('aria-pressed')).toBe('true');
  expect(pin().getAttribute('aria-label')).toBe('取消置顶');
  expect(pin().title).toBe('取消置顶');
  expect(pin().querySelector('.lucide-pin-off')).not.toBeNull();
});

it('updates the pressed state, action title and icon only after successful native toggles in both directions', async () => {
  await render();
  expect(pin().getAttribute('aria-pressed')).toBe('false');
  expect(pin().title).toBe('置顶');
  expect(pin().querySelector('.lucide-pin')).not.toBeNull();
  await clickPin();
  expect(api.window.setAlwaysOnTop).toHaveBeenNthCalledWith(1, true);
  expect(pin().getAttribute('aria-pressed')).toBe('true');
  expect(pin().title).toBe('取消置顶');
  expect(pin().querySelector('.lucide-pin-off')).not.toBeNull();
  await clickPin();
  expect(api.window.setAlwaysOnTop).toHaveBeenNthCalledWith(2, false);
  expect(pin().getAttribute('aria-pressed')).toBe('false');
  expect(pin().title).toBe('置顶');
  expect(onError).not.toHaveBeenCalled();
});

it('serializes rapid clicks and keeps the old pressed state until the pending native write completes', async () => {
  const write = deferred<void>();
  api.window.setAlwaysOnTop.mockReturnValueOnce(write.promise);
  await render();
  await act(async () => { pin().click(); pin().click(); pin().click(); });
  expect(api.window.setAlwaysOnTop).toHaveBeenCalledTimes(1);
  expect(api.window.setAlwaysOnTop).toHaveBeenCalledWith(true);
  expect(pin().disabled).toBe(true);
  expect(pin().getAttribute('aria-pressed')).toBe('false');
  await clickPin();
  expect(api.window.setAlwaysOnTop).toHaveBeenCalledTimes(1);
  await act(async () => write.resolve());
  expect(pin().disabled).toBe(false);
  expect(pin().getAttribute('aria-pressed')).toBe('true');
  await clickPin();
  expect(api.window.setAlwaysOnTop).toHaveBeenNthCalledWith(2, false);
});

it('follows SDK pin snapshots and toggles the current native state', async () => {
  await act(async () => root.render(<WindowControls allowAlwaysOnTop nativeState={{ alwaysOnTop: false }} onError={onError} />));
  await act(async () => root.render(<WindowControls allowAlwaysOnTop nativeState={{ alwaysOnTop: true }} onError={onError} />));
  expect(pin().getAttribute('aria-pressed')).toBe('true');
  expect(pin().getAttribute('aria-label')).toBe('取消置顶');
  await clickPin();
  expect(api.window.setAlwaysOnTop).toHaveBeenCalledExactlyOnceWith(false);
  expect(pin().getAttribute('aria-pressed')).toBe('false');
});

it('ignores a late initial read without unlocking a newer native write', async () => {
  const initial = deferred<boolean>();
  const write = deferred<void>();
  api.window.isAlwaysOnTop.mockReturnValueOnce(initial.promise);
  api.window.setAlwaysOnTop.mockReturnValueOnce(write.promise);
  await render();
  await act(async () => root.render(<WindowControls allowAlwaysOnTop nativeState={{ alwaysOnTop: true }} onError={onError} />));
  expect(pin().disabled).toBe(false);
  await clickPin();
  expect(api.window.setAlwaysOnTop).toHaveBeenCalledExactlyOnceWith(false);
  await act(async () => initial.resolve(false));
  expect(pin().getAttribute('aria-pressed')).toBe('true');
  expect(pin().disabled).toBe(true);
  await clickPin();
  expect(api.window.setAlwaysOnTop).toHaveBeenCalledTimes(1);
  await act(async () => write.resolve());
  expect(pin().getAttribute('aria-pressed')).toBe('false');
  expect(pin().disabled).toBe(false);
});

it('preserves a newer native snapshot when an older pin write completes', async () => {
  const write = deferred<void>();
  const onStateChanged = vi.fn();
  api.window.setAlwaysOnTop.mockReturnValueOnce(write.promise);
  await act(async () => root.render(<WindowControls allowAlwaysOnTop nativeState={{ alwaysOnTop: false }} onStateChanged={onStateChanged} />));
  await clickPin();
  await act(async () => root.render(<WindowControls allowAlwaysOnTop nativeState={{ alwaysOnTop: false }} onStateChanged={onStateChanged} />));
  expect(pin().disabled).toBe(true);
  await act(async () => write.resolve());
  expect(pin().getAttribute('aria-pressed')).toBe('false');
  expect(pin().disabled).toBe(false);
  expect(onStateChanged).toHaveBeenCalledOnce();
  await clickPin();
  expect(api.window.setAlwaysOnTop).toHaveBeenNthCalledWith(2, true);
});

it('accepts another native snapshot with the same value after an optimistic local toggle', async () => {
  await act(async () => root.render(<WindowControls allowAlwaysOnTop nativeState={{ alwaysOnTop: false }} />));
  await clickPin();
  expect(pin().getAttribute('aria-pressed')).toBe('true');
  await act(async () => root.render(<WindowControls allowAlwaysOnTop nativeState={{ alwaysOnTop: false }} />));
  expect(pin().getAttribute('aria-pressed')).toBe('false');
  await clickPin();
  expect(api.window.setAlwaysOnTop).toHaveBeenNthCalledWith(2, true);
});

it.each([false, true])('retains the actual state and reports a rejected native toggle when initially pinned=%s', async initial => {
  api.window.isAlwaysOnTop.mockResolvedValue(initial);
  api.window.setAlwaysOnTop.mockRejectedValueOnce(new Error('窗口已被系统锁定'));
  await render();
  await clickPin();
  expect(api.window.setAlwaysOnTop).toHaveBeenCalledWith(!initial);
  expect(pin().getAttribute('aria-pressed')).toBe(String(initial));
  expect(pin().title).toBe(initial ? '取消置顶' : '置顶');
  expect(pin().disabled).toBe(false);
  expect(onError).toHaveBeenCalledWith('切换窗口置顶失败：窗口已被系统锁定');
  await clickPin();
  expect(api.window.setAlwaysOnTop).toHaveBeenNthCalledWith(2, !initial);
  expect(pin().getAttribute('aria-pressed')).toBe(String(!initial));
});

it('reports an initial read failure and retries reading before it can change the window', async () => {
  api.window.isAlwaysOnTop.mockRejectedValueOnce(new Error('系统暂时无法读取状态'));
  await render();
  expect(onError).toHaveBeenCalledWith('读取窗口置顶状态失败：系统暂时无法读取状态');
  expect(pin().hasAttribute('aria-pressed')).toBe(false);
  expect(pin().title).toBe('重试读取置顶状态');
  expect(pin().disabled).toBe(false);
  await clickPin();
  expect(api.window.isAlwaysOnTop).toHaveBeenCalledTimes(2);
  expect(api.window.setAlwaysOnTop).not.toHaveBeenCalled();
  expect(pin().getAttribute('aria-pressed')).toBe('false');
  expect(pin().title).toBe('置顶');
  await clickPin();
  expect(api.window.setAlwaysOnTop).toHaveBeenCalledWith(true);
});

it('does not report late toggle failures after the controls have unmounted', async () => {
  const write = deferred<void>();
  api.window.setAlwaysOnTop.mockReturnValueOnce(write.promise);
  await render();
  await clickPin();
  await act(async () => { root.unmount(); mounted = false; });
  await act(async () => write.reject(new Error('窗口已经关闭')));
  expect(onError).not.toHaveBeenCalled();
});

it('ignores stale initial state from StrictMode effect replay', async () => {
  const stale = deferred<boolean>();
  const current = deferred<boolean>();
  api.window.isAlwaysOnTop.mockReturnValueOnce(stale.promise).mockReturnValueOnce(current.promise);
  await render(true, true);
  expect(api.window.isAlwaysOnTop).toHaveBeenCalledTimes(2);
  await act(async () => current.resolve(false));
  expect(pin().getAttribute('aria-pressed')).toBe('false');
  await act(async () => stale.resolve(true));
  expect(pin().getAttribute('aria-pressed')).toBe('false');
  expect(pin().disabled).toBe(false);
  await clickPin();
  expect(api.window.setAlwaysOnTop).toHaveBeenCalledWith(true);
});

it('writes only to the native window whose controls were mounted', async () => {
  const otherWindow = { ...api.window, isAlwaysOnTop: vi.fn().mockResolvedValue(true), setAlwaysOnTop: vi.fn().mockResolvedValue(undefined) };
  await render();
  api.getCurrentWindow.mockReturnValue(otherWindow);
  await clickPin();
  expect(api.window.setAlwaysOnTop).toHaveBeenCalledWith(true);
  expect(otherWindow.isAlwaysOnTop).not.toHaveBeenCalled();
  expect(otherWindow.setAlwaysOnTop).not.toHaveBeenCalled();
});

it('grants always-on-top changes only to independent plugin windows', () => {
  expect(pluginCapability.windows).toEqual(['plugin-*']);
  expect(pluginCapability.permissions).toContain('core:window:allow-is-always-on-top');
  expect(pluginCapability.permissions).toContain('core:window:allow-set-always-on-top');
  expect(desktopCapability.permissions).not.toContain('core:window:allow-set-always-on-top');
});
