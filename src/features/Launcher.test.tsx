// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Launcher } from './Launcher';
import type { Bootstrap, Entry, PluginLaunch, ToolId } from '../types';

const api = vi.hoisted(() => ({
  request: vi.fn(),
  listeners: new Map<string, (payload: unknown) => void>(),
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
vi.mock('./Tools', () => ({ ToolView: ({ id, onBack }: { id: string; onBack: () => void }) => <section className="tool-stub" data-tool={id}><button onClick={onBack}>工具返回</button></section> }));
vi.mock('./PluginView', () => ({ PluginView: ({ launch, onBack }: { launch: PluginLaunch; onBack: () => void }) => <section className="plugin-stub" data-session={launch.activation.sessionId}><span>{launch.runtime.manifest.name}</span><button onClick={onBack}>插件返回</button></section> }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ startDragging: async () => {} }) }));

const bootstrap: Bootstrap = {
  preferences: { hotkey: 'Alt+Space', theme: 'light', skin: 'classic', accentColor: '#695CDB', hideOnBlur: true, autostart: false, pinyin: true, screen: 'mouse' },
  status: { scanning: false, count: 3, updatedAt: null, error: null, shortcutError: null },
  version: 'test',
};
const tools: Entry[] = (['json', 'time', 'calc'] as ToolId[]).map(id => ({
  id: `tool:${id}`, title: id, subtitle: '', kind: 'tool', source: 'builtin',
  target: { type: 'tool', id }, icon: null, aliases: [], hidden: false,
}));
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

