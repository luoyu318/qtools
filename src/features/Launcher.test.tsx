// @vitest-environment happy-dom
import { act } from 'react';
import { readFileSync } from 'node:fs';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Launcher } from './Launcher';
import type { Bootstrap, Entry, PluginLaunch, SearchResponse } from '../types';

const launcherStyles = readFileSync('src/styles.css', 'utf8');

const api = vi.hoisted(() => ({
  request: vi.fn(),
  listeners: new Map<string, (payload: unknown) => void>(),
  clipboardText: null as string | null,
  existingPluginWindow: false,
  fileSearchMessage: null as string | null,
  fileResults: [] as Entry[],
}));

vi.mock('../services/api', () => ({
  desktop: true,
  request: api.request,
  errorText: (error: unknown) => error instanceof Error ? error.message : String(error),
  subscribe: async (name: string, callback: (payload: unknown) => void) => {
    api.listeners.set(name, callback);
    return () => { api.listeners.delete(name); };
  },
}));
vi.mock('../components/AppIcon', () => ({ AppIcon: () => null }));
vi.mock('./PluginView', () => ({ PluginView: ({ launch, onBack }: { launch: PluginLaunch; onBack: () => void }) => <section className="plugin-stub" data-session={launch.activation.sessionId}><span>{launch.runtime.manifest.name}</span><button onClick={onBack}>插件返回</button></section> }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ startDragging: async () => {} }) }));

const bootstrap: Bootstrap = {
  preferences: { hotkey: 'Alt+Space', theme: 'light', skin: 'classic', accentColor: '#695CDB', hideOnBlur: true, autostart: false, pinyin: true, fileSearchEnabled: false, screen: 'mouse' },
  status: { scanning: false, count: 3, updatedAt: null, error: null, shortcutError: null },
  version: 'test',
};
const plugin: Entry = {
  id: 'plugin:base64:encode', title: 'Base64 编码', subtitle: '', kind: 'plugin', source: 'plugin',
  target: { type: 'plugin', pluginId: 'base64', commandId: 'encode' }, icon: null, aliases: [], hidden: false,
};
const pluginLaunch: PluginLaunch = {
  activation: {
    sessionId: 'plugin-session-base64', commandId: 'encode', invocation: 'search', query: '', context: null,
    theme: 'light', accentColor: '#695CDB',
  },
  runtime: {
    manifest: {
      manifestVersion: 1, id: 'base64', name: 'Base64 文本转换', version: '1.0.0', entry: 'index.html',
      engines: { qtools: '*' }, contributes: { commands: [] }, permissions: [],
    },
    entryHtml: '', files: [],
  },
  runtimeUrl: 'about:blank', grantedPermissions: [],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(complete => { resolve = complete; });
  return { promise, resolve };
}

