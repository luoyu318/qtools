// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileSearchResponse, SearchResponse } from '../types';

const tauri = vi.hoisted(() => ({ desktop: false, invoke: vi.fn(), channels: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => tauri.desktop,
  invoke: tauri.invoke,
  convertFileSrc: (path: string) => path,
  Channel: class {
    constructor(public onmessage: (response: FileSearchResponse) => void) { tauri.channels(this); }
  },
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));

describe('search API transport', () => {
  beforeEach(() => {
    vi.resetModules();
    tauri.desktop = false;
    tauri.invoke.mockReset();
    tauri.channels.mockReset();
    localStorage.clear();
  });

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
