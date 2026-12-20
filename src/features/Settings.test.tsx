// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsView } from './Settings';
import type { Bootstrap, Entry, InspectedPlugin, PluginDescriptor, ShortcutDropItem, ShortcutDropResult } from '../types';

const api = vi.hoisted(() => ({
  label: '',
  desktop: true,
  request: vi.fn(),
  subscribe: vi.fn(),
  listen: vi.fn(),
  handlers: [] as ((event: { payload: unknown }) => void)[],
  stops: [] as ReturnType<typeof vi.fn>[],
  close: vi.fn(),
  startDragging: vi.fn(),
  isMaximized: vi.fn(),
  toggleMaximize: vi.fn(),
  onResized: vi.fn(),
}));
vi.mock('../services/api', () => ({
  get desktop() { return api.desktop; },
  request: api.request,
  subscribe: api.subscribe,
  iconUrl: (path: string) => path,
  errorText: (error: unknown) => error instanceof Error ? error.message : String(error),
}));
vi.mock('@tauri-apps/api/webview', () => ({ getCurrentWebview: () => ({ onDragDropEvent: api.listen }) }));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ label: api.label, close: api.close, startDragging: api.startDragging, isMaximized: api.isMaximized, toggleMaximize: api.toggleMaximize, onResized: api.onResized }),
}));

const bootstrap: Bootstrap = {
  preferences: {
    hotkey: 'Alt+Space', theme: 'system', skin: 'classic', accentColor: '#695CDB',
    hideOnBlur: true, autostart: false, pinyin: true, fileSearchEnabled: false, screen: 'mouse',
  },
  status: { scanning: false, count: 0, updatedAt: null, error: null, shortcutError: null },
  version: 'test',
};
const settingsStyles = readFileSync('src/styles.css', 'utf8');
const candidate = (key: string, status: ShortcutDropItem['status'] = 'ready'): ShortcutDropItem => ({
  key, sourcePath: `C:\\Tools\\${key}.exe`, status,
  input: { title: key, kind: 'file', target: `C:\\Tools\\${key}.exe`, aliases: [] },
  reason: status === 'confirm' ? '需要确认目标' : null, existingId: null,
});
const entryFor = (item: ShortcutDropItem): Entry => ({
  id: `custom:${item.key}`, title: item.input.title, subtitle: item.input.target, source: 'custom',
  kind: item.input.kind,
  target: item.input.kind === 'url' ? { type: 'url', url: item.input.target } : { type: 'shell', path: item.input.target },
  icon: null, aliases: [...item.input.aliases], hidden: false,
});

