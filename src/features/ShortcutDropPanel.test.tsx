// @vitest-environment happy-dom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ShortcutDropPanel } from './ShortcutDropPanel';
import type { Entry, ShortcutDropItem } from '../types';

const api = vi.hoisted(() => ({
  request: vi.fn(),
  listen: vi.fn(),
  handlers: [] as ((event: { payload: unknown }) => void)[],
  stops: [] as ReturnType<typeof vi.fn>[],
}));
vi.mock('../services/api', () => ({
  desktop: true,
  request: api.request,
  errorText: (error: unknown) => error instanceof Error ? error.message : String(error),
}));
vi.mock('@tauri-apps/api/webview', () => ({ getCurrentWebview: () => ({ onDragDropEvent: api.listen }) }));

const candidate = (key: string, status: ShortcutDropItem['status'] = 'ready'): ShortcutDropItem => ({
  key, sourcePath: `C:\\Tools\\${key}.exe`, status,
  input: { title: key, kind: 'file', target: `C:\\Tools\\${key}.exe`, aliases: [] },
  reason: status === 'confirm' ? '请确认目标' : null, existingId: null,
});
const entryFor = (item: ShortcutDropItem): Entry => ({
  id: `custom:${item.key}`, title: item.input.title, subtitle: item.input.target, source: 'custom',
  kind: item.input.kind, target: { type: 'shell', path: item.input.target }, icon: null, aliases: [], hidden: false,
});
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
};