describe('Launcher clipboard context', () => {
  let container: HTMLDivElement;
  let root: Root;
  let clipboard: string | null;
  let entries: Entry[];
  let pluginResult: Entry[] | Promise<Entry[]>;
  let pluginError: Error | null;
  let searchResults: Entry[];
  const notify = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
    api.request.mockReset();
    api.listeners.clear();
    notify.mockReset();
    clipboard = null;
    entries = tools;
    pluginResult = [];
    pluginError = null;
    searchResults = [];
    api.request.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
      switch (command) {
        case 'search': return { requestId: args.requestId, items: searchResults, status: bootstrap.status };
        case 'read_clipboard': return clipboard;
        case 'list_entries': return entries;
        case 'match_plugin_context':
          if (pluginError) throw pluginError;
          return pluginResult;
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
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const settle = async () => {
    await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 0)); });
  };
  const search = () => container.querySelector<HTMLInputElement>('.search-input')!;
  const chip = () => container.querySelector<HTMLButtonElement>('.super-panel-chip');
  const mount = async () => {
    await act(async () => { root.render(<Launcher bootstrap={bootstrap} notify={notify} onPreviewSettings={() => {}} />); });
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

  it('leaves an empty search empty for unrecognized clipboard text', async () => {
    clipboard = 'ordinary clipboard text';
    await mount();
    expect(search().value).toBe('');
    expect(chip()).toBeNull();
    expect(container.querySelector('.section-label')?.textContent).toContain('历史记录');
  });

  it('preserves an existing search when newly copied text is not recognized', async () => {
    await mount();
    await changeSearch('wechat');
    clipboard = 'ordinary clipboard text';
    await showLauncher();
    expect(search().value).toBe('wechat');
    expect(chip()).toBeNull();
  });

  it('preserves an existing recognized context for unrecognized clipboard text', async () => {
    clipboard = '{"existing":true}';
    await mount();
    clipboard = 'ordinary clipboard text';
    await showLauncher();
    expect(chip()?.title).toBe('{"existing":true}');
    expect(search().value).toBe('');
  });

  it('does not recognize a hidden tool as an available context handler', async () => {
    entries = tools.map(entry => ({ ...entry, hidden: true }));
    clipboard = '{"hidden":true}';
    await mount();
    expect(search().value).toBe('');
    expect(chip()).toBeNull();
  });

  it.each(['', 'existing search'])('preserves search %j if automatic context matching fails', async value => {
    await mount();
    await changeSearch(value);
    clipboard = 'new clipboard text';
    pluginError = new Error('matching failed');
    await showLauncher();
    expect(search().value).toBe(value);
    expect(chip()).toBeNull();
    expect(notify).toHaveBeenCalledWith('matching failed');
  });

  it.each([
    ['{"recognized":true}', 'json'],
    ['1796169600', 'time'],
    ['(6+8)*3', 'calc'],
  ])('loads recognized clipboard content %s into the panel', async (text, title) => {
    clipboard = text;
    await mount();
    expect(chip()?.title).toBe(text);
    expect(search().value).toBe('');
    expect(container.querySelector('.app-name')?.textContent).toBe(title);
  });

  it('loads text recognized only by an authorized plugin', async () => {
    clipboard = 'hello from plugin context';
    pluginResult = [plugin];
    await mount();
    expect(chip()?.title).toBe(clipboard);
    expect(container.querySelector('.app-name')?.textContent).toBe('Base64 编码');
    expect(search().value).toBe('');
  });

  it('deletes the entire chip and its candidates with Backspace and keeps it dismissed', async () => {
    clipboard = '{"delete":"whole content"}';
    await mount();
    expect((await backspace()).defaultPrevented).toBe(true);
    expect(chip()).toBeNull();
    expect(container.querySelector('.app-card')).toBeNull();
    expect(search().value).toBe('');
    await showLauncher();
    expect(chip()).toBeNull();
  });

  it('keeps the chip while Backspace deletes an ordinary search query', async () => {
    clipboard = '{"keep":true}';
    await mount();
    await changeSearch('filter');
    expect((await backspace()).defaultPrevented).toBe(false);
    expect(chip()?.title).toBe(clipboard);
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
      clipboard = '{"keep":true}';
      await mount();
      expect((await backspace(options)).defaultPrevented).toBe(false);
      expect(chip()?.title).toBe(clipboard);
    },
  );

  it('keeps the chip throughout an active IME composition', async () => {
    clipboard = '{"keep":true}';
    await mount();
    await act(async () => { search().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
    await backspace();
    expect(chip()).not.toBeNull();
    await act(async () => { search().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); });
    await backspace();
    expect(chip()).toBeNull();
  });

  it('keeps the chip when keyboard focus is outside the search input', async () => {
    clipboard = '{"keep":true}';
    await mount();
    container.querySelector<HTMLButtonElement>('[aria-label="打开设置"]')!.focus();
    await backspace();
    expect(chip()).not.toBeNull();
  });

  it('does not restore a deleted chip when automatic matching finishes late', async () => {
    clipboard = '{"existing":true}';
    await mount();
    const pending = deferred<Entry[]>();
    pluginResult = pending.promise;
    clipboard = '{"later":true}';
    await showLauncher();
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
    clipboard = '{"existing":true}';
    await mount();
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
    await clickEntry('Base64 编码');
    expect(api.request).toHaveBeenCalledWith('start_plugin_session', { input: {
      pluginId: 'base64', commandId: 'encode', invocation: 'search', query: 'base64', context: null,
    } });
    expect(container.querySelector('.plugin-stub')?.getAttribute('data-session')).toBe(pluginLaunch.activation.sessionId);
    expect(container.querySelector('.search-input')).toBeNull();
    expect(api.request).toHaveBeenCalledWith('set_tool_active', { active: true });
    expect(api.request.mock.calls.some(([command]) => command === 'open_plugin_window' || command === 'hide_main')).toBe(false);
  });

  it('passes the recognized super-panel context to the embedded plugin', async () => {
    clipboard = 'the recognized clipboard input';
    pluginResult = [plugin];
    await mount();
    await clickEntry('Base64 编码');
    expect(api.request).toHaveBeenCalledWith('start_plugin_session', { input: {
      pluginId: 'base64', commandId: 'encode', invocation: 'superPanel', query: '',
      context: { kind: 'text', source: 'clipboard', mimeType: 'text/plain', text: clipboard },
    } });
    expect(container.querySelector('.plugin-stub')).not.toBeNull();
    expect(api.request.mock.calls.some(([command]) => command === 'open_plugin_window')).toBe(false);
  });

  it('removes only the matching embedded plugin after a detach is committed', async () => {
    await mount();
    await emit('attach-plugin', pluginLaunch);
    const view = container.querySelector('.plugin-stub');
    await emit('plugin-detached', 'unrelated-session');
    expect(container.querySelector('.plugin-stub')).toBe(view);
    expect(api.request.mock.calls.filter(([command]) => command === 'set_tool_active').at(-1)).toEqual(['set_tool_active', { active: true }]);
    await emit('plugin-detached', pluginLaunch.activation.sessionId);
    expect(container.querySelector('.plugin-stub')).toBeNull();
    expect(container.querySelector('.search-input')).not.toBeNull();
    expect(api.request.mock.calls.filter(([command]) => command === 'set_tool_active').at(-1)).toEqual(['set_tool_active', { active: false }]);
  });

  it('renders an attached plugin and its state inside the main panel', async () => {
    await mount();
    await changeSearch('previous query');
    const attachment = { ...pluginLaunch, viewState: { version: 1, fields: [{ id: 'input', value: 'kept input' }] } };
    await emit('attach-plugin', attachment);
    expect(container.querySelector('.plugin-stub')?.getAttribute('data-session')).toBe(attachment.activation.sessionId);
    expect(api.request).toHaveBeenCalledWith('set_tool_active', { active: true });
    expect(api.request.mock.calls.some(([command]) => command === 'start_plugin_session')).toBe(false);
    await act(async () => { container.querySelector<HTMLButtonElement>('.plugin-stub button')!.click(); });
    expect(search().value).toBe('');
    expect(api.request.mock.calls.filter(([command]) => command === 'set_tool_active').at(-1)).toEqual(['set_tool_active', { active: false }]);
  });

  it('cancels an incoming plugin transfer while preserving an embedded built-in tool', async () => {
    searchResults = [tools[0]];
    await mount();
    await clickEntry('json');
    const view = container.querySelector('.tool-stub');
    expect(view?.getAttribute('data-tool')).toBe('json');
    await emit('attach-plugin', pluginLaunch);
    expect(container.querySelector('.tool-stub')).toBe(view);
    expect(container.querySelector('.plugin-stub')).toBeNull();
    expect(api.request).toHaveBeenCalledWith('cancel_plugin_transfer', { sessionId: pluginLaunch.activation.sessionId });
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('请先返回搜索'));
  });

  it('cancels an incoming plugin transfer while preserving an already embedded plugin', async () => {
    await mount();
    await emit('attach-plugin', pluginLaunch);
    const view = container.querySelector('.plugin-stub');
    const incoming = { ...pluginLaunch, activation: { ...pluginLaunch.activation, sessionId: 'other-plugin-session' } };
    await emit('attach-plugin', incoming);
    expect(container.querySelector('.plugin-stub')).toBe(view);
    expect(view?.getAttribute('data-session')).toBe(pluginLaunch.activation.sessionId);
    expect(api.request).toHaveBeenCalledWith('cancel_plugin_transfer', { sessionId: incoming.activation.sessionId });
    expect(api.request.mock.calls.filter(([command]) => command === 'set_tool_active').at(-1)).toEqual(['set_tool_active', { active: true }]);
  });

  it('returns from an embedded plugin to search with Escape', async () => {
    await mount();
    await emit('attach-plugin', pluginLaunch);
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => { document.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(container.querySelector('.plugin-stub')).toBeNull();
    expect(container.querySelector('.search-input')).not.toBeNull();
    expect(api.request.mock.calls.filter(([command]) => command === 'set_tool_active').at(-1)).toEqual(['set_tool_active', { active: false }]);
    expect(api.request.mock.calls.some(([command]) => command === 'hide_main')).toBe(false);
  });
});
