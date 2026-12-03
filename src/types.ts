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
  kind: 'app' | 'tool' | 'file' | 'directory' | 'url';
  source: string;
  target: { type: 'tool'; id: ToolId } | { type: 'shell'; path: string } | { type: 'url'; url: string };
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
export interface ToolAttachment { id: ToolId; draft: string }

export const toolInfo: Record<ToolId, { title: string; description: string }> = {
  json: { title: 'JSON 格式化', description: '格式化、压缩与校验 JSON' },
  time: { title: '时间戳转换', description: '秒、毫秒与日期时间互转' },
  calc: { title: '计算器', description: '支持小数、括号与四则运算' },
};
export function isToolId(value: unknown): value is ToolId {
  return value === 'json' || value === 'time' || value === 'calc';
}