describe('Settings shortcut drag integration', () => {
  let root: Root;
  let container: HTMLElement;
  let entries: Entry[];
  let inspected: ShortcutDropItem[];
  let saved: ShortcutDropResult[];
  let stylesheet: HTMLStyleElement | undefined;
  const updateStatusHandlers: ((payload: unknown) => void)[] = [];
  const notify = vi.fn();
  const onBack = vi.fn();
  const button = (text: string, scope: ParentNode = container) =>
    [...scope.querySelectorAll<HTMLButtonElement>('button')].find(element => element.textContent?.trim() === text)!;
  const click = async (element: HTMLElement) => { await act(async () => { element.click(); }); };
  const render = async () => {
    await act(async () => { root.render(<SettingsView bootstrap={bootstrap} notify={notify} onBack={onBack} />); });
    vi.spyOn(container.querySelector('.settings-main')!, 'getBoundingClientRect').mockReturnValue({
      left: 100, top: 50, right: 600, bottom: 450, width: 500, height: 400, x: 100, y: 50, toJSON() {},
    });
  };
  const drop = async (handler = api.handlers.at(-1)!) => {
    await act(async () => { handler({ payload: { type: 'drop', paths: ['C:\\Tools\\one.exe'], position: { x: 400, y: 250 } } }); });
  };
  const escape = async () => {
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => { (document.activeElement ?? document.body).dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
  };
  const inspectedCalls = () => api.request.mock.calls.filter(([command]) => command === 'inspect_shortcut_drop');

  it('removes the deprecated tool management page while keeping plugin management', async () => {
    await render();
    const navigation = container.querySelector('[aria-label="设置导航"]')!;
    const labels = [...navigation.querySelectorAll('button')].map(item => item.textContent?.trim());
    expect(labels).not.toContain('工具管理');
    expect(labels).toContain('插件管理');
  });

  it('opens general settings without querying a separate developer instance', async () => {
    await render();

    expect(api.request).not.toHaveBeenCalledWith('dev_status');
    expect(container.querySelector('.settings-sidebar button.active')?.textContent?.trim()).toBe('通用');
    expect(container.querySelector('.developer-workspace')).toBeNull();
    expect(api.subscribe.mock.calls.some(([event]) => event === 'dev-command-launch')).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });

  it('opens the fixed Gitee and GitHub project repositories from the About page', async () => {
    api.request.mockImplementation(async (command: string) => {
      if (command === 'list_entries') return [];
      if (command === 'open_project_repository') return undefined;
      throw new Error(`Unexpected command: ${command}`);
    });
    await render();
    await click(button('数据与关于'));
    expect(container.querySelector('.about-repository-link svg')).not.toBeNull();
    await click(button('在 Gitee 查看'));
    expect(api.request).toHaveBeenCalledWith('open_project_repository');
    await click(button('在 GitHub 查看'));
    expect(api.request).toHaveBeenCalledWith('open_project_repository', { platform: 'github' });
  });

  it('shows real download progress and lets the user cancel while download_update is pending', async () => {
    const available = { state: 'available', currentVersion: '0.7.4', distribution: 'portable', availableVersion: '0.8.0', bytes: 40 * 1024 ** 2 };
    const cancelled = { ...available, state: 'cancelled' };
    let finish!: (status: typeof cancelled) => void;
    const download = new Promise<typeof cancelled>(resolve => { finish = resolve; });
    api.request.mockImplementation(async (command: string) => {
      if (command === 'list_entries') return [];
      if (command === 'get_update_status' || command === 'check_for_updates') return available;
      if (command === 'download_update') return download;
      if (command === 'cancel_update') return cancelled;
      throw new Error(`Unexpected command: ${command}`);
    });
    await render();
    await click(button('数据与关于'));
    const panel = container.querySelector('.update-panel')!;
    expect(panel.textContent).toContain('0.7.4 · 便携版');
    await click(button('下载更新'));
    const progress = async (downloadedBytes: number) => {
      await act(async () => { updateStatusHandlers.forEach(handler => handler({ ...available, state: 'downloading', downloadedBytes })); });
    };
    await progress(0);
    expect(panel.querySelector('progress')?.getAttribute('value')).toBe('0');
    expect(panel.textContent).toContain('0%');
    await progress(10 * 1024 ** 2);
    expect(panel.textContent).toContain('10.0 MB / 40.0 MB');
    expect(panel.textContent).toContain('25%');
    expect(panel.textContent).not.toContain('downloading');
    expect(button('取消下载').disabled).toBe(false);
    await click(button('取消下载'));
    expect(api.request).toHaveBeenCalledWith('cancel_update', {});
    expect(panel.querySelector('progress')).toBeNull();
    expect(panel.textContent).toContain('已取消更新');
    expect(button('检查更新').disabled).toBe(false);
    await click(button('检查更新'));
    await act(async () => { finish(cancelled); await download; });
    expect(panel.textContent).toContain('发现新版本 Qtools 0.8.0');
    expect(button('下载更新').disabled).toBe(false);
  });

  it('uses indeterminate progress without a total and shows verification without offering cancellation', async () => {
    const status = { state: 'downloading', distribution: 'nsis', currentVersion: '0.8.0', downloadedBytes: 2048 };
    api.request.mockImplementation(async (command: string) => command === 'get_update_status' ? status : []);
    await render();
    await click(button('数据与关于'));
    const panel = container.querySelector('.update-panel')!;
    expect(panel.textContent).toContain('安装版');
    expect(panel.textContent).toContain('2 KB');
    expect(panel.textContent).not.toContain('%');
    expect(panel.querySelector('progress')?.hasAttribute('value')).toBe(false);
    await act(async () => { updateStatusHandlers.forEach(handler => handler({ ...status, state: 'verifying' })); });
    expect(panel.textContent).toContain('正在验证更新包');
    expect(panel.querySelector('button')).toBeNull();
  });

  it('shows restart progress and keeps update state when install_update resolves without a status', async () => {
    let resolveInstall!: () => void;
    const install = new Promise<void>(resolve => { resolveInstall = resolve; });
    api.request.mockImplementation(async (command: string) => {
      if (command === 'list_entries') return [];
      if (command === 'get_update_status') return { state: 'ready', currentVersion: '0.7.1', availableVersion: '0.7.2', checkedAt: null, error: null };
      if (command === 'install_update') return install;
      throw new Error(`Unexpected command: ${command}`);
    });
    await render();
    await click(button('数据与关于'));
    await click(button('重启并更新'));
    expect(api.request).toHaveBeenCalledWith('install_update', {});
    expect(button('正在启动…')).not.toBeNull();

    const preparing = { state: 'preparing', currentVersion: '0.7.1', availableVersion: '0.7.2', checkedAt: null, error: null };
    const applying = { ...preparing, state: 'applying' };
    await act(async () => { updateStatusHandlers.forEach(handler => handler(preparing)); });
    expect(container.querySelector('[role="status"]')?.textContent).toContain('正在准备更新');
    await act(async () => { updateStatusHandlers.forEach(handler => handler(applying)); });
    expect(container.querySelector('[role="status"]')?.textContent).toContain('正在应用更新');

    await act(async () => { resolveInstall(); await install; });
    expect(container.querySelector('.update-panel')?.textContent).not.toContain('applying');
    expect(container.querySelector('[role="status"]')?.textContent).toContain('更新已启动');
    expect(container.querySelector('.notice.error')).toBeNull();
  });

  it('shows install errors in the update panel and allows checking again', async () => {
    api.request.mockImplementation(async (command: string) => {
      if (command === 'list_entries') return [];
      if (command === 'get_update_status') return { state: 'ready', currentVersion: '0.7.1', availableVersion: '0.7.2', checkedAt: null, error: null };
      if (command === 'install_update') throw new Error('更新程序启动失败');
      if (command === 'check_for_updates') return { state: 'available', currentVersion: '0.7.1', availableVersion: '0.7.2', checkedAt: null, error: null };
      throw new Error(`Unexpected command: ${command}`);
    });
    await render();
    await click(button('数据与关于'));
    await click(button('重启并更新'));

    expect(container.querySelector('.update-panel [role="alert"]')?.textContent).toContain('更新程序启动失败');
    expect(container.querySelector('.update-panel')?.textContent).toContain('更新失败');
    await click(button('检查更新'));
    expect(api.request).toHaveBeenCalledWith('check_for_updates', {});
  });

  it('keeps file name search off by default and saves the setting when enabled', async () => {
    await render();
    await click(button('搜索'));
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="搜索文件名"]')!;
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    api.request.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'save_preferences') return args?.preferences;
      if (command === 'check_everything') return { state: 'ipc-unavailable', message: '请先启动 Everything。' };
      if (command === 'list_entries') return [];
      if (command === 'refresh_index') return undefined;
      throw new Error(`Unexpected command: ${command}`);
    });
    await click(toggle);
    expect(api.request).toHaveBeenCalledWith('save_preferences', {
      preferences: { ...bootstrap.preferences, fileSearchEnabled: true },
    });
    expect(api.request).toHaveBeenCalledWith('check_everything');
    expect(container.querySelector('[aria-label="搜索文件名"]')?.getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector('.notice[role="status"]')?.textContent).toContain('请先启动 Everything。');
    expect(button('下载 Everything')).not.toBeNull();
  });

  it('checks Everything when opening search settings with file search already enabled', async () => {
    const enabledBootstrap = {
      ...bootstrap,
      preferences: { ...bootstrap.preferences, fileSearchEnabled: true },
    };
    api.request.mockImplementation(async (command: string) => {
      if (command === 'list_entries') return [];
      if (command === 'check_everything') return { state: 'ready', message: null };
      throw new Error(`Unexpected command: ${command}`);
    });
    await act(async () => { root.render(<SettingsView bootstrap={enabledBootstrap} notify={notify} onBack={onBack} />); });
    await click(button('搜索'));
    await act(async () => { await Promise.resolve(); });
    expect(api.request).toHaveBeenCalledWith('check_everything');
    expect(container.querySelector('.notice[role="status"]')?.textContent).toContain('Everything 已连接');
  });

  it('uses a two-pane settings layout without a separate title bar', async () => {
    await render();
    const shell = container.querySelector('.settings-shell')!;
    expect(shell.querySelector('.settings-windowbar')).toBeNull();
    expect(shell.querySelector(':scope > .settings-drag-region')).not.toBeNull();
    expect(shell.querySelector(':scope > .settings-drag-region')?.hasAttribute('data-tauri-drag-region')).toBe(false);
    expect(shell.querySelector(':scope > .settings-window-controls .window-controls')).not.toBeNull();
    expect(shell.querySelector(':scope > .settings-layout > .settings-sidebar')).not.toBeNull();
    expect(shell.querySelector(':scope > .settings-layout > .settings-main')).not.toBeNull();
  });

  it.each([true, false])('keeps the search title and description outside its content scrollport in desktop mode: %s', async desktop => {
    api.desktop = desktop;
    stylesheet = document.createElement('style');
    stylesheet.textContent = settingsStyles;
    document.head.append(stylesheet);
    container.classList.toggle('browser-preview', !desktop);
    entries = [entryFor(candidate('search-layout'))];
    await render();
    await click(button('搜索'));

    const main = container.querySelector<HTMLElement>('.search-settings-main')!;
    const heading = main.querySelector(':scope > .settings-heading')!;
    const workspace = main.querySelector<HTMLElement>(':scope > .search-settings-workspace')!;
    expect(heading.querySelector('h1')?.textContent).toBe('搜索');
    expect(heading.querySelector('p')?.textContent).toBe('管理应用、搜索别名和可见性。');
    expect(workspace.querySelector('.settings-heading')).toBeNull();
    expect(workspace.querySelector('.index-summary')).not.toBeNull();
    expect(workspace.querySelector('[aria-label="搜索文件名"]')).not.toBeNull();
    expect(workspace.querySelector('[aria-label="拼音与首字母匹配"]')).not.toBeNull();
    expect(workspace.querySelector('[aria-label="筛选应用或别名"]')).not.toBeNull();
    expect(workspace.querySelector('.entry-row')).not.toBeNull();
    expect(Boolean(workspace.querySelector('.notice'))).toBe(!desktop);

    const mainStyle = getComputedStyle(main);
    expect(mainStyle.display).toBe('flex');
    expect(mainStyle.flexDirection).toBe('column');
    expect(mainStyle.overflow).toBe('hidden');
    expect(mainStyle.minHeight).toBe('0');
    expect(mainStyle.marginTop).toBe(desktop ? '44px' : '0px');
    expect(mainStyle.paddingTop).toBe(desktop ? '8px' : '31px');
    expect(getComputedStyle(heading).flexShrink).toBe('0');
    expect(getComputedStyle(workspace).overflow).toBe('auto');
    expect(getComputedStyle(workspace).minHeight).toBe('0');
    expect(getComputedStyle(workspace).scrollbarGutter).toBe('stable');

    workspace.scrollTop = 300;
    expect(main.scrollTop).toBe(0);
    expect(heading.parentElement).toBe(main);
    await click(button('通用'));
    expect(container.querySelector('.search-settings-main')).toBeNull();
    expect(container.querySelector('.search-settings-workspace')).toBeNull();
    expect(getComputedStyle(container.querySelector('.settings-main')!).overflow).toBe('auto');
  });

  it('preserves search title dragging and keeps alias dialogs outside the scrollport', async () => {
    entries = [entryFor(candidate('aliases'))];
    await render();
    await click(button('搜索'));
    const heading = container.querySelector('.search-settings-main > .settings-heading')!;
    const workspace = container.querySelector('.search-settings-workspace')!;
    await act(async () => {
      heading.querySelector('h1')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, detail: 1 }));
      workspace.querySelector('.index-summary strong')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, detail: 1 }));
      button('返回搜索', heading).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, detail: 1 }));
    });
    expect(api.startDragging).toHaveBeenCalledTimes(1);
    await click(button('别名', workspace));
    expect(container.querySelector('.settings-shell > .dialog-backdrop [role="dialog"] h2')?.textContent).toBe('编辑别名 · aliases');
    expect(workspace.querySelector('[role="dialog"]')).toBeNull();
    await escape();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(api.close).not.toHaveBeenCalled();
    expect(onBack).not.toHaveBeenCalled();
  });

  it('starts dragging from the right pane top strip on a single press', async () => {
    await render();
    const dragRegion = container.querySelector('.settings-drag-region')!;
    await act(async () => { dragRegion.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, detail: 1 })); });
    expect(api.startDragging).toHaveBeenCalledTimes(1);
    expect(api.toggleMaximize).not.toHaveBeenCalled();
  });

  it('toggles maximize once on the second press of a title strip double click', async () => {
    await render();
    const dragRegion = container.querySelector('.settings-drag-region')!;
    await act(async () => {
      dragRegion.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, detail: 1 }));
      dragRegion.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, detail: 2 }));
    });
    expect(api.startDragging).toHaveBeenCalledTimes(1);
    expect(api.toggleMaximize).toHaveBeenCalledTimes(1);
  });

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('devicePixelRatio', 2);
    api.desktop = true;
    api.label = '';
    stylesheet = undefined;
    api.request.mockReset(); api.subscribe.mockReset(); api.listen.mockReset();
    api.close.mockReset().mockResolvedValue(undefined);
    api.startDragging.mockReset().mockResolvedValue(undefined);
    api.isMaximized.mockReset().mockResolvedValue(false);
    api.toggleMaximize.mockReset().mockResolvedValue(undefined);
    api.onResized.mockReset().mockResolvedValue(vi.fn());
    api.subscribe.mockResolvedValue(vi.fn());
    updateStatusHandlers.length = 0;
    api.subscribe.mockImplementation(async (event: string, callback: (payload: unknown) => void) => {
      if (event === 'update-status') updateStatusHandlers.push(callback);
      return vi.fn();
    });
    api.handlers.length = 0; api.stops.length = 0;
    api.listen.mockImplementation(async (handler: (event: { payload: unknown }) => void) => {
      const stop = vi.fn(); api.handlers.push(handler); api.stops.push(stop); return stop;
    });
    entries = []; inspected = []; saved = [];
    api.request.mockImplementation(async (command: string) => {
      if (command === 'list_entries') return [...entries];
      if (command === 'inspect_shortcut_drop') return inspected;
      if (command === 'add_shortcuts') {
        entries = [...entries, ...saved.flatMap(result => result.entry ? [result.entry] : [])];
        return saved;
      }
      if (command === 'save_shortcut') return undefined;
      throw new Error(`Unexpected command: ${command}`);
    });
    notify.mockReset(); onBack.mockReset();
    container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove(); stylesheet?.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  });

  it('only subscribes to native drops on the shortcuts page and disposes listeners when leaving it', async () => {
    await render();
    expect(api.listen).not.toHaveBeenCalled();
    await click(button('快捷入口'));
    expect(api.listen).toHaveBeenCalledTimes(1);
    const previousHandler = api.handlers[0];
    await click(button('搜索'));
    expect(api.stops[0]).toHaveBeenCalledTimes(1);
    await drop(previousHandler);
    expect(inspectedCalls()).toHaveLength(0);
    await click(button('快捷入口'));
    expect(api.listen).toHaveBeenCalledTimes(2);
    await drop();
    expect(inspectedCalls()).toHaveLength(1);
    await click(button('通用'));
    expect(api.stops[1]).toHaveBeenCalledTimes(1);
    await drop();
    expect(inspectedCalls()).toHaveLength(1);
  });

  it('blocks native drops while either the original add or edit dialog is open', async () => {
    const existing = entryFor(candidate('existing')); entries = [existing];
    await render(); await click(button('快捷入口')); await click(button('添加入口'));
    expect(container.querySelector('[role="dialog"] h2')?.textContent).toBe('添加快捷入口');
    await drop();
    expect(inspectedCalls()).toHaveLength(0);
    expect(notify).toHaveBeenLastCalledWith('请先完成或取消当前编辑，再拖入新的入口。');
    await escape();
    const existingRow = container.querySelector(`[data-entry-id="${existing.id}"]`)!;
    await click(button('编辑', existingRow));
    expect(container.querySelector('[role="dialog"] h2')?.textContent).toBe('编辑快捷入口');
    await drop();
    expect(inspectedCalls()).toHaveLength(0);
    expect((container.querySelector('#shortcut-target') as HTMLInputElement).value).toBe(existing.subtitle);
    await escape();
    await drop();
    expect(inspectedCalls()).toHaveLength(1);
    expect(api.close).not.toHaveBeenCalled();
    expect(onBack).not.toHaveBeenCalled();
  });

  it('uses the first Escape to cancel drop confirmation and the next Escape to close Settings', async () => {
    const ready = candidate('ready'); const pending = candidate('pending', 'confirm');
    inspected = [ready, pending]; saved = [{ key: ready.key, status: 'added', entry: entryFor(ready), reason: null }];
    await render(); await click(button('快捷入口')); await drop();
    expect(container.querySelector('[data-testid="shortcut-drop-dialog"]')).not.toBeNull();
    expect(document.activeElement).toBe(container.querySelector('[data-testid="drop-title"]'));
    await escape();
    expect(container.querySelector('[data-testid="shortcut-drop-dialog"]')).toBeNull();
    expect(container.querySelector('.settings-shell')).not.toBeNull();
    expect(container.querySelector('[data-drop-key="ready"]')?.getAttribute('data-drop-status')).toBe('added');
    expect(container.querySelector('[data-drop-key="pending"]')?.getAttribute('data-drop-status')).toBe('cancelled');
    expect(api.close).not.toHaveBeenCalled();
    expect(onBack).not.toHaveBeenCalled();
    await escape();
    expect(api.close).toHaveBeenCalledTimes(1);
  });

  it('shows the installed plugin icon on its card and details page', async () => {
    const icon = 'data:image/png;base64,aWNvbg==';
    const plugin: PluginDescriptor = { id: 'dev.example.icons', manifestVersion: 2, version: '1.0.0', name: 'Icons', description: '', publisher: '', enabled: true, packageHash: 'package', commands: [], grantedPermissions: [], permissions: [], icon };
    api.request.mockImplementation(async (command: string) => {
      if (command === 'list_entries') return [];
      if (command === 'list_plugins') return [plugin];
      throw new Error(`Unexpected command: ${command}`);
    });
    await render(); await click(button('插件管理'));
    const card = container.querySelector(`[data-plugin-card="${plugin.id}"]`)!;
    expect(card.querySelector('img')?.getAttribute('src')).toBe(icon);
    await click(card as HTMLElement);
    expect(container.querySelector('.plugin-detail-icon img')?.getAttribute('src')).toBe(icon);
  });

  it('uses the first Escape to leave plugin details and the next Escape to close Settings', async () => {
    const plugin: PluginDescriptor = { id: 'dev.example.settings-escape', manifestVersion: 2, version: '1.0.0', name: 'Settings Escape', description: '', publisher: '', enabled: true, packageHash: 'package', commands: [], grantedPermissions: [], permissions: [] };
    api.request.mockImplementation(async (command: string) => {
      if (command === 'list_entries') return [];
      if (command === 'list_plugins') return [plugin];
      throw new Error(`Unexpected command: ${command}`);
    });
    await render(); await click(button('插件管理'));
    await click(container.querySelector(`[data-plugin-card="${plugin.id}"]`) as HTMLElement);
    expect(container.querySelector('.plugin-detail-page')).not.toBeNull();
    await escape();
    expect(container.querySelector('.plugin-detail-page')).toBeNull();
    expect(container.querySelector('.settings-shell')).not.toBeNull();
    expect(api.close).not.toHaveBeenCalled();
    await escape();
    expect(api.close).toHaveBeenCalledTimes(1);
  });

  it.each(['startup', 'open'])('reviews a panel drop once with settings %s and waits for confirmation', async timing => {
    api.label = 'settings';
    const path = 'C:\\Tools\\clock.qplugin';
    let pending: string | null = timing === 'startup' ? path : null;
    api.request.mockImplementation(async (command: string) => {
      if (command === 'take_install_drop') {
        const current = pending;
        pending = null;
        return current;
      }
      if (command === 'list_plugin_sources') return {};
      if (command === 'inspect_plugin') return {
        manifest: { manifestVersion: 3, id: 'dev.clock', name: 'Clock', version: '1.0.0', engines: { qtools: '*' },
          entry: 'index.html', contributes: { commands: [] }, permissions: [], capabilities: [] },
        packageHash: 'preview-package', compressedBytes: 7, unpackedBytes: 7,
      };
      return [];
    });
    await render();
    const ready = api.subscribe.mock.calls.find(([event]) => event === 'install-drop-ready')![1];
    if (timing === 'open') {
      expect(container.querySelector('.plugin-review')).toBeNull();
      pending = path;
    }
    await act(async () => { await ready(); await ready(); });
    expect(container.querySelector('.plugin-review')?.textContent).toContain('Clock');
    expect(api.request).toHaveBeenCalledWith('inspect_plugin', { packagePath: path });
    pending = 'C:\\Tools\\other.qplugin';
    await act(async () => { await ready(); });
    expect(api.request.mock.calls.filter(([cmd]) => cmd === 'inspect_plugin')).toHaveLength(1);
    await escape();
    expect(api.request.mock.calls.some(([cmd]) => cmd === 'install_plugin')).toBe(false);
  });

  it('uses Escape to close the plugin preview and preserves the repository page before closing Settings', async () => {
    const inspectedPlugin: InspectedPlugin = {
      manifest: {
        manifestVersion: 2, id: 'dev.example.preview-escape', name: 'Preview Escape', version: '1.0.0',
        engines: { qtools: '*' }, entry: 'index.html', contributes: { commands: [] }, permissions: [],
      },
      packageHash: 'preview-package', compressedBytes: 7, unpackedBytes: 7,
    };
    api.request.mockImplementation(async (command: string) => {
      if (command === 'list_entries' || command === 'list_plugins' || command === 'list_plugin_repositories') return [];
      if (command === 'list_plugin_sources') return {};
      if (command === 'inspect_plugin') return inspectedPlugin;
      throw new Error(`Unexpected command: ${command}`);
    });
    await render(); await click(button('插件管理')); await click(button('仓库订阅'));
    const address = container.querySelector<HTMLInputElement>('#plugin-repository-address')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(address, 'https://github.com/team/plugins');
      address.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const repositoryPage = container.querySelector('.plugin-repositories')!;
    const packageInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(['package'], 'preview.qplugin');
    Object.defineProperty(file, 'arrayBuffer', { value: async () => new ArrayBuffer(7) });
    Object.defineProperty(packageInput, 'files', { configurable: true, value: [file] });
    await act(async () => { packageInput.dispatchEvent(new Event('change', { bubbles: true })); });

    expect(container.querySelector('.plugin-review[role="dialog"][aria-modal="true"]')).not.toBeNull();
    expect(button('仓库订阅').getAttribute('aria-pressed')).toBe('true');
    await escape();
    expect(container.querySelector('.plugin-review')).toBeNull();
    expect(container.querySelector('.settings-shell')).not.toBeNull();
    expect(container.querySelector('.plugin-repositories')).toBe(repositoryPage);
    expect(repositoryPage.hasAttribute('hidden')).toBe(false);
    expect(address.value).toBe('https://github.com/team/plugins');
    expect(button('仓库订阅').getAttribute('aria-pressed')).toBe('true');
    expect(api.close).not.toHaveBeenCalled();
    expect(onBack).not.toHaveBeenCalled();
    await escape();
    expect(api.close).toHaveBeenCalledTimes(1);
  });

  it.each(['file', 'url'] as const)('opens the original editor with the added %s entry and saves its existing id', async kind => {
    const item = candidate('added');
    item.input = { title: '常用入口', kind, target: kind === 'url' ? 'https://example.com/tools' : item.sourcePath, aliases: ['常用', 'quick'] };
    const added = entryFor(item); inspected = [item]; saved = [{ key: item.key, status: 'added', entry: added, reason: null }];
    await render(); await click(button('快捷入口')); await drop();
    const report = container.querySelector('[data-testid="drop-result"]')!;
    await click(button('编辑', report));
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector('h2')?.textContent).toBe('编辑快捷入口');
    expect((dialog.querySelector('#shortcut-title') as HTMLInputElement).value).toBe(item.input.title);
    expect((dialog.querySelector('#shortcut-kind') as HTMLSelectElement).value).toBe(kind);
    expect((dialog.querySelector('#shortcut-target') as HTMLInputElement).value).toBe(item.input.target);
    expect((dialog.querySelector('#shortcut-aliases') as HTMLInputElement).value).toBe('常用, quick');
    await act(async () => { dialog.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(api.request).toHaveBeenCalledWith('save_shortcut', { input: { id: added.id, ...item.input } });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });
});
