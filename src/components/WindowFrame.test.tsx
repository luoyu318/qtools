// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WindowFrame } from './WindowFrame';

const api = vi.hoisted(() => ({ isMaximized: vi.fn(), onResized: vi.fn() }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => api }));

describe('native window frame', () => {
  let root: Root;
  let container: HTMLElement;
  let resized: () => void;
  let mounted: boolean;
  const unlisten = vi.fn();
  const frame = () => container.querySelector('.desktop-window-frame')!;
  const render = async () => { await act(async () => { root.render(<WindowFrame><main>窗口内容</main></WindowFrame>); }); };

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.resetAllMocks();
    api.isMaximized.mockResolvedValue(false);
    api.onResized.mockImplementation(async (callback: () => void) => { resized = callback; return unlisten; });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    mounted = true;
  });
  afterEach(async () => {
    if (mounted) await act(async () => { root.unmount(); });
    container.remove();
    vi.unstubAllGlobals();
  });

  it('updates the frame corners when maximizing and restoring', async () => {
    await render();
    expect(frame().classList.contains('is-maximized')).toBe(false);
    expect(frame().textContent).toBe('窗口内容');
    api.isMaximized.mockResolvedValue(true);
    await act(async () => { resized(); });
    expect(frame().classList.contains('is-maximized')).toBe(true);
    api.isMaximized.mockResolvedValue(false);
    await act(async () => { resized(); });
    expect(frame().classList.contains('is-maximized')).toBe(false);
  });

  it('uses native corner clipping only for windows configured with a native shadow', async () => {
    await act(async () => { root.render(<WindowFrame nativeShadow><main>窗口内容</main></WindowFrame>); });
    expect(frame().classList.contains('is-native-shadow')).toBe(true);
    await act(async () => { root.render(<WindowFrame custom><main>自绘窗口</main></WindowFrame>); });
    expect(frame().classList.contains('is-native-shadow')).toBe(false);
    expect(frame().classList.contains('is-custom')).toBe(true);
  });

  it('uses an inset CSS shadow when native shadows are unavailable', async () => {
    await act(async () => { root.render(<WindowFrame customShadow><main>窗口内容</main></WindowFrame>); });
    expect(frame().classList.contains('is-custom-shadow-frame')).toBe(true);
    expect(frame().classList.contains('is-native-shadow')).toBe(false);
    api.isMaximized.mockResolvedValue(true);
    await act(async () => { resized(); });
    expect(frame().classList.contains('is-maximized')).toBe(true);
    expect(frame().classList.contains('is-custom-shadow-frame')).toBe(true);
  });

  it('reads an initially maximized window and releases its resize subscription', async () => {
    api.isMaximized.mockResolvedValue(true);
    await render();
    expect(frame().classList.contains('is-maximized')).toBe(true);
    await act(async () => { root.unmount(); });
    mounted = false;
    expect(unlisten).toHaveBeenCalledOnce();
  });

  it('ignores an older maximize read arriving after a later resize', async () => {
    let finishInitial!: (value: boolean) => void;
    api.isMaximized.mockImplementationOnce(() => new Promise<boolean>(resolve => { finishInitial = resolve; }));
    await render();
    api.isMaximized.mockResolvedValue(true);
    await act(async () => { resized(); });
    expect(frame().classList.contains('is-maximized')).toBe(true);
    await act(async () => { finishInitial(false); });
    expect(frame().classList.contains('is-maximized')).toBe(true);
  });

  it('releases a listener that finishes registering after unmount', async () => {
    let registered!: (value: () => void) => void;
    api.onResized.mockImplementationOnce(() => new Promise<() => void>(resolve => { registered = resolve; }));
    await render();
    await act(async () => { root.unmount(); });
    mounted = false;
    await act(async () => { registered(unlisten); });
    expect(unlisten).toHaveBeenCalledOnce();
  });
});
