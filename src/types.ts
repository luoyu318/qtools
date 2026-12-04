export type ToolId = 'json' | 'time' | 'calc';
export type Theme = 'light' | 'dark' | 'system';
export const themeSkins = [
  { id: 'classic', name: '经典', description: '清爽中性色', colors: ['#ffffff', '#f3f4f8', '#695cdb'] },
  { id: 'ocean', name: '海盐蓝', description: '清凉蓝灰', colors: ['#ffffff', '#edf4fb', '#3478c8'] },
  { id: 'forest', name: '森野绿', description: '柔和自然', colors: ['#ffffff', '#eef5ef', '#38845c'] },
  { id: 'sunset', name: '暖霞', description: '温暖柔和', colors: ['#ffffff', '#fbf1ed', '#c85d4a'] },
] as const;
export type ThemeSkin = (typeof themeSkins)[number]['id'];
export const accentColors = [
  { name: '紫罗兰', value: '#695CDB' },
  { name: '海盐蓝', value: '#3478C8' },
  { name: '青绿', value: '#16866F' },
  { name: '暖橙', value: '#D97732' },
  { name: '玫瑰', value: '#D34F72' },
  { name: '石墨', value: '#596579' },
] as const;
export interface Entry {
  id: string;
  title: string;
  subtitle: string;
  kind: 'app' | 'tool' | 'file' | 'directory' | 'url' | 'plugin' | string;
  source: string;
  target: { type: 'tool'; id: ToolId } | { type: 'shell'; path: string } | { type: 'url'; url: string }
    | { type: 'plugin'; pluginId: string; commandId: string };
  icon: string | null;
  aliases: string[];
  hidden: boolean;
}
export interface Preferences {
  hotkey: string;
  theme: Theme;
  skin: ThemeSkin;
  accentColor: string;
  hideOnBlur: boolean;
  autostart: boolean;
  pinyin: boolean;
  screen: 'mouse' | 'last';
}
export interface IndexStatus {
  scanning: boolean;
  count: number;
  updatedAt: number | null;
  error: string | null;
  shortcutError: string | null;
}
export interface Bootstrap {
  preferences: Preferences;
  status: IndexStatus;
  version: string;
}
export interface SearchResponse { requestId: number; items: Entry[]; status: IndexStatus }
export interface ShortcutInput { id?: string; title: string; kind: 'file' | 'directory' | 'url'; target: string; aliases: string[] }
export interface ShortcutDropItem {
  key: string;
  sourcePath: string;
  input: ShortcutInput;
  status: 'ready' | 'confirm' | 'duplicate' | 'invalid';
  reason: string | null;
  existingId: string | null;
}
export interface ShortcutDropResult {
  key: string;
  status: 'added' | 'duplicate' | 'failed';
  entry: Entry | null;
  reason: string | null;
}
export interface ToolAttachment { id: ToolId; draft: string }

export type PluginPermissionId = 'context.text' | 'context.image' | 'context.files.selected' | 'clipboard.readText'
  | 'clipboard.readImage' | 'storage' | 'ui.notify' | 'shell.openUrl';
export interface PluginPermission { id: PluginPermissionId; reason: string }
export interface PluginAcceptedContext { textMimeTypes?: string[]; fileExtensions?: string[]; image?: boolean }
export interface PluginCommand { id: string; title: string; description?: string; keywords: string[]; accepts?: PluginAcceptedContext }
export interface PluginManifest {
  manifestVersion: 1; id: string; version: string; name: string; description?: string; publisher?: string;
  engines: { qtools: string }; entry: string; icon?: string; contributes: { commands: PluginCommand[] }; permissions?: PluginPermission[];
}
export interface PluginDescriptor {
  id: string; version: string; name: string; description: string; publisher: string; commands: PluginCommand[];
  permissions: PluginPermission[]; grantedPermissions: string[]; enabled: boolean; packageHash: string;
}
export interface PluginTextContext { kind: 'text'; source: 'clipboard' | 'paste' | 'file'; mimeType: string; text: string }
export interface PluginRuntimeFile { path: string; content: string }
export interface PluginRuntimeBundle { manifest: PluginManifest; entryHtml: string; files: PluginRuntimeFile[] }
export interface PluginActivation {
  sessionId: string; commandId: string; invocation: 'search' | 'superPanel'; query: string; context: PluginTextContext | null;
  theme: string; accentColor: string;
}
export interface PluginLaunch { activation: PluginActivation; runtime: PluginRuntimeBundle; runtimeUrl: string; grantedPermissions: string[]; viewState?: unknown }
export interface InspectedPlugin { manifest: PluginManifest; packageHash: string; compressedBytes: number; unpackedBytes: number }

export const toolInfo: Record<ToolId, { title: string; description: string }> = {
  json: { title: 'JSON 格式化', description: '格式化、压缩与校验 JSON' },
  time: { title: '时间戳转换', description: '秒、毫秒与日期时间互转' },
  calc: { title: '计算器', description: '支持小数、括号与四则运算' },
};
export function isToolId(value: unknown): value is ToolId {
  return value === 'json' || value === 'time' || value === 'calc';
}
