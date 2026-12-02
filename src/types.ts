export type ToolId = 'json' | 'time' | 'calc';
export type Theme = 'light' | 'dark' | 'system';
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
