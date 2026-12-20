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
  kind: 'app' | 'file' | 'directory' | 'url' | 'plugin' | string;
  source: string;
  target: { type: 'shell'; path: string } | { type: 'url'; url: string }
    | { type: 'plugin'; pluginId: string; commandId: string; mode?: PluginCommandMode }
    | { type: 'pluginSearch'; entryId: string; sessionId: number; requestId: number }
    | { type: 'pluginSearchCompletion'; completion: string };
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
  fileSearchEnabled: boolean;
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
  nativeWindowShadow?: boolean;
  mainWindowSizeSaved?: boolean;
}
export interface UpdateStatus {
  state: 'idle' | 'checking' | 'available' | 'downloading' | 'verifying' | 'ready' | 'preparing' | 'applying' | 'completed' | 'cancelled' | 'failed' | 'recovery-required' | string;
  currentVersion: string;
  availableVersion?: string | null;
  notes?: string | null;
  bytes?: number | null;
  downloadedBytes?: number | null;
  error?: string | null;
  checkedAt?: number | null;
  ignoredVersion?: string | null;
  distribution?: 'nsis' | 'portable' | 'unknown' | string;
}
export interface DevStatus {
  isolated?: boolean;
  sessionId: string | null;
  projectRoot: string | null;
  profileRoot: string | null;
  pluginId?: string | null;
  sourcePluginId?: string | null;
  generation: number;
  state: string;
  manifest?: PluginManifest | null;
  activeView?: { viewId: string; pluginSessionId: string; generation: number; windowLabel: string } | null;
  viewReady: boolean;
  runtimeReady: boolean;
  capabilities: string[];
  lastError?: string | null;
  error?: string | null;
}
export interface DevLog { cursor: number; time: number; source: string; level: string; message: string; generation: number }
export type DevProjectTemplate = 'ui' | 'react' | 'vue' | 'node' | 'hybrid';
export interface DevProject {
  id: string;
  projectRoot: string;
  pluginId: string;
  sourcePluginId?: string;
  name: string;
  version: string;
  mode: 'static' | 'server' | 'node';
  developmentEntry: string | null;
  manifest: PluginManifest;
  running: boolean;
  lastError?: string | null;
  updatedAt: number;
}
export interface PluginDevelopmentLaunch {
  projectId: string;
  projectRoot: string;
  pluginId?: string;
  sourcePluginId?: string;
  mode: 'static' | 'server' | 'node';
  entry: string | null;
  activeView?: { viewId: string; pluginSessionId: string; generation: number; windowLabel: string } | null;
}
export interface FileSearchStatus { state: 'idle' | 'ready' | 'indexing' | 'ipc-unavailable' | 'unavailable' | 'unsupported' | 'error' | 'disabled'; message: string | null }
export interface SearchResponse { requestId: number; items: Entry[]; files: Entry[]; filesPending: boolean; fileSearchStatus: FileSearchStatus; status: IndexStatus }
export interface FileSearchResponse { sessionId: number; requestId: number; files: Entry[]; fileSearchStatus: FileSearchStatus }
export interface PluginSearchResponse {
  sessionId: number; requestId: number;
  results: { entryId?: string; completion?: string; title: string; subtitle: string }[];
}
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
export type PluginPermissionId = 'context.text' | 'context.image' | 'context.files.selected' | 'context.paths.selected' | 'clipboard.readText'
  | 'clipboard.readImage' | 'clipboard.writeText' | 'clipboard.writeImage' | 'storage' | 'ui.notify' | 'ui.dialog' | 'context.files.save' | 'notifications.system' | 'ui.resize' | 'shell.openUrl'
  | 'network.request' | 'network.private' | 'credentials.use' | 'fs.read' | 'fs.write' | 'fs.delete' | 'fs.watch' | 'fs.network' | 'process.execute'
  | 'system.theme' | 'system.paths' | 'system.apps';
