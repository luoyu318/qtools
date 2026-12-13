// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileSearchResponse, SearchResponse } from '../types';

const tauri = vi.hoisted(() => ({ desktop: false, invoke: vi.fn(), channels: vi.fn(), listen: vi.fn(), windowLabel: 'main' }));
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => tauri.desktop,
  invoke: tauri.invoke,
  convertFileSrc: (path: string) => path,
  Channel: class {
    constructor(public onmessage: (response: FileSearchResponse) => void) { tauri.channels(this); }
  },
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: tauri.listen }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ label: tauri.windowLabel }) }));

beforeEach(() => {
  vi.resetModules();
  tauri.desktop = false;
  tauri.windowLabel = 'main';
  tauri.invoke.mockReset();
  tauri.channels.mockReset();
  tauri.listen.mockReset();
  localStorage.clear();
});

describe('search API transport', () => {
  it('passes a native Channel through the desktop search invocation', async () => {
    tauri.desktop = true;
    const { request, searchFilesChannel } = await import('./api');
    const callback = vi.fn();
    const onFiles = searchFilesChannel(callback);
    const args = { query: 'hosts', sessionId: 3, requestId: 7, onFiles };
    await request('search', args);
    expect(tauri.channels).toHaveBeenCalledExactlyOnceWith(onFiles);
    expect(tauri.invoke).toHaveBeenCalledExactlyOnceWith('search', args);
    const response: FileSearchResponse = { sessionId: 3, requestId: 7, files: [], fileSearchStatus: { state: 'ready', message: null } };
    onFiles.onmessage(response);
    expect(callback).toHaveBeenCalledExactlyOnceWith(response);
  });

  it('supports preview sessions without registering native callbacks or leaving files pending', async () => {
    const { request, searchFilesChannel } = await import('./api');
    const first = await request<number>('start_search_session');
    const second = await request<number>('start_search_session');
    expect(second).toBeGreaterThan(first);
    const onFiles = searchFilesChannel(vi.fn());
    const response = await request<SearchResponse>('search', { query: 'Chrome', sessionId: second, requestId: 1, onFiles });
    expect(response.items.map(entry => entry.title)).toEqual(['Google Chrome']);
    expect(response.files).toEqual([]);
    expect(response.filesPending).toBe(false);
    await expect(request('cancel_search', { sessionId: first, requestId: 1 })).resolves.toBeNull();
    expect(tauri.channels).not.toHaveBeenCalled();
    expect(tauri.invoke).not.toHaveBeenCalled();
  });
});

describe('event API transport', () => {
  it('delivers business events to their owner while broadcasting untargeted events to every window', async () => {
    tauri.desktop = true;
    const registrations: { event: string; listener: (message: { payload: unknown }) => void; target: { kind: string; label?: string }; stopped: boolean }[] = [];
    tauri.listen.mockImplementation(async (event: string, listener: (message: { payload: unknown }) => void, options?: { target?: { kind: string; label?: string } }) => {
      const registration = { event, listener, target: options?.target ?? { kind: 'Any' }, stopped: false };
      registrations.push(registration);
      return () => { registration.stopped = true; };
    });
    const emit = (event: string, payload: unknown, target?: string) => {
      registrations.filter(registration => !registration.stopped && registration.event === event
        && (!target || registration.target.kind === 'Any' || registration.target.label === target))
        .forEach(registration => registration.listener({ payload }));
    };
    const { subscribe } = await import('./api');
    const main = vi.fn();
    const detached = vi.fn();
    const stopMain = await subscribe('dev-command-launch', main);
    tauri.windowLabel = 'plugin-independent';
    const stopDetached = await subscribe('dev-command-launch', detached);

    const reload = { launch: { activation: { sessionId: 'reloaded-session' } } };
    emit('dev-command-launch', reload, 'plugin-independent');
    expect(main).not.toHaveBeenCalled();
    expect(detached).toHaveBeenCalledExactlyOnceWith(reload);

    const open = { launch: { activation: { sessionId: 'main-session' } } };
    emit('dev-command-launch', open, 'main');
    expect(main).toHaveBeenCalledExactlyOnceWith(open);
    expect(detached).toHaveBeenCalledOnce();

    emit('dev-command-launch', 'broadcast');
    expect(main).toHaveBeenLastCalledWith('broadcast');
    expect(detached).toHaveBeenLastCalledWith('broadcast');
    stopMain(); stopDetached();
    emit('dev-command-launch', 'disposed');
    expect(main).toHaveBeenCalledTimes(2);
    expect(detached).toHaveBeenCalledTimes(2);
  });

  it.each([
    { source: 'window', kinds: ['Window', 'WebviewWindow'], events: ['tauri://move', 'tauri://resize', 'tauri://focus', 'tauri://blur', 'tauri://scale-change'] },
    { source: 'webview', kinds: ['Webview', 'WebviewWindow'], events: ['tauri://drag-enter', 'tauri://drag-over', 'tauri://drag-leave', 'tauri://drag-drop'] },
  ])('preserves native $source events without receiving another window events', async ({ kinds, events }) => {
    tauri.desktop = true;
    const registrations: { event: string; listener: (message: { payload: unknown }) => void; target: { kind: string; label?: string } }[] = [];
    tauri.listen.mockImplementation(async (event: string, listener: (message: { payload: unknown }) => void, options?: { target?: { kind: string; label?: string } }) => {
      registrations.push({ event, listener, target: options?.target ?? { kind: 'Any' } });
      return () => {};
    });
    const { subscribe } = await import('./api');
    const listener = vi.fn();
    for (const event of events) await subscribe(event, listener);
    const emitNative = (event: string, label: string) => {
      registrations.filter(registration => registration.event === event && (registration.target.kind === 'Any'
        || (kinds.includes(registration.target.kind) && registration.target.label === label)))
        .forEach(registration => registration.listener({ payload: { event } }));
    };
    for (const event of events) emitNative(event, 'plugin-another');
    expect(listener).not.toHaveBeenCalled();
    for (const event of events) emitNative(event, 'main');
    expect(listener.mock.calls.map(([payload]) => payload.event)).toEqual(events);
  });

  it('retains preview subscriptions without invoking the native event transport', async () => {
    const { request, subscribe } = await import('./api');
    const listener = vi.fn();
    const stop = await subscribe('preferences-changed', listener);
    const preferences = { theme: 'dark' };
    await request('save_preferences', { preferences });
    expect(listener).toHaveBeenCalledExactlyOnceWith(preferences);
    stop();
    await request('save_preferences', { preferences: { theme: 'light' } });
    expect(listener).toHaveBeenCalledOnce();
    expect(tauri.listen).not.toHaveBeenCalled();
  });
});
