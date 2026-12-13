// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTheme } from './hooks';

const api = vi.hoisted(() => ({ setTheme: vi.fn() }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ setTheme: api.setTheme }) }));
vi.mock('./services/api', () => ({ desktop: true, subscribe: vi.fn() }));

function ThemeView({ theme }: { theme: 'light' | 'dark' | 'system' }) {
  useTheme(theme, 'classic', '#695CDB');
  return null;
}

describe('native window theme', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    api.setTheme.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    delete document.documentElement.dataset.theme;
    delete document.documentElement.dataset.skin;
    document.documentElement.style.removeProperty('--qtools-accent');
    document.documentElement.style.removeProperty('--accent-contrast');
    vi.unstubAllGlobals();
  });

  it.each([
    ['light', 'light'],
    ['dark', 'dark'],
    ['system', null],
  ] as const)('synchronizes the %s preference with the native window', async (theme, nativeTheme) => {
    await act(async () => { root.render(<ThemeView theme={theme} />); });
    expect(api.setTheme).toHaveBeenCalledWith(nativeTheme);
    expect(document.documentElement.dataset.theme).toBe(theme === 'system' ? 'light' : theme);
  });

  it('follows system color changes in both the web content and native frame', async () => {
    const listeners = new Map<string, () => void>();
    const media = { matches: false, addEventListener: vi.fn((event: string, listener: () => void) => listeners.set(event, listener)), removeEventListener: vi.fn() };
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue(media));
    await act(async () => { root.render(<ThemeView theme="system" />); });
    media.matches = true;
    await act(async () => { listeners.get('change')?.(); });
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(api.setTheme).toHaveBeenLastCalledWith(null);
  });
});
