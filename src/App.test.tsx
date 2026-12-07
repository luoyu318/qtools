// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import type { Bootstrap } from './types';

const api = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('./services/api', () => ({
  desktop: false,
  request: api.request,
  errorText: (error: unknown) => String(error),
}));
vi.mock('./hooks', () => ({ useEvent: () => {}, useTheme: () => {} }));
vi.mock('./features/Launcher', () => ({
  Launcher: ({ onPreviewSettings }: { onPreviewSettings: () => void }) => <section>
    <h1>搜索</h1><input aria-label="搜索应用" />
    <button onClick={onPreviewSettings}>设置</button>
  </section>,
}));
vi.mock('./features/Settings', () => ({
  SettingsView: () => <section><h1>通用</h1><textarea aria-label="编辑设置" /></section>,
}));
vi.mock('./features/PluginView', () => ({ PluginView: () => <section /> }));

const bootstrap: Bootstrap = {
  preferences: {
    hotkey: 'Alt+Space', theme: 'light', skin: 'classic', accentColor: '#695CDB',
    hideOnBlur: true, autostart: false, pinyin: true, fileSearchEnabled: false, screen: 'mouse',
  },
  status: { scanning: false, count: 0, updatedAt: null, error: null, shortcutError: null },
  version: 'test',
};

describe('host context menus', () => {
  let root: Root;
  let container: HTMLElement;
  let mounted: boolean;
  const contextMenu = (target: EventTarget) => {
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    target.dispatchEvent(event);
    return event;
  };

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    api.request.mockReset().mockResolvedValue(bootstrap);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    mounted = true;
    await act(async () => { root.render(<App />); });
  });

  afterEach(async () => {
    if (mounted) await act(async () => { root.unmount(); });
    container.remove();
    document.body.classList.remove('browser-preview');
    vi.unstubAllGlobals();
  });

  it('suppresses browser menus on both host pages and text controls while delivering custom handlers', async () => {
    expect(contextMenu(container.querySelector('h1')!).defaultPrevented).toBe(true);
    const input = container.querySelector('input')!;
    const customMenu = vi.fn();
    input.addEventListener('contextmenu', customMenu);
    expect(contextMenu(input).defaultPrevented).toBe(true);
    expect(customMenu).toHaveBeenCalledOnce();

    await act(async () => { container.querySelector('button')!.click(); });
    expect(container.querySelector('h1')?.textContent).toBe('通用');
    expect(contextMenu(container.querySelector('h1')!).defaultPrevented).toBe(true);
    expect(contextMenu(container.querySelector('textarea')!).defaultPrevented).toBe(true);
  });

  it('releases the document handler when the app unmounts', async () => {
    await act(async () => { root.unmount(); });
    mounted = false;
    expect(contextMenu(document.body).defaultPrevented).toBe(false);
  });
});
