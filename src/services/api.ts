import { Channel, convertFileSrc, invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { Bootstrap, Entry, FileSearchResponse, IndexStatus, Preferences, SearchResponse } from '../types';
import { imageDataUrl } from './icon-source';

export const desktop = isTauri();
const previewEntries: Entry[] = [
  ...[
    ['wechat', '微信', ['wx', 'weixin']], ['chrome', 'Google Chrome', ['chrome', 'google']],
    ['code', 'Visual Studio Code', ['vscode', 'code']], ['files', '文件资源管理器', ['files', 'wenjian', 'wj']],
  ].map(([id, title, aliases]): Entry => ({
    id: `preview:${id}`, title: title as string, subtitle: '浏览器预览示例 · 请使用桌面版打开本机应用',
    kind: 'app', source: 'preview', target: { type: 'shell', path: '' }, aliases: aliases as string[], hidden: false, icon: null,
  })),
];
const defaultPrefs: Preferences = { hotkey: 'Alt+Space', theme: 'system', skin: 'classic', accentColor: '#695CDB', hideOnBlur: true, autostart: false, pinyin: true, fileSearchEnabled: false, screen: 'mouse' };
let previewPrefs = defaultPrefs;
let previewRecent: string[] = [];
let previewSearchSession = 0;
try {
  previewPrefs = { ...defaultPrefs, ...JSON.parse(localStorage.getItem('qtools.preview.preferences') || '{}') };
  const history: unknown = JSON.parse(localStorage.getItem('qtools.preview.history') || '[]');
  if (Array.isArray(history)) previewRecent = history.filter((id): id is string => typeof id === 'string');
} catch { /* A blocked or invalid browser store should not prevent previewing. */ }
const previewStatus: IndexStatus = { scanning: false, count: previewEntries.length, updatedAt: null, error: null, shortcutError: null };
const callbacks = new Map<string, Set<(payload: unknown) => void>>();
function previewEmit(event: string, payload: unknown) { callbacks.get(event)?.forEach(callback => callback(payload)); }
function store(key: string, value: unknown) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Preview storage is optional. */ } }

export function searchFilesChannel(callback: (response: FileSearchResponse) => void) {
  return desktop ? new Channel<FileSearchResponse>(callback) : { onmessage: callback };
}

export async function request<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  if (desktop) return invoke<T>(command, args);
  let result: unknown;
  switch (command) {
    case 'bootstrap': result = { preferences: previewPrefs, status: previewStatus, version: '0.2.0-preview' } satisfies Bootstrap; break;
    case 'list_plugins': case 'list_plugin_repositories': result = []; break;
    case 'list_plugin_sources': result = {}; break;
    case 'match_plugin_context': result = []; break;
    case 'start_search_session': result = ++previewSearchSession; break;
    case 'cancel_search': result = null; break;
    case 'query_plugin_search': result = { sessionId: args.sessionId, requestId: args.requestId, results: [] }; break;
    case 'inspect_plugin': case 'install_plugin': case 'set_plugin_enabled': case 'set_plugin_permissions':
    case 'uninstall_plugin': case 'start_plugin_session': case 'plugin_session_ready': case 'plugin_request':
    case 'refresh_plugin_repository': case 'remove_plugin_repository': case 'inspect_repository_plugin':
    case 'install_repository_plugin': case 'cancel_plugin_repository_task':
    case 'end_plugin_session': throw new Error('插件安装与运行需要在 Qtools 桌面版中使用。');
    case 'search': {
      const query = String(args.query || '').trim().toLowerCase();
      const items = query ? previewEntries.filter(entry => !entry.hidden && [entry.title, ...entry.aliases].some(name => name.toLowerCase().includes(query)))
        : previewRecent.map(id => previewEntries.find(entry => entry.id === id)).filter((entry): entry is Entry => Boolean(entry && !entry.hidden));
      result = { requestId: args.requestId, items: args.commandsOnly ? [] : items, files: [], filesPending: false, fileSearchStatus: previewPrefs.fileSearchEnabled
        ? { state: 'unsupported', message: '文件搜索目前仅支持 Windows 桌面版。' }
        : { state: 'disabled', message: null }, status: previewStatus } as SearchResponse;
      break;
    }
    case 'check_everything':
      result = { state: 'unsupported', message: 'Everything 检测需要 Windows 桌面版。' };
      break;
    case 'open_everything_download':
      window.open('https://www.voidtools.com/downloads/', '_blank', 'noopener,noreferrer');
      result = null; break;
    case 'execute_entry': throw new Error('浏览器预览无法打开本机应用，请使用 Qtools 桌面版。');
    case 'list_entries': result = previewEntries; break;
    case 'save_preferences':
      previewPrefs = args.preferences as Preferences; store('qtools.preview.preferences', previewPrefs);
      previewEmit('preferences-changed', previewPrefs); result = previewPrefs; break;
    case 'clear_history': previewRecent = []; store('qtools.preview.history', []); previewEmit('entries-changed', null); result = null; break;
    case 'set_entry_state': {
      const entry = previewEntries.find(item => item.id === args.id);
      if (entry) { entry.hidden = Boolean(args.hidden); entry.aliases = args.aliases as string[]; }
      previewEmit('entries-changed', null); result = null; break;
    }
    case 'show_main': case 'hide_main': case 'resize_main': result = null; break;
    case 'refresh_index': throw new Error('应用索引需要在桌面版中刷新。');
    default: throw new Error('此系统操作需要在 Qtools 桌面版中使用。');
  }
  return result as T;
}

export async function subscribe<T>(event: string, callback: (payload: T) => void): Promise<() => void> {
  if (desktop) return listen<T>(event, message => callback(message.payload), {
    target: { kind: 'WebviewWindow', label: getCurrentWindow().label },
  });
  const wrapped = (payload: unknown) => callback(payload as T);
  if (!callbacks.has(event)) callbacks.set(event, new Set());
  callbacks.get(event)!.add(wrapped);
  return () => { callbacks.get(event)?.delete(wrapped); };
}

export const iconUrl = (path: string) => imageDataUrl(path) || (desktop ? convertFileSrc(path) : path);
export const errorText = (error: unknown) => error instanceof Error ? error.message
  : error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' ? error.message : String(error);
