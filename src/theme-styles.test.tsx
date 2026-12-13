// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { useTheme } from './hooks';
import type { Theme, ThemeSkin } from './types';

vi.mock('./services/api', () => ({ desktop: false, subscribe: vi.fn() }));
const styles = readFileSync('src/styles.css', 'utf8');

function ThemeProbe({ theme, skin, accent }: { theme: Theme; skin: ThemeSkin; accent: string }) {
  useTheme(theme, skin, accent);
  return null;
}

describe('theme and settings styles', () => {
  let root: Root;
  let host: HTMLDivElement;
  let sheet: HTMLStyleElement;
  let fixture: HTMLDivElement;
  let media: MediaQueryList;
  let originalTheme: string | undefined;
  let originalSkin: string | undefined;
  let originalStyle: string;
  const renderTheme = async (theme: Theme, skin: ThemeSkin = 'classic', accent = '#16866F') => {
    await act(async () => { root.render(<ThemeProbe theme={theme} skin={skin} accent={accent} />); });
  };
  const variable = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name);
  const ruleProperty = (selector: string, property: string) => {
    const rules = [...(sheet.sheet?.cssRules ?? [])]
      .filter((rule): rule is CSSStyleRule => 'selectorText' in rule
        && (rule as CSSStyleRule).selectorText.split(',').map(value => value.trim()).includes(selector));
    return rules.at(-1)?.style.getPropertyValue(property);
  };

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    originalTheme = document.documentElement.dataset.theme;
    originalSkin = document.documentElement.dataset.skin;
    originalStyle = document.documentElement.style.cssText;
    media = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as MediaQueryList;
    vi.spyOn(window, 'matchMedia').mockReturnValue(media);
    sheet = document.createElement('style'); sheet.textContent = styles; document.head.append(sheet);
    host = document.createElement('div'); fixture = document.createElement('div');
    document.body.append(host, fixture); root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove(); fixture.remove(); sheet.remove();
    if (originalTheme === undefined) delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = originalTheme;
    if (originalSkin === undefined) delete document.documentElement.dataset.skin;
    else document.documentElement.dataset.skin = originalSkin;
    document.documentElement.style.cssText = originalStyle;
    vi.restoreAllMocks(); vi.unstubAllGlobals();
  });

  it('recomputes the shared selection background when the accent, skin or display mode changes', async () => {
    await renderTheme('light');
    expect(variable('--accent-soft')).toBe('color-mix(in srgb,#16866F 10%,#fff)');
    await renderTheme('light', 'ocean', '#D34F72');
    expect(variable('--accent')).toBe('#D34F72');
    expect(variable('--accent-soft')).toBe('color-mix(in srgb,#D34F72 10%,#f8fbff)');
    await renderTheme('dark', 'forest', '#D34F72');
    expect(variable('--accent-soft')).toBe('color-mix(in srgb,#D34F72 22%,#252f2b)');
    // Happy DOM cannot paint color-mix; verify the actual controls consume the
    // shared value whose live dependencies are checked above.
    for (const selector of ['.app-card.selected', '.settings-sidebar nav button.active', '.theme-skin-card.selected',
      '.accent-swatch.selected', '.accent-custom.selected', '.settings-shell .setting-control select',
      '.settings-shell select option:checked', '.window-controls .window-pin[aria-pressed=true]']) {
      expect(ruleProperty(selector, 'background'), selector).toBe('var(--accent-soft)');
    }
    expect(ruleProperty('.theme-skin-card.selected', 'border-color')).toBe('var(--accent)');
    expect(ruleProperty('.accent-swatch.selected', 'border-color')).toBe('var(--accent)');
    expect(ruleProperty('.settings-shell .setting-control select', 'border-color')).toBe('var(--accent)');
  });

  it('updates the shared selection background when the system switches between light and dark', async () => {
    await renderTheme('system', 'sunset');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(variable('--accent-soft')).toBe('color-mix(in srgb,#16866F 10%,#fffaf8)');
    const update = vi.mocked(media.addEventListener).mock.calls[0][1] as EventListener;
    Object.defineProperty(media, 'matches', { value: true });
    await act(async () => { update(new Event('change')); });
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(variable('--accent-soft')).toBe('color-mix(in srgb,#16866F 22%,#382c27)');
    await renderTheme('light', 'sunset');
    expect(media.removeEventListener).toHaveBeenCalledWith('change', update);
  });

  it.each(['classic', 'ocean', 'forest', 'sunset'] as const)('keeps %s light-theme descriptions dark gray below black titles', async skin => {
    await renderTheme('light', skin);
    fixture.innerHTML = '<div class="settings-shell"><header class="settings-heading"><h1>外观</h1><p>页面介绍</p></header>'
      + '<div class="setting-name">界面模式</div><div class="setting-description">设置说明</div>'
      + '<div class="appearance-section-heading"><h2>主题皮肤</h2><p>分组说明</p></div>'
      + '<span class="theme-skin-copy"><span>皮肤说明</span></span></div>';
    for (const element of fixture.querySelectorAll('h1,h2,.setting-name')) expect(getComputedStyle(element).color).toBe('#000');
    for (const element of fixture.querySelectorAll('p,.setting-description,.theme-skin-copy>span')) {
      expect(getComputedStyle(element).color).toBe('#4b4b4b');
    }
  });

  it.each([
    ['classic', '#ecedf5', '#9ba5bb'], ['ocean', '#e8f0f8', '#a5b6c9'],
    ['forest', '#e8f1eb', '#a8b9ae'], ['sunset', '#f5ebe5', '#c5aaa0'],
  ] as const)('preserves %s dark-theme title and description contrast', async (skin, title, description) => {
    await renderTheme('dark', skin);
    fixture.innerHTML = '<div class="settings-shell"><header class="settings-heading"><h1>外观</h1><p>页面介绍</p></header>'
      + '<div class="setting-description">设置说明</div><div class="appearance-section-heading"><p>分组说明</p></div></div>';
    expect(getComputedStyle(fixture.querySelector('h1')!).color).toBe(title);
    for (const element of fixture.querySelectorAll('p,.setting-description')) expect(getComputedStyle(element).color).toBe(description);
  });

  it('enlarges only the file type label and retains the existing name and path sizes', async () => {
    await renderTheme('light');
    fixture.innerHTML = '<span class="file-result-name">文件名</span><span class="file-result-path">地址</span><span class="file-result-type">文档</span>';
    expect(getComputedStyle(fixture.querySelector('.file-result-name')!).fontSize).toBe('12px');
    expect(getComputedStyle(fixture.querySelector('.file-result-path')!).fontSize).toBe('9px');
    expect(getComputedStyle(fixture.querySelector('.file-result-type')!).fontSize).toBe('11px');
  });

  it.each(['light', 'dark'] as const)('keeps native launcher corners visible against a %s backdrop', async theme => {
    await renderTheme(theme);
    const nativeLauncherRule = styles.match(/\.launcher\.is-native-shadow-frame\{([^}]*)\}/)?.[1] ?? '';
    expect(nativeLauncherRule).toContain('border:0');
    expect(nativeLauncherRule).toContain('border-radius:0');
    expect(document.documentElement.dataset.theme).toBe(theme);
  });

  it('keeps settings scrollports below the window controls without moving their initial content', async () => {
    await renderTheme('light');
    fixture.innerHTML = '<div class="settings-shell"><div class="settings-drag-region"></div>'
      + '<div class="settings-window-controls"><div class="window-controls"><button>关闭</button></div></div>'
      + '<main class="settings-main"></main><main class="settings-main plugin-settings-main"></main></div>';
    const controls = getComputedStyle(fixture.querySelector('.settings-window-controls')!);
    const control = getComputedStyle(fixture.querySelector('.window-controls button')!);
    const controlsBottom = parseFloat(controls.top) + parseFloat(control.height);
    const dragHeight = parseFloat(getComputedStyle(fixture.querySelector('.settings-drag-region')!).height);
    for (const main of fixture.querySelectorAll('.settings-main')) {
      const style = getComputedStyle(main);
      const scrollportTop = parseFloat(style.marginTop);
      expect(scrollportTop).toBeGreaterThan(controlsBottom);
      expect(scrollportTop).toBeGreaterThanOrEqual(dragHeight);
      expect(scrollportTop + parseFloat(style.paddingTop)).toBe(52);
    }
    expect(getComputedStyle(fixture.querySelector('.settings-main:not(.plugin-settings-main)')!).overflow).toBe('auto');
    expect(getComputedStyle(fixture.querySelector('.plugin-settings-main')!).overflow).toBe('hidden');
  });

  it('enlarges the settings brand label by two pixels while keeping the app name unchanged', async () => {
    await renderTheme('light');
    fixture.innerHTML = '<div class="settings-brand"><strong>Qtools</strong><span class="badge">设置</span></div>';
    expect(getComputedStyle(fixture.querySelector('.badge')!).fontSize).toBe('11px');
    expect(getComputedStyle(fixture.querySelector('strong')!).fontSize).toBe('17px');
  });

  it.each(['light', 'dark'] as const)('scopes the %s pinned state to the pin button and keeps maximized frames flush', async theme => {
    await renderTheme(theme);
    fixture.innerHTML = '<div class="desktop-window-frame is-maximized"><div class="window-controls">'
      + '<button class="window-pin" aria-pressed="true">置顶</button><button>最小化</button></div></div>';
    const pin = fixture.querySelector('.window-pin')!;
    expect(getComputedStyle(pin).color).toBe('#16866F');
    expect(getComputedStyle(pin).width).toBe('30px');
    expect(getComputedStyle(pin).height).toBe('28px');
    expect(getComputedStyle(fixture.querySelector('button:not(.window-pin)')!).color).not.toBe('#16866F');
    const frame = getComputedStyle(fixture.querySelector('.desktop-window-frame')!);
    expect(frame.margin).toBe('0px'); expect(frame.borderRadius).toBe('0px'); expect(frame.boxShadow).toBe('none');
    expect(ruleProperty('.desktop-window-frame .settings-shell', 'height')).toBe('100%');
    expect(ruleProperty('.desktop-window-frame .plugin-view.is-detached', 'height')).toBe('100%');
  });
});