describe('ShortcutDropPanel native drag and review flow', () => {
  let root: Root;
  let container: HTMLElement;
  let mounted: boolean;
  const notify = vi.fn();
  const refresh = vi.fn();
  const onEdit = vi.fn();
  const onModalChange = vi.fn();
  const render = async (entries: Entry[] = [], blocked = false, strict = false) => {
    const panel = <ShortcutDropPanel entries={entries} blocked={blocked} notify={notify}
      onEntriesChanged={refresh} onEdit={onEdit} onModalChange={onModalChange} />;
    await act(async () => { root.render(strict ? <StrictMode>{panel}</StrictMode> : panel); });
  };
  const event = async (payload: unknown, handler = api.handlers.at(-1)!) => {
    await act(async () => { handler({ payload }); });
  };
  const drop = (paths = ['C:\\Tools\\one.exe'], x = 400, y = 250) => event({ type: 'drop', paths, position: { x, y } });
  const find = <T extends HTMLElement = HTMLElement>(testId: string) => container.querySelector<T>(`[data-testid="${testId}"]`)!;
  const click = async (element: HTMLElement) => { await act(async () => { element.click(); }); };
  const button = (text: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === text)!;
  const change = async (testId: string, value: string) => {
    await act(async () => {
      const element = find<HTMLInputElement | HTMLSelectElement>(testId);
      const prototype = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value);
      element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    });
  };

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('devicePixelRatio', 2);
    api.request.mockReset(); api.listen.mockReset(); api.handlers.length = 0; api.stops.length = 0;
    api.listen.mockImplementation(async (handler: (event: { payload: unknown }) => void) => {
      const stop = vi.fn(); api.handlers.push(handler); api.stops.push(stop); return stop;
    });
    notify.mockReset(); refresh.mockReset().mockResolvedValue(undefined); onEdit.mockReset(); onModalChange.mockReset();
    container = document.createElement('main'); container.className = 'settings-main'; document.body.append(container);
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({ left: 100, top: 50, right: 600, bottom: 450, width: 500, height: 400, x: 100, y: 50, toJSON() {} });
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {});
    root = createRoot(container); mounted = true;
  });
  afterEach(async () => {
    if (mounted) await act(async () => { root.unmount(); });
    container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  });

  it('uses physical coordinates at 200% scale, highlights the content area, then batch saves once', async () => {
    const items = [candidate('one'), candidate('two')];
    api.request.mockResolvedValueOnce(items).mockResolvedValueOnce(items.map(item => ({ key: item.key, status: 'added', entry: entryFor(item), reason: null })));
    await render();
    await event({ type: 'enter', paths: items.map(item => item.sourcePath), position: { x: 400, y: 250 } });
    expect(container.classList.contains('shortcut-drop-active')).toBe(true);
    expect(container.textContent).toContain('共 2 项');
    await drop(items.map(item => item.sourcePath));
    expect(api.request).toHaveBeenNthCalledWith(1, 'inspect_shortcut_drop', { paths: items.map(item => item.sourcePath) });
    expect(api.request).toHaveBeenNthCalledWith(2, 'add_shortcuts', { items: items.map(item => ({ key: item.key, input: item.input })) });
    expect(container.querySelectorAll('[data-drop-status="added"]')).toHaveLength(2);
    expect(container.classList.contains('shortcut-drop-active')).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(find('shortcut-drop-dialog')).toBeNull();
    await click(button('编辑'));
    expect(onEdit).toHaveBeenCalledWith({ id: 'custom:one', title: 'one', kind: 'file', target: items[0].sourcePath, aliases: [] });
  });

  it('ignores drops outside the right pane and clears hover on leaving', async () => {
    await render();
    await event({ type: 'enter', paths: ['one'], position: { x: 400, y: 250 } });
    await event({ type: 'over', position: { x: 50, y: 20 } });
    expect(container.classList.contains('shortcut-drop-active')).toBe(false);
    await drop(['one'], 50, 20);
    await event({ type: 'leave' });
    expect(api.request).not.toHaveBeenCalled();
  });

  it('rejects more than 100 paths before IPC and leaves an existing editor alone', async () => {
    await render();
    await drop(Array.from({ length: 101 }, (_, index) => String(index)));
    expect(container.textContent).toContain('一次最多拖入 100 项');
    expect(api.request).not.toHaveBeenCalled();
    await render([], true);
    await drop();
    expect(api.request).not.toHaveBeenCalled();
    expect(notify).toHaveBeenLastCalledWith('请先完成或取消当前编辑，再拖入新的入口。');
  });

  it('skips existing entries and locates them without changing original settings', async () => {
    const item = candidate('one', 'duplicate'); const existing = { ...entryFor(item), title: '旧名称', aliases: ['保留别名'], hidden: true };
    item.existingId = existing.id;
    api.request.mockResolvedValueOnce([item]);
    await render([existing]);
    const row = document.createElement('div'); row.dataset.entryId = existing.id; container.append(row);
    await drop();
    expect(api.request).toHaveBeenCalledTimes(1);
    expect(row.classList.contains('shortcut-entry-highlight')).toBe(true);
    expect(existing).toMatchObject({ title: '旧名称', aliases: ['保留别名'], hidden: true });
    expect(refresh).not.toHaveBeenCalled();
  });

  it('auto saves clear items and Escape only cancels pending confirmation', async () => {
    const ready = candidate('ready'); const pending = candidate('pending', 'confirm');
    api.request.mockResolvedValueOnce([ready, pending]).mockResolvedValueOnce([{ key: ready.key, status: 'added', entry: entryFor(ready), reason: null }]);
    await render();
    await drop([ready.sourcePath, pending.sourcePath]);
    expect(find('shortcut-drop-dialog')).not.toBeNull();
    expect(document.activeElement).toBe(find('drop-title'));
    const settingsEscape = vi.fn(); document.addEventListener('keydown', settingsEscape, true);
    try {
      const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      await act(async () => { document.activeElement!.dispatchEvent(escape); });
      expect(escape.defaultPrevented).toBe(true);
      expect(settingsEscape).not.toHaveBeenCalled();
    } finally { document.removeEventListener('keydown', settingsEscape, true); }
    expect(find('shortcut-drop-dialog')).toBeNull();
    expect(container.querySelector('[data-drop-key="ready"]')?.getAttribute('data-drop-status')).toBe('added');
    expect(container.querySelector('[data-drop-key="pending"]')?.getAttribute('data-drop-status')).toBe('cancelled');
    expect(onModalChange).toHaveBeenLastCalledWith(false);
  });

  it('edits uncertain targets and aliases and saves only checked items', async () => {
    const items = [candidate('first', 'confirm'), candidate('second', 'confirm')];
    api.request.mockResolvedValueOnce(items).mockResolvedValueOnce([{ key: 'first', status: 'added', entry: entryFor(items[0]), reason: null }]);
    await render(); await drop(items.map(item => item.sourcePath));
    await change('drop-title', '我的网址'); await change('drop-kind', 'url');
    await change('drop-target', 'https://example.com/'); await change('drop-aliases', '网站，常用, demo');
    await click(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1]);
    await click(find('drop-save'));
    expect(api.request).toHaveBeenLastCalledWith('add_shortcuts', { items: [{ key: 'first', input: {
      title: '我的网址', kind: 'url', target: 'https://example.com/', aliases: ['网站', '常用', 'demo'],
    } }] });
    expect(find('shortcut-drop-dialog')).not.toBeNull();
    expect(find<HTMLInputElement>('drop-title').value).toBe('second');
    await click(find('drop-cancel'));
    expect(container.querySelector('[data-drop-key="first"]')?.getAttribute('data-drop-status')).toBe('added');
    expect(container.querySelector('[data-drop-key="second"]')?.getAttribute('data-drop-status')).toBe('cancelled');
  });

  it('keeps a failed item editable and lets the user correct and retry it', async () => {
    const item = candidate('bad', 'confirm');
    api.request.mockResolvedValueOnce([item]).mockResolvedValueOnce([{ key: item.key, status: 'failed', entry: null, reason: '文件不存在' }])
      .mockResolvedValueOnce([{ key: item.key, status: 'added', entry: entryFor(item), reason: null }]);
    await render(); await drop(); await click(find('drop-save'));
    expect(find('shortcut-drop-dialog')?.textContent).toContain('文件不存在');
    await change('drop-target', 'C:\\Tools\\fixed.exe'); await click(find('drop-save'));
    expect(find('shortcut-drop-dialog')).toBeNull();
    expect(container.querySelector('[data-drop-status="added"]')).not.toBeNull();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('validates empty drafts without sending a save request', async () => {
    api.request.mockResolvedValueOnce([candidate('pending', 'confirm')]);
    await render(); await drop(); await change('drop-title', ' '); await click(find('drop-save'));
    expect(find('shortcut-drop-dialog')?.textContent).toContain('请填写名称');
    expect(api.request).toHaveBeenCalledTimes(1);
  });

  it('does not process a second drop while recognition is pending', async () => {
    const pending = deferred<ShortcutDropItem[]>(); api.request.mockReturnValueOnce(pending.promise);
    await render(); await drop(); await drop(['C:\\Other.exe']);
    expect(api.request).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('正在处理上一批入口，请稍后再拖入。');
    await act(async () => { pending.resolve([]); });
  });

  it('blocks new batches during review and traps Tab while a save is busy', async () => {
    const pending = deferred<unknown>();
    api.request.mockResolvedValueOnce([candidate('pending', 'confirm')]).mockReturnValueOnce(pending.promise);
    await render(); await drop(); await drop(['C:\\Other.exe']);
    expect(api.request).toHaveBeenCalledTimes(1);
    await click(find('drop-save'));
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    await act(async () => { find('shortcut-drop-dialog').dispatchEvent(tab); });
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(find('shortcut-drop-dialog'));
    await act(async () => { pending.resolve([{ key: 'pending', status: 'failed', entry: null, reason: '请重试' }]); });
  });

  it('turns a batch IPC failure into editable per-item failures', async () => {
    api.request.mockResolvedValueOnce([candidate('one'), candidate('two')]).mockRejectedValueOnce(new Error('保存失败'));
    await render(); await drop();
    expect(container.querySelectorAll('[data-drop-status="failed"]')).toHaveLength(2);
    expect(container.textContent).toContain('保存失败');
    await click(button('修改后添加'));
    expect(find('shortcut-drop-dialog')).not.toBeNull();
  });

  it('ignores late async results after unmount and disposes native listeners', async () => {
    const pending = deferred<ShortcutDropItem[]>(); api.request.mockReturnValueOnce(pending.promise);
    await render(); await drop();
    await act(async () => { root.unmount(); mounted = false; });
    await act(async () => { pending.resolve([candidate('late', 'confirm')]); });
    expect(api.request).toHaveBeenCalledTimes(1);
    expect(api.stops[0]).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
    expect(onModalChange).toHaveBeenLastCalledWith(false);
  });

  it('disposes StrictMode first listeners and handles each drop just once', async () => {
    api.request.mockResolvedValueOnce([]);
    await render([], false, true);
    expect(api.handlers).toHaveLength(2);
    expect(api.stops[0]).toHaveBeenCalledTimes(1);
    await event({ type: 'drop', paths: ['one'], position: { x: 400, y: 250 } }, api.handlers[0]);
    expect(api.request).not.toHaveBeenCalled();
    await drop();
    expect(api.request).toHaveBeenCalledTimes(1);
  });
});
