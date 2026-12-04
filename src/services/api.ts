import { convertFileSrc, invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { Bootstrap, Entry, IndexStatus, Preferences, SearchResponse } from '../types';
import { toolInfo } from '../types';

export const desktop = isTauri();
const previewEntries: Entry[] = [
  ...Object.entries(toolInfo).map(([id, info]): Entry => ({
    id: `tool:${id}`, title: info.title, subtitle: info.description, kind: 'tool', source: 'builtin',
    target: { type: 'tool', id: id as keyof typeof toolInfo }, aliases: [id], hidden: false, icon: null,
  })),
  ...[
    ['wechat', '微信', ['wx', 'weixin']], ['chrome', 'Google Chrome', ['chrome', 'google']],
    ['code', 'Visual Studio Code', ['vscode', 'code']], ['files', '文件资源管理器', ['files', 'wenjian', 'wj']],
  ].map(([id, title, aliases]): Entry => ({
    id: `preview:${id}`, title: title as string, subtitle: '浏览器预览示例 · 请使用桌面版打开本机应用',
    kind: 'app', source: 'preview', target: { type: 'shell', path: '' }, aliases: aliases as string[], hidden: false, icon: null,
  })),
];
const defaultPrefs: Preferences = { hotkey: 'Alt+Space', theme: 'system', skin: 'classic', accentColor: '#695CDB', hideOnBlur: true, autostart: false, pinyin: true, screen: 'mouse' };
let previewPrefs = defaultPrefs;
let previewRecent: string[] = [];
try {
  previewPrefs = { ...defaultPrefs, ...JSON.parse(localStorage.getItem('qtools.preview.preferences') || '{}') };
  const history: unknown = JSON.parse(localStorage.getItem('qtools.preview.history') || '[]');
  if (Array.isArray(history)) previewRecent = history.filter((id): id is string => typeof id === 'string');
} catch { /* A blocked or invalid browser store should not prevent previewing. */ }
const previewStatus: IndexStatus = { scanning: false, count: 4, updatedAt: null, error: null, shortcutError: null };
const callbacks = new Map<string, Set<(payload: unknown) => void>>();
function previewEmit(event: string, payload: unknown) { callbacks.get(event)?.forEach(callback => callback(payload)); }
function store(key: string, value: unknown) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Preview storage is optional. */ } }

export async function request<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  if (desktop) return invoke<T>(command, args);
  let result: unknown;
  switch (command) {
    case 'bootstrap': result = { preferences: previewPrefs, status: previewStatus, version: '0.2.0-preview' } satisfies Bootstrap; break;
    case 'read_clipboard': result = null; break;
    case 'list_plugins': result = []; break;
    case 'match_plugin_context': result = []; break;
    case 'inspect_plugin': case 'install_plugin': case 'set_plugin_enabled': case 'set_plugin_permissions':
    case 'uninstall_plugin': case 'start_plugin_session': case 'plugin_session_ready': case 'plugin_request':
    case 'end_plugin_session': throw new Error('插件安装与运行需要在 Qtools 桌面版中使用。');
    case 'search': {
      const query = String(args.query || '').trim().toLowerCase();
      const items = query ? previewEntries.filter(entry => !entry.hidden && [entry.title, ...entry.aliases].some(name => name.toLowerCase().includes(query)))
        : previewRecent.map(id => previewEntries.find(entry => entry.id === id)).filter((entry): entry is Entry => Boolean(entry && !entry.hidden)).slice(0, 5);
      result = { requestId: args.requestId, items, status: previewStatus } as SearchResponse;
      break;
    }
    case 'record_tool_use':
      previewRecent = [`tool:${args.id}`, ...previewRecent.filter(id => id !== `tool:${args.id}`)].slice(0, 5);
      store('qtools.preview.history', previewRecent); result = null; break;
    case 'execute_entry': throw new Error('浏览器预览无法打开本机应用，请使用 Qtools 桌面版。');
    case 'list_entries': result = previewEntries; break;
    case 'save_preferences':
      previewPrefs = args.preferences as Preferences; store('qtools.preview.preferences', previewPrefs);
      previewEmit('preferences-changed', previewPrefs); result = previewPrefs; break;
    case 'get_draft': result = localStorage.getItem(`qtools.preview.draft.${args.id}`); break;
    case 'save_draft': localStorage.setItem(`qtools.preview.draft.${args.id}`, String(args.draft)); result = null; break;
    case 'clear_history': previewRecent = []; store('qtools.preview.history', []); previewEmit('entries-changed', null); result = null; break;
    case 'set_entry_state': {
      const entry = previewEntries.find(item => item.id === args.id);
      if (entry) { entry.hidden = Boolean(args.hidden); entry.aliases = args.aliases as string[]; }
      previewEmit('entries-changed', null); result = null; break;
    }
    case 'show_main': case 'hide_main': case 'resize_main': case 'set_tool_active': case 'tool_ready': case 'complete_attach': result = null; break;
    case 'refresh_index': throw new Error('应用索引需要在桌面版中刷新。');
    case 'detach_tool': case 'attach_tool': throw new Error('原生独立窗口需要在桌面版中使用。');
    default: throw new Error('此系统操作需要在 Qtools 桌面版中使用。');
  }
  return result as T;
}

export async function subscribe<T>(event: string, callback: (payload: T) => void): Promise<() => void> {
  if (desktop) return listen<T>(event, message => callback(message.payload));
  const wrapped = (payload: unknown) => callback(payload as T);
  if (!callbacks.has(event)) callbacks.set(event, new Set());
  callbacks.get(event)!.add(wrapped);
  return () => { callbacks.get(event)?.delete(wrapped); };
}

export const iconUrl = (path: string) => desktop ? convertFileSrc(path) : path;
export const errorText = (error: unknown) => error instanceof Error ? error.message
  : error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' ? error.message : String(error);