export interface PluginPermission { id: PluginPermissionId; reason: string }
export interface PluginAcceptedContext {
  textMimeTypes?: string[]; fileExtensions?: string[]; image?: boolean;
  directory?: boolean; multiple?: boolean; maxItems?: number; patterns?: string[];
}
export type PluginCommandMode = 'view' | 'action' | 'background';
export interface PluginCommand { internal?: boolean; id: string; title: string; description?: string; keywords: string[]; accepts?: PluginAcceptedContext; mode?: PluginCommandMode }
export interface PluginDataCompatibility { version: number; compatibleVersions?: number[] }
export type PluginWindowFrame = 'host' | 'custom';
export interface PluginWindowOptions {
  frame?: PluginWindowFrame; width?: number; height?: number; minWidth?: number; minHeight?: number;
  maxWidth?: number; maxHeight?: number; resizable?: boolean; maximizable?: boolean;
  transparent?: boolean; shadow?: boolean; position?: 'center' | 'remember';
}
export interface PluginWindowState {
  mode: 'embedded' | 'detached'; frame: PluginWindowFrame;
  width: number; height: number; x: number; y: number; scaleFactor: number;
  minimized: boolean; maximized: boolean; alwaysOnTop: boolean;
  resizable: boolean; maximizable: boolean; transparent: boolean; shadow: boolean;
}
export interface PluginManifest {
  manifestVersion: 1 | 2 | 3; id: string; version: string; name: string; description?: string; publisher?: string;
  engines: { qtools: string; node?: string }; entry?: string; backend?: string; lifecycle?: 'on-demand' | 'persistent';
  icon?: string; contributes: { commands: PluginCommand[]; searchProviders?: { id: string; title: string; keywords?: string[]; patterns?: string[] }[] }; permissions?: PluginPermission[]; capabilities?: PluginPermission[];
  data?: PluginDataCompatibility;
  window?: PluginWindowOptions;
}
export interface PluginDescriptor {
  id: string; version: string; name: string; description: string; publisher: string; commands: PluginCommand[];
  icon?: string | null;
  permissions: PluginPermission[]; grantedPermissions: string[]; enabled: boolean; packageHash: string;
  manifestVersion?: 1 | 2 | 3;
  backend?: string; lifecycle?: 'on-demand' | 'persistent'; capabilities?: PluginPermission[];
  data?: PluginDataCompatibility;
}
export interface PluginTextContext { kind: 'text'; source: 'clipboard' | 'paste' | 'file'; mimeType: string; text: string }
export interface PluginImageContextInput { kind: 'image'; source: 'clipboard' | 'paste' | 'file'; name: string; mimeType: string; data: string }
export interface PluginFilesContextInput { kind: 'files'; source: 'file'; dropId: string }
export type PluginContextInput = PluginTextContext | PluginImageContextInput | PluginFilesContextInput;
export type PluginContextResource =
  | { ref: string; name: string; size: number; mimeType: string }
  | { kind: 'directory'; name: string; path: string; size: null };
export interface PluginResourceContext { kind: 'files' | 'image'; source: 'file' | 'clipboard' | 'paste'; items: PluginContextResource[] }
export type PluginContext = PluginTextContext | PluginResourceContext;
export interface PluginGrantSpec {
  permission: string; scope: Record<string, unknown>; lifetime: 'once' | 'session' | 'persistent'; expiresAt?: number;
}
export interface PluginGrant extends PluginGrantSpec {
  grantId: string; pluginId: string; packageHash: string; sessionId?: string | null; createdAt: number; revision: number;
}
export interface PluginDiagnostic {
  capabilityMode?: 'unrestricted';
  capabilities?: { permission: string; declared: boolean; count: number; lastUsedAt: number; lastResult: string }[];
  tasks?: { taskId?: string; id?: string; method?: string; state?: string; startedAt?: number }[];
  audit?: { time?: number; timestamp?: number; method?: string; permission?: string; declared?: boolean; code?: string; durationMs?: number; kind?: string; source?: 'ui' | 'node' }[];
  runtime?: { time: number; sessionId: string; kind: string; metadata: Record<string, string | number> }[];
  [key: string]: unknown;
}
export interface PluginRuntimeStatus {
  pluginId: string; status: 'starting' | 'running' | 'stopped' | 'crashed'; pid?: number | null;
  lastError?: string | null; startedAt?: number | null;
}
export interface PluginRuntimeFile { path: string; content: string }
export interface PluginRuntimeBundle { manifest: PluginManifest; packageHash?: string; icon?: string | null; entryHtml: string; files: PluginRuntimeFile[] }
export interface PluginActivation {
  sessionId: string; activationId?: string; commandId: string; invocation: 'search' | 'superPanel' | 'shortcut'; query: string; context: PluginContext | null;
  theme: string; accentColor: string;
}
export interface PluginLaunch { activation: PluginActivation; runtime: PluginRuntimeBundle; runtimeUrl: string; grantedPermissions: string[]; viewState?: unknown; development?: PluginDevelopmentLaunch }
export interface InspectedPlugin {
  manifest: PluginManifest; packageHash: string; compressedBytes: number; unpackedBytes: number;
  existing?: { version: string; packageHash: string; grantedPermissions: string[] };
}
export interface PluginRepository {
  url: string; platform: 'gitee' | 'github'; owner: string; name: string;
}
export interface RepositoryCandidate {
  manifest: PluginManifest; packageHash: string; compressedBytes: number; downloadUrl: string;
  releaseUrl: string; releaseTag: string; releaseNotes: string; fingerprint: string;
  checksumVerified: boolean; compatible: boolean; icon?: string | null;
}
export interface RepositorySnapshot {
  repository: PluginRepository; plugins: RepositoryCandidate[]; checkedAt: number | null;
  warnings: string[]; lastError: string | null;
}
export interface RepositoryInspection {
  inspected: InspectedPlugin; repositoryUrl: string; previousSource: string | null;
  requiresSourceConfirmation: boolean; checksumVerified: boolean; releaseUrl: string; releaseNotes: string;
}
export interface RepositoryProgress {
  jobId: string; message: string; received: number; total: number | null;
}