describe('Launcher context', () => {
  let container: HTMLDivElement;
  let root: Root;
  let resizeCallback: ResizeObserverCallback | undefined;
  let resizeObservers: Map<Element, ResizeObserverCallback>;
  let stylesheet: HTMLStyleElement | undefined;
  let pluginResult: Entry[] | Promise<Entry[]>;
  let searchResults: Entry[];
  const fileEntry: Entry = {
    id: 'everything:file-1', title: 'notes.txt', subtitle: 'C:\\Users\\Test\\Documents', kind: 'file', source: 'everything',
    target: { type: 'shell', path: 'C:\\Users\\Test\\Documents\\notes.txt' }, icon: null, aliases: [], hidden: false,
  };
  const directoryEntry: Entry = {
    id: 'everything:directory-1', title: 'Projects', subtitle: 'C:\\Users\\Test', kind: 'directory', source: 'everything',
    target: { type: 'shell', path: 'C:\\Users\\Test\\Projects' }, icon: null, aliases: [], hidden: false,
  };
  const appEntry: Entry = {
    id: 'app:editor', title: 'Editor', subtitle: 'Application', kind: 'app', source: 'app',
    target: { type: 'shell', path: 'C:\\Apps\\editor.exe' }, icon: null, aliases: [], hidden: false,
  };
  const notify = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    resizeCallback = undefined;
    resizeObservers = new Map();
    stylesheet = undefined;
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: ResizeObserverCallback) { resizeCallback = callback; }
      observe(target: Element) { resizeObservers.set(target, this.callback); }
      disconnect() {}
    });
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => window.setTimeout(() => callback(performance.now()), 0));
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(handle => window.clearTimeout(handle));
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
    api.request.mockReset();
    api.listeners.clear();
    api.clipboardText = null;
    api.existingPluginWindow = false;
    api.fileSearchMessage = null;
    api.fileResults = [];
    notify.mockReset();
    pluginResult = [];
    searchResults = [];
    api.request.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
      switch (command) {
        case 'search': return { requestId: args.requestId, items: searchResults, files: api.fileResults, fileSearchStatus: { state: api.fileSearchMessage ? 'ipc-unavailable' : 'ready', message: api.fileSearchMessage }, status: bootstrap.status };
        case 'check_everything': return { state: api.fileSearchMessage ? 'ipc-unavailable' : 'ready', message: api.fileSearchMessage };
        case 'open_everything_download': return null;
        case 'match_plugin_context': return pluginResult;
        case 'read_clipboard': return api.clipboardText;
        case 'focus_plugin_window': return api.existingPluginWindow;
        case 'start_plugin_session': return pluginLaunch;
        default: return null;
      }
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    stylesheet?.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const settle = async () => {
    await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 125)); });
  };
  const search = () => container.querySelector<HTMLInputElement>('.search-input')!;
  const chip = () => container.querySelector<HTMLButtonElement>('.super-panel-chip');
  const mount = async (testBootstrap: Bootstrap = bootstrap) => {
    await act(async () => { root.render(<Launcher bootstrap={testBootstrap} notify={notify} onPreviewSettings={() => {}} />); });
    await settle();
    search().focus();
  };
  const showLauncher = async () => {
    await act(async () => { api.listeners.get('launcher-shown')?.(undefined); });
    await settle();
  };
  const changeSearch = async (value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search(), value);
      search().dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const backspace = async (options: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true, ...options });
    await act(async () => { search().dispatchEvent(event); });
    return event;
  };
  const press = async (key: string) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    await act(async () => { search().dispatchEvent(event); });
    return event;
  };
  const hover = async (element: HTMLElement) => {
    await act(async () => { element.dispatchEvent(new MouseEvent('pointermove', { bubbles: true })); });
  };
  const paste = async (text: string, image?: File) => {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: {
      getData: () => text,
      items: image ? [{ type: image.type, getAsFile: () => image }] : [],
    } });
    await act(async () => { search().dispatchEvent(event); });
    await settle();
    return event;
  };
  const clickEntry = async (title: string) => {
    const card = [...container.querySelectorAll<HTMLButtonElement>('.app-card')].find(element => element.querySelector('.app-name')?.textContent === title);
    expect(card).toBeDefined();
    await act(async () => { card!.click(); });
  };
  const emit = async (name: string, payload: unknown) => {
    await act(async () => { api.listeners.get(name)?.(payload); });
  };
  const prepareHistory = (initialWidth: number, count = 40) => {
    let width = initialWidth;
    stylesheet = document.createElement('style');
    stylesheet.textContent = launcherStyles;
    document.head.append(stylesheet);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('app-grid') ? width : 0;
    });
    searchResults = Array.from({ length: count }, (_, index): Entry => ({
      ...appEntry, id: `history:${index}`, title: `History ${index}`,
    }));
    return async (nextWidth: number) => {
      width = nextWidth;
      const list = container.querySelector('.app-grid')!;
      await act(async () => { resizeObservers.get(list)?.([], {} as ResizeObserver); });
    };
  };

  it('fits recent apps into at most two rows and recalculates their count when the launcher width changes', async () => {
    const resizeHistory = prepareHistory(782);
    await mount();
    const list = container.querySelector<HTMLElement>('.app-grid')!;
    const names = () => [...list.querySelectorAll('.app-name')].map(item => item.textContent);
    expect(list.classList.contains('is-history')).toBe(true);
    expect(getComputedStyle(list).gridAutoFlow).toBe('row');
    expect(list.style.gridTemplateColumns).toBe('repeat(7, 90px)');
    expect(names()).toEqual(Array.from({ length: 14 }, (_, index) => `History ${index}`));

    await resizeHistory(342);
    expect(list.style.gridTemplateColumns).toBe('repeat(3, 90px)');
    expect(names()).toEqual(Array.from({ length: 6 }, (_, index) => `History ${index}`));

    await resizeHistory(974);
    expect(list.style.gridTemplateColumns).toBe('repeat(9, 90px)');
    expect(names()).toEqual(Array.from({ length: 18 }, (_, index) => `History ${index}`));
  });

  it('navigates recent apps by their visible rows and keeps selection inside the resized history', async () => {
    const resizeHistory = prepareHistory(782);
    await mount();
    const press = async (key: string) => {
      await act(async () => { search().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
    };
    const selectedName = () => container.querySelector('.app-card.selected .app-name')?.textContent;
    await press('ArrowDown');
    expect(selectedName()).toBe('History 7');
    await press('ArrowRight');
    expect(selectedName()).toBe('History 8');
    await press('ArrowUp');
    expect(selectedName()).toBe('History 1');
    await press('ArrowDown');
    expect(selectedName()).toBe('History 8');

    await resizeHistory(342);
    expect(selectedName()).toBe('History 5');
    await press('ArrowRight');
    await press('ArrowDown');
    expect(selectedName()).toBe('History 5');
    await press('Enter');
    expect(api.request).toHaveBeenCalledWith('execute_entry', { id: 'history:5' });
  });

  it('keeps a partial history row and preserves the existing app search layout', async () => {
    prepareHistory(782, 5);
    await mount();
    expect(container.querySelectorAll('.app-card')).toHaveLength(5);
    searchResults = Array.from({ length: 30 }, (_, index) => ({ ...appEntry, id: `search:${index}`, title: `Search ${index}` }));
    await changeSearch('search');
    await settle();
    expect(container.querySelector('.app-grid.is-history')).toBeNull();
    expect(container.querySelectorAll('.app-card')).toHaveLength(30);
  });

  it('refreshes history when shown after opening an app without a change event', async () => {
    const otherApp = { ...appEntry, id: 'app:other', title: 'Other editor' };
    searchResults = [appEntry, otherApp];
    await mount();
    await clickEntry(otherApp.title);
    expect(api.request).toHaveBeenCalledWith('execute_entry', { id: otherApp.id });

    searchResults = [otherApp, appEntry];
    api.request.mockClear();
    await showLauncher();

    expect([...container.querySelectorAll('.app-name')].map(item => item.textContent)).toEqual([otherApp.title, appEntry.title]);
    expect(search().value).toBe('');
    expect(api.request).toHaveBeenCalledWith('search', expect.objectContaining({ query: '' }));
  });

  it('refreshes the current search on show without changing its query', async () => {
    const otherApp = { ...appEntry, id: 'app:other', title: 'Other editor' };
    searchResults = [appEntry, otherApp];
    await mount();
    await changeSearch('editor');
    await settle();

    searchResults = [otherApp, appEntry];
    api.request.mockClear();
    await showLauncher();

    expect(search().value).toBe('editor');
    expect([...container.querySelectorAll('.app-name')].map(item => item.textContent)).toEqual([otherApp.title, appEntry.title]);
    expect(api.request).toHaveBeenCalledWith('search', expect.objectContaining({ query: 'editor' }));
  });

  it('ignores an older search response after refreshing the same query on show', async () => {
    const otherApp = { ...appEntry, id: 'app:other', title: 'Other editor' };
    searchResults = [appEntry, otherApp];
    await mount();
    const previousSearch = deferred<SearchResponse>();
    const defaultRequest = api.request.getMockImplementation()!;
    let previousRequestId: number | undefined;
    api.request.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
      if (command !== 'search') return defaultRequest(command, args);
      if (previousRequestId === undefined) {
        previousRequestId = Number(args.requestId);
        return previousSearch.promise;
      }
      return {
        requestId: args.requestId, items: [otherApp, appEntry], files: [],
        fileSearchStatus: { state: 'disabled', message: null }, status: bootstrap.status,
      };
    });
    await changeSearch('editor');
    await settle();
    await showLauncher();
    const names = () => [...container.querySelectorAll('.app-name')].map(item => item.textContent);
    expect(names()).toEqual([otherApp.title, appEntry.title]);

    await act(async () => { previousSearch.resolve({
      requestId: previousRequestId!, items: [appEntry, otherApp], files: [],
      fileSearchStatus: { state: 'disabled', message: null }, status: bootstrap.status,
    }); });
    await settle();

    expect(names()).toEqual([otherApp.title, appEntry.title]);
    expect(search().value).toBe('editor');
  });

  it('keeps app pointer hover separate from keyboard selection and opens the keyboard choice with Enter', async () => {
    searchResults = Array.from({ length: 3 }, (_, index) => ({ ...appEntry, id: `app:${index}`, title: `Editor ${index}` }));
    await mount();
    await changeSearch('editor');
    await settle();
    const cards = [...container.querySelectorAll<HTMLButtonElement>('.app-card')];
    const selectedName = () => container.querySelector('.app-card.selected .app-name')?.textContent;

    await hover(cards[1]);
    expect(selectedName()).toBe('Editor 0');
    expect(document.activeElement).toBe(search());
    expect(api.request.mock.calls.some(([command]) => command === 'execute_entry')).toBe(false);

    await press('ArrowRight');
    await hover(cards[2]);
    expect(selectedName()).toBe('Editor 1');
    expect(cards[1].closest('li')?.getAttribute('aria-current')).toBe('true');
    await press('Enter');
    expect(api.request).toHaveBeenCalledWith('execute_entry', { id: 'app:1' });
  });

  it('opens a clicked app even when pointer hover leaves another app selected', async () => {
    searchResults = [appEntry, { ...appEntry, id: 'app:other', title: 'Other editor' }];
    await mount();
    await changeSearch('editor');
    await settle();
    const card = container.querySelectorAll<HTMLButtonElement>('.app-card')[1];
    await hover(card);
    expect(container.querySelector('.app-card.selected .app-name')?.textContent).toBe(appEntry.title);
    await act(async () => { card.click(); });
    expect(api.request).toHaveBeenCalledWith('execute_entry', { id: 'app:other' });
  });

  it.each([false, true])('opens the keyboard-selected app with Space despite hovering another app after navigation: %s', async navigate => {
    searchResults = [appEntry, { ...appEntry, id: 'app:other', title: 'Other editor' }];
    await mount();
    await changeSearch('editor');
    await settle();
    if (navigate) await press('ArrowRight');
    await hover(container.querySelectorAll<HTMLButtonElement>('.app-card')[navigate ? 0 : 1]);
    expect(container.querySelector('.app-card.selected .app-name')?.textContent).toBe(navigate ? 'Other editor' : appEntry.title);
    expect(document.activeElement).toBe(search());
    expect(api.request.mock.calls.some(([command]) => command === 'execute_entry')).toBe(false);

    const event = await press(' ');

    expect(event.defaultPrevented).toBe(true);
    expect(api.request).toHaveBeenCalledWith('execute_entry', { id: navigate ? 'app:other' : appEntry.id });
  });

  it.each(['Enter', ' '])('keeps file and directory pointer hover separate from keyboard selection and opens it with %j', async key => {
    searchResults = [appEntry];
    api.fileResults = [directoryEntry, fileEntry];
    await mount({ ...bootstrap, preferences: { ...bootstrap.preferences, fileSearchEnabled: true } });
    await changeSearch('notes');
    await settle();
    const rows = [...container.querySelectorAll<HTMLButtonElement>('.file-result-row')];

    await hover(rows[1]);
    expect(container.querySelector('.app-card.selected .app-name')?.textContent).toBe(appEntry.title);
    expect(container.querySelector('.file-result-row.selected')).toBeNull();
    await press('ArrowDown');
    await hover(rows[1]);
    expect(container.querySelector('.file-result-row.selected .file-result-name')?.textContent).toBe(directoryEntry.title);
    expect(document.activeElement).toBe(search());
    expect(api.request.mock.calls.some(([command]) => command === 'execute_entry')).toBe(false);
    await press(key);
    expect(api.request).toHaveBeenCalledWith('execute_entry', { id: directoryEntry.id });
  });

  it.each(['Enter', ' '])('keeps recognized processing plugin hover separate from keyboard selection and opens it with %j', async key => {
    const decodePlugin: Entry = {
      ...plugin, id: 'plugin:base64:decode', title: 'Base64 解码',
      target: { type: 'plugin', pluginId: 'base64', commandId: 'decode' },
    };
    pluginResult = [plugin, decodePlugin];
    await mount();
    await paste('recognized clipboard input');
    const cards = [...container.querySelectorAll<HTMLButtonElement>('.app-card')];

    await hover(cards[1]);
    expect(container.querySelector('.app-card.selected .app-name')?.textContent).toBe(plugin.title);
    expect(api.request.mock.calls.some(([command]) => command === 'start_plugin_session')).toBe(false);
    await press('ArrowRight');
    await hover(cards[0]);
    expect(container.querySelector('.app-card.selected .app-name')?.textContent).toBe(decodePlugin.title);
    await press(key);
    expect(api.request).toHaveBeenCalledWith('start_plugin_session', { input: {
      pluginId: 'base64', commandId: 'decode', invocation: 'superPanel', query: '',
      context: { kind: 'text', source: 'paste', mimeType: 'text/plain', text: 'recognized clipboard input' },
    } });
  });

  it('shows Everything results in a file list below the app tiles and opens them', async () => {
    api.fileResults = [directoryEntry, fileEntry];
    searchResults = [appEntry];
    const enabledBootstrap = { ...bootstrap, preferences: { ...bootstrap.preferences, fileSearchEnabled: true } };
    await mount(enabledBootstrap);
    await changeSearch('notes');
    await settle();
    await changeSearch('notes');
    await settle();
    expect(container.querySelector('.section-label,.result-group-heading,.file-search-heading')).toBeNull();
    expect(container.querySelector('.app-card .app-name')?.textContent).toBe('Editor');
    expect([...container.querySelectorAll('.file-result-name')].map(element => element.textContent)).toEqual(['Projects', 'notes.txt']);
    expect(container.querySelector('.file-result-type')?.textContent).toBe('目录');
    const fileRow = [...container.querySelectorAll<HTMLButtonElement>('.file-result-row')].find(element => element.textContent?.includes('notes.txt'));
    expect(fileRow).toBeDefined();
    await act(async () => { fileRow!.click(); });
    expect(api.request).toHaveBeenCalledWith('execute_entry', { id: fileEntry.id });
  });

  it('explains when Everything is not running', async () => {
    api.fileSearchMessage = '无法连接 Everything。请确认标准版 Everything 正在后台运行并已启用 IPC；Lite 版不支持 SDK 搜索。';
    await mount({ ...bootstrap, preferences: { ...bootstrap.preferences, fileSearchEnabled: true } });
    await changeSearch('notes');
    await settle();
    expect(container.querySelector('.file-search-status')?.textContent).toContain('请确认标准版 Everything 正在后台运行并已启用 IPC');
    expect(container.querySelector('.empty-state')).toBeNull();
    expect(container.querySelector('.file-search-section')).toBeNull();
    expect(container.querySelector('.file-search-action')?.textContent).toContain('重新检测');
  });

  it('does not render or request file results while file search is disabled', async () => {
    api.fileResults = [fileEntry];
    await mount();
    await changeSearch('notes');
    await settle();
    expect(container.querySelector('.file-search-section')).toBeNull();
    expect(container.querySelector('.file-result-row')).toBeNull();
    expect(container.querySelector('.empty-state')).toBeNull();
  });

  it('moves keyboard selection from app results into file rows', async () => {
    searchResults = [appEntry];
    api.fileResults = [fileEntry];
    await mount({ ...bootstrap, preferences: { ...bootstrap.preferences, fileSearchEnabled: true } });
    await changeSearch('notes');
    await settle();
    await act(async () => { search().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })); });
    expect(container.querySelector('.file-result-row')?.classList.contains('selected')).toBe(true);
    await act(async () => { search().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    expect(api.request).toHaveBeenCalledWith('execute_entry', { id: fileEntry.id });
  });

  it.each(['clear', 'disable'])('cannot execute an old file after its section is hidden by %s', async action => {
    api.fileResults = [fileEntry];
    await mount({ ...bootstrap, preferences: { ...bootstrap.preferences, fileSearchEnabled: true } });
    await changeSearch('notes');
    await settle();
    const originalRequest = api.request.getMockImplementation()!;
    api.request.mockImplementation((command: string, args?: Record<string, unknown>) => command === 'search'
      ? new Promise(() => {}) : originalRequest(command, args));
    api.request.mockClear();

    if (action === 'clear') await changeSearch('');
    else await emit('preferences-changed', { ...bootstrap.preferences, fileSearchEnabled: false });
    expect(container.querySelector('.file-search-section')).toBeNull();
    await act(async () => {
      search().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      search().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(api.request.mock.calls.some(([command]) => command === 'execute_entry')).toBe(false);
  });

  it('keeps retained results highlighted for their own query and prevents execution during a new search', async () => {
    api.fileResults = [fileEntry];
    await mount({ ...bootstrap, preferences: { ...bootstrap.preferences, fileSearchEnabled: true } });
    await changeSearch('notes');
    await settle();
    const originalRequest = api.request.getMockImplementation()!;
    api.request.mockImplementation((command: string, args?: Record<string, unknown>) => command === 'search'
      ? new Promise(() => {}) : originalRequest(command, args));
    api.request.mockClear();

    await changeSearch('draft');
    await settle();
    const row = container.querySelector<HTMLButtonElement>('.file-result-row')!;
    expect(row.disabled).toBe(true);
    expect(container.querySelector('.file-result-name mark')?.textContent).toBe('notes');
    expect(container.querySelector('#search-results')?.getAttribute('aria-busy')).toBe('true');
    await act(async () => {
      row.click();
      search().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(api.request.mock.calls.some(([command]) => command === 'execute_entry')).toBe(false);
  });

  it('does not block recognized plugin candidates while an ordinary search is pending', async () => {
    await mount();
    const originalRequest = api.request.getMockImplementation()!;
    api.request.mockImplementation((command: string, args?: Record<string, unknown>) => command === 'search'
      ? new Promise(() => {}) : originalRequest(command, args));
    await changeSearch('pending');
    pluginResult = [plugin];
    await paste('recognized input');
    expect(container.querySelector<HTMLButtonElement>('.app-card')?.disabled).toBe(false);
    expect(container.querySelector('#search-results')?.getAttribute('aria-busy')).toBe('false');
    await clickEntry(plugin.title);
    expect(api.request).toHaveBeenCalledWith('start_plugin_session', expect.anything());
  });

  it('navigates from seven app tiles through all forty file rows and scrolls the selection into view', async () => {
    searchResults = Array.from({ length: 7 }, (_, index) => ({ ...appEntry, id: `app:${index}`, title: `App ${index}` }));
    api.fileResults = Array.from({ length: 40 }, (_, index) => ({ ...fileEntry, id: `everything:${index}`, title: `notes-${index}.txt` }));
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({ gridTemplateColumns: Array(7).fill('90px').join(' ') } as CSSStyleDeclaration);
    await mount({ ...bootstrap, preferences: { ...bootstrap.preferences, fileSearchEnabled: true } });
    await changeSearch('notes');
    await settle();
    expect(container.querySelectorAll('.app-card')).toHaveLength(7);
    const list = container.querySelector<HTMLUListElement>('.file-result-list')!;
    Object.defineProperty(list, 'clientHeight', { configurable: true, value: 104 });
    for (let index = 0; index < 40; index++) {
      await act(async () => { search().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })); });
    }
    expect(container.querySelector('.file-result-row.selected .file-result-name')?.textContent).toBe('notes-39.txt');
    expect(list.scrollTop).toBeGreaterThanOrEqual(40 * 52 - 104);
    await act(async () => { search().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    expect(api.request).toHaveBeenCalledWith('execute_entry', { id: 'everything:39' });
  });

  it('fits the file list within the monitor height cap without using the current window height', async () => {
    vi.spyOn(window.screen, 'availHeight', 'get').mockReturnValue(600);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(200);
    searchResults = [appEntry];
    api.fileResults = [fileEntry];
    await mount({ ...bootstrap, preferences: { ...bootstrap.preferences, fileSearchEnabled: true } });
    await changeSearch('notes');
    await settle();
    const list = container.querySelector<HTMLUListElement>('.file-result-list')!;
    const maxHeight = Number.parseFloat(list.style.maxHeight);
    expect(maxHeight).toBeGreaterThan(52);
    expect(maxHeight + 77 + 108 + 18 + 12 + 2).toBeLessThanOrEqual(600 * 0.7);

    vi.spyOn(window.screen, 'availHeight', 'get').mockReturnValue(1200);
    await act(async () => { window.dispatchEvent(new Event('resize')); });
    expect(list.style.maxHeight).toBe('416px');
  });

  it('debounces rapid typing and only sends the final search query', async () => {
    await mount();
    api.request.mockClear();
    await changeSearch('n');
    await changeSearch('no');
    await changeSearch('notes');
    await settle();
    const searches = api.request.mock.calls.filter(([command]) => command === 'search');
    expect(searches).toHaveLength(1);
    expect(searches[0][1]).toMatchObject({ query: 'notes' });
  });

  it('limits files to forty results without loading further pages', async () => {
    api.fileResults = Array.from({ length: 100 }, (_, index): Entry => ({
      id: `everything:file-${index}`, title: `file-${index}.txt`, subtitle: 'C:\\Files', kind: 'file', source: 'everything',
      target: { type: 'shell', path: `C:\\Files\\file-${index}.txt` }, icon: null, aliases: [], hidden: false,
    }));
    await mount({ ...bootstrap, preferences: { ...bootstrap.preferences, fileSearchEnabled: true } });
    await changeSearch('file');
    await settle();
    const list = container.querySelector<HTMLUListElement>('.file-result-list')!;
    expect(container.querySelectorAll('.file-result-row')).toHaveLength(40);
    Object.defineProperty(list, 'clientHeight', { configurable: true, value: 360 });
    list.scrollTop = 4800;
    await act(async () => { list.dispatchEvent(new Event('scroll')); });
    await settle();
    expect(api.request.mock.calls.some(([command]) => command === 'search_files_page')).toBe(false);
    expect(container.querySelector('.file-search-more,.file-search-heading')).toBeNull();
    expect([...container.querySelectorAll('.file-result-name')].at(-1)?.textContent).toBe('file-39.txt');
  });

  it('hides each result section when it has no corresponding matches', async () => {
    api.fileResults = [fileEntry];
    await mount({ ...bootstrap, preferences: { ...bootstrap.preferences, fileSearchEnabled: true } });
    await changeSearch('notes');
    await settle();
    expect(container.querySelector('.result-group')).toBeNull();
    expect(container.querySelector('.file-search-section')).not.toBeNull();
    expect(container.querySelector('.file-search-status')).toBeNull();

    searchResults = [appEntry];
    api.fileResults = [];
    await changeSearch('editor');
    await settle();
    expect(container.querySelector('.result-group')).not.toBeNull();
    expect(container.querySelector('.file-search-section')).toBeNull();

    searchResults = [];
    await changeSearch('missing');
    await settle();
    expect(container.querySelector('.result-group,.file-search-section,.empty-state')).toBeNull();
    expect(container.querySelector('#search-results')?.textContent).toBe('');
  });

  it('highlights matching keywords in file names, directory names and paths', async () => {
    api.fileResults = [
      { ...fileEntry, title: 'HOSTS.txt', subtitle: 'C:\\Hosts\\config' },
      { ...directoryEntry, title: 'Hosts Archive', subtitle: 'C:\\hosts\\backup' },
    ];
    await mount({ ...bootstrap, preferences: { ...bootstrap.preferences, fileSearchEnabled: true } });
    await changeSearch('hosts');
    await settle();
    expect([...container.querySelectorAll('.file-result-name mark')].map(element => element.textContent)).toEqual(['HOSTS', 'Hosts']);
    expect([...container.querySelectorAll('.file-result-path mark')].map(element => element.textContent)).toEqual(['Hosts', 'hosts']);
    expect(container.querySelector('.file-result-name')?.textContent).toBe('HOSTS.txt');
  });

  it('highlights literal punctuation and multiple terms without treating text as markup', async () => {
    api.fileResults = [{ ...fileEntry, title: 'config[1].HOSTS.<img>.txt', subtitle: 'C:\\config[1]\\hosts' }];
    await mount({ ...bootstrap, preferences: { ...bootstrap.preferences, fileSearchEnabled: true } });
    await changeSearch('config[1] hosts <img>');
    await settle();
    expect([...container.querySelectorAll('.file-result-name mark')].map(element => element.textContent)).toEqual(['config[1]', 'HOSTS', '<img>']);
    expect(container.querySelector('.file-result-name img')).toBeNull();
    expect(container.querySelector('.file-result-name')?.textContent).toBe('config[1].HOSTS.<img>.txt');
  });

  it('automatically puts recognized clipboard text into the super panel', async () => {
    pluginResult = [plugin];
    api.clipboardText = 'recognized clipboard input';
    await mount();
    await vi.waitFor(() => expect(chip()?.title).toBe('recognized clipboard input'));
    expect(search().value).toBe('');
    expect(container.querySelector('.section-label')).toBeNull();
    expect(container.querySelector('.app-name')?.textContent).toBe(plugin.title);
    expect(api.request).toHaveBeenCalledWith('match_plugin_context', { context: {
      kind: 'text', source: 'clipboard', mimeType: 'text/plain', text: 'recognized clipboard input',
    } });
  });

  it('keeps a restored panel size until the user changes its contents', async () => {
    const restoredBootstrap = { ...bootstrap, mainWindowSizeSaved: true };
    await act(async () => { root.render(<Launcher bootstrap={restoredBootstrap} notify={notify} onPreviewSettings={() => {}} />); });
    await settle();
    await act(async () => { resizeCallback?.([], {} as ResizeObserver); });
    expect(api.request.mock.calls.some(([command]) => command === 'resize_main')).toBe(false);

    await changeSearch('json');
    Object.defineProperty(container.querySelector('.launcher'), 'scrollHeight', { configurable: true, value: 200 });
    await act(async () => {
      resizeCallback?.([], {} as ResizeObserver);
      resizeCallback?.([], {} as ResizeObserver);
      await new Promise<void>(resolve => setTimeout(resolve, 5));
    });
    expect(api.request.mock.calls.some(([command]) => command === 'resize_main')).toBe(true);
    expect(api.request.mock.calls.filter(([command]) => command === 'resize_main')).toHaveLength(1);
  });

  it('leaves unrecognized clipboard text out of the search field', async () => {
    api.clipboardText = 'ordinary clipboard text';
    await mount();
    await vi.waitFor(() => expect(api.request).toHaveBeenCalledWith('match_plugin_context', expect.anything()));
    await settle();
    expect(chip()).toBeNull();
    expect(search().value).toBe('');
    expect(container.querySelector('.section-label')).toBeNull();
  });

  it('checks clipboard content again when the launcher is shown', async () => {
    await mount();
    api.clipboardText = 'recognized on show';
    pluginResult = [plugin];
    await showLauncher();
    await vi.waitFor(() => expect(chip()?.title).toBe('recognized on show'));
    expect(api.request.mock.calls.filter(([command]) => command === 'read_clipboard')).toHaveLength(2);
  });

  it('deletes the entire chip and its candidates with Backspace and keeps it dismissed', async () => {
    pluginResult = [plugin];
    await mount();
    await paste('{"delete":"whole content"}');
    expect((await backspace()).defaultPrevented).toBe(true);
    expect(chip()).toBeNull();
    expect(container.querySelector('.app-card')).toBeNull();
    expect(search().value).toBe('');
    await showLauncher();
    expect(chip()).toBeNull();
  });

  it('keeps the chip while Backspace deletes an ordinary search query', async () => {
    pluginResult = [plugin];
    await mount();
    await paste('{"keep":true}');
    await changeSearch('filter');
    expect((await backspace()).defaultPrevented).toBe(false);
    expect(chip()?.title).toBe('{"keep":true}');
    await changeSearch('filte');
    expect(search().value).toBe('filte');
    expect(chip()).not.toBeNull();
  });

  it('deletes an image chip and its preview with Backspace', async () => {
    await mount();
    await paste('', new File(['image'], 'clipboard.png', { type: 'image/png' }));
    await vi.waitFor(async () => {
      await settle();
      expect(chip()?.title).toBe('clipboard.png');
    }, { timeout: 1000, interval: 10 });
    expect(container.querySelector('.image-context')).not.toBeNull();
    expect((await backspace()).defaultPrevented).toBe(true);
    expect(chip()).toBeNull();
    expect(container.querySelector('.image-context')).toBeNull();
    expect(search().value).toBe('');
  });

  it.each([{ ctrlKey: true }, { altKey: true }, { metaKey: true }, { isComposing: true }, { keyCode: 229 }])(
    'keeps the chip for modified or composing Backspace %j', async options => {
      pluginResult = [plugin];
      await mount();
      await paste('{"keep":true}');
      expect((await backspace(options)).defaultPrevented).toBe(false);
      expect(chip()?.title).toBe('{"keep":true}');
    },
  );

  it('keeps the chip throughout an active IME composition', async () => {
    pluginResult = [plugin];
    await mount();
    await paste('{"keep":true}');
    await act(async () => { search().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
    await backspace();
    expect(chip()).not.toBeNull();
    await act(async () => { search().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); });
    await backspace();
    expect(chip()).toBeNull();
  });

  it('keeps the chip when keyboard focus is outside the search input', async () => {
    pluginResult = [plugin];
    await mount();
    await paste('{"keep":true}');
    container.querySelector<HTMLButtonElement>('[aria-label="打开设置"]')!.focus();
    await backspace();
    expect(chip()).not.toBeNull();
  });

  it('does not restore a deleted chip when automatic matching finishes late', async () => {
    pluginResult = [plugin];
    await mount();
    await paste('{"existing":true}');
    const pending = deferred<Entry[]>();
    pluginResult = pending.promise;
    await paste('{"later":true}');
    await backspace();
    pending.resolve([]);
    await settle();
    expect(chip()).toBeNull();
    expect(search().value).toBe('');
  });

  it('still fills the search with unrecognized text that the user explicitly pastes', async () => {
    await mount();
    expect((await paste('ordinary pasted text')).defaultPrevented).toBe(true);
    expect(search().value).toBe('ordinary pasted text');
    expect(chip()).toBeNull();
  });

  it('does not replace user typing when a previous paste finishes matching late', async () => {
    await mount();
    const pending = deferred<Entry[]>();
    pluginResult = pending.promise;
    await paste('{"later":true}');
    await changeSearch('user typing');
    pending.resolve([]);
    await settle();
    expect(search().value).toBe('user typing');
    expect(chip()).toBeNull();
  });

  it('does not restore a deleted chip when a previous paste finishes matching late', async () => {
    pluginResult = [plugin];
    await mount();
    await paste('{"existing":true}');
    const pending = deferred<Entry[]>();
    pluginResult = pending.promise;
    await paste('{"later":true}');
    await backspace();
    pending.resolve([]);
    await settle();
    expect(chip()).toBeNull();
    expect(search().value).toBe('');
  });

  it('starts a searched plugin inside the main panel without creating an independent window', async () => {
    searchResults = [plugin];
    await mount();
    await changeSearch('base64');
    await settle();
    await clickEntry('Base64 编码');
    expect(api.request).toHaveBeenCalledWith('start_plugin_session', { input: {
      pluginId: 'base64', commandId: 'encode', invocation: 'search', query: 'base64', context: null,
    } });
    expect(container.querySelector('.plugin-stub')?.getAttribute('data-session')).toBe(pluginLaunch.activation.sessionId);
    expect(container.querySelector('.search-input')).toBeNull();
    expect(api.request.mock.calls.some(([command]) => command === 'set_tool_active')).toBe(false);
    expect(api.request.mock.calls.some(([command]) => command === 'open_plugin_window' || command === 'hide_main')).toBe(false);
  });

  it('focuses an already detached copy of the searched plugin command', async () => {
    searchResults = [plugin];
    api.existingPluginWindow = true;
    await mount();
    await changeSearch('json');
    await settle();
    await clickEntry('Base64 编码');
    expect(api.request).toHaveBeenCalledWith('focus_plugin_window', { pluginId: 'base64', commandId: 'encode' });
    expect(api.request.mock.calls.some(([command]) => command === 'start_plugin_session')).toBe(false);
    expect(container.querySelector('.plugin-stub')).toBeNull();
    expect(container.querySelector('.search-input')).not.toBeNull();
    expect(search().value).toBe('');
  });

  it('focuses an already detached copy for a recognized super-panel activation too', async () => {
    pluginResult = [plugin];
    api.existingPluginWindow = true;
    await mount();
    await paste('recognized clipboard text');
    await clickEntry('Base64 编码');
    expect(api.request).toHaveBeenCalledWith('focus_plugin_window', { pluginId: 'base64', commandId: 'encode' });
    expect(api.request.mock.calls.some(([command]) => command === 'start_plugin_session')).toBe(false);
    expect(container.querySelector('.plugin-stub')).toBeNull();
    expect(container.querySelector('.search-input')).not.toBeNull();
  });

  it('passes the recognized super-panel context to the embedded plugin', async () => {
    pluginResult = [plugin];
    await mount();
    await paste('the recognized clipboard input');
    await clickEntry('Base64 编码');
    expect(api.request).toHaveBeenCalledWith('start_plugin_session', { input: {
      pluginId: 'base64', commandId: 'encode', invocation: 'superPanel', query: '',
      context: { kind: 'text', source: 'paste', mimeType: 'text/plain', text: 'the recognized clipboard input' },
    } });
    expect(api.request).toHaveBeenCalledWith('focus_plugin_window', { pluginId: 'base64', commandId: 'encode' });
    expect(container.querySelector('.plugin-stub')).not.toBeNull();
    expect(api.request.mock.calls.some(([command]) => command === 'open_plugin_window')).toBe(false);
  });

  it('removes only the matching embedded plugin after a detach is committed', async () => {
    searchResults = [plugin];
    await mount();
    await changeSearch('base64');
    await settle();
    await clickEntry('Base64 编码');
    const view = container.querySelector('.plugin-stub');
    expect(view).not.toBeNull();
    await emit('plugin-detached', 'unrelated-session');
    expect(container.querySelector('.plugin-stub')).toBe(view);
    await emit('plugin-detached', pluginLaunch.activation.sessionId);
    expect(container.querySelector('.plugin-stub')).toBeNull();
    expect(container.querySelector('.search-input')).not.toBeNull();
    expect(api.request.mock.calls.some(([command]) => command === 'set_tool_active')).toBe(false);
  });

  it('returns from an embedded plugin to search with Escape', async () => {
    searchResults = [plugin];
    await mount();
    await changeSearch('base64');
    await settle();
    await clickEntry('Base64 编码');
    expect(container.querySelector('.plugin-stub')).not.toBeNull();
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => { document.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(container.querySelector('.plugin-stub')).toBeNull();
    expect(container.querySelector('.search-input')).not.toBeNull();
    expect(api.request.mock.calls.some(([command]) => command === 'hide_main')).toBe(false);
  });
});
