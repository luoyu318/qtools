export type Protocol = 'qtools.plugin/1' | 'qtools.plugin/2' | 'qtools.plugin/3';
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type PermissionId = 'context.text' | 'context.image' | 'context.files.selected' | 'context.paths.selected' | 'storage'
  | 'clipboard.readText' | 'clipboard.writeText' | 'clipboard.readImage' | 'clipboard.writeImage'
  | 'ui.notify' | 'ui.dialog' | 'context.files.save' | 'notifications.system' | 'ui.resize' | 'shell.openUrl' | 'network.request' | 'network.private'
  | 'credentials.use' | 'system.theme' | 'system.paths' | 'system.apps' | 'fs.read' | 'fs.write' | 'fs.delete' | 'fs.watch' | 'fs.network' | 'process.execute';
/** @deprecated Legacy compatibility metadata; it does not create or enforce authorization. */
export type Lifetime = 'once' | 'session' | 'persistent';
export interface Permission { id: PermissionId; reason: string }
export interface Command { /** Internal auxiliary detached view, omitted from launcher. Requires updated host. */ internal?: boolean; openMode?: OpenMode; id: string; title: string; description?: string; keywords: string[]; /** Optional v3 mode; defaults to view. */ mode?: 'view' | 'action' | 'background'; accepts?: { textMimeTypes?: string[]; fileExtensions?: string[]; image?: boolean; directory?: boolean; multiple?: boolean; maxItems?: number; patterns?: string[] } }
export interface SearchProviderContribution { id: string; title: string; keywords?: string[]; patterns?: string[] }
export interface DataCompatibility { version: number; compatibleVersions?: number[] }
/** Independent-window configuration; requires a UI entry and Qtools >=0.4.2. Dimensions are logical pixels. */
export type OpenMode = 'embedded' | 'detached';
export type Backdrop = 'none' | 'blur' | 'acrylic' | 'mica';
export type Shape = ({ type: 'rect' | 'ellipse' } | { type: 'roundedRect'; radius: number } | { type: 'polygon'; points: { x: number; y: number }[] }) & { unit?: 'px' | 'ratio' };
export type HitTest = { mode: 'normal' | 'passthrough' } | { mode: 'regions'; regions: (Shape & Partial<{ x: number; y: number; width: number; height: number }>)[] };
export type TrayAction = { type: 'show' | 'command'; commandId: string } | { type: 'event'; id?: string };
export type TrayItem = { type: 'separator' } | (TrayAction & { id: string; label: string; enabled?: boolean; checked?: boolean });
export interface TrayConfig {
  icon?: string; tooltip?: string; click?: TrayAction; doubleClick?: TrayAction;
  menu?: (TrayItem | {type:'submenu'; id:string; label:string; enabled?:boolean; items:TrayItem[]})[];
}
export interface TrayState { revision: number; config: TrayConfig }
export interface TrayEvent { eventId: number; trigger: 'menu' | 'click' | 'doubleClick'; iconId: string; id: string | null }
export interface Tray {
  create(params: TrayConfig): Promise<TrayState>;
  update(params: TrayConfig & {revision?: number}): Promise<TrayState>;
  remove(): Promise<null>; getState(): Promise<TrayState | null>;
  onEvent(handler: (event: TrayEvent) => void): () => void;
}
export type CloseAction = 'default' | 'cancel' | 'close' | 'hide';
export interface CloseRequest { requestId: number; defaultAction: 'hide' | 'close'; reason: 'close' }
export interface PluginWindowOptions {
  openMode?: OpenMode; closeBehavior?: 'hideToTray' | 'close'; opacity?: number; shape?: Shape; backdrop?: Backdrop;
  /** Defaults to the host title bar. Custom framing only applies to independent windows. */
  frame?: 'host' | 'custom';
  width?: number; height?: number; minWidth?: number; minHeight?: number; maxWidth?: number; maxHeight?: number;
  resizable?: boolean; maximizable?: boolean;
  /** Defaults to true for host framing and false for custom framing. */
  transparent?: boolean;
  /** Native shadow; defaults to true for host framing and false for custom framing. Explicit values take precedence. */
  shadow?: boolean;
  position?: 'center' | 'remember';
}
export interface Manifest { manifestVersion: 1 | 2 | 3; id: string; version: string; name: string; description?: string; publisher?: string; engines: { qtools: string; node?: string }; entry?: string; backend?: string; lifecycle?: 'on-demand' | 'persistent'; capabilities?: { id: string; reason: string }[]; resources?: string[]; icon?: string; window?: PluginWindowOptions; tray?: TrayConfig; contributes: { commands: Command[]; searchProviders?: SearchProviderContribution[] }; /** Legacy declaration metadata, never an approval requirement. */ permissions?: Permission[]; /** Storage schema; omitted means version 1. */ data?: DataCompatibility }
/** @deprecated Legacy compatibility metadata; scopes do not grant or restrict calls. */
export type Scope = { kind: 'paths'; paths: string[]; recursive?: boolean }
  | { kind: 'all-user-accessible'; includeRemovable?: boolean }
  | { kind: 'origins'; origins: string[]; methods?: string[]; allowHttp?: boolean }
  | { kind: 'all-public'; methods?: string[]; allowHttp?: boolean }
  | { hosts: string[]; ports?: number[] }
  | { executable: string; sha256?: string; args?: string[]; cwd?: string; trusted: true }
  | { credentialIds?: string[] } | Record<string, never>;
/** @deprecated Input accepted by the legacy adapter; no authorization is requested or stored. */
export interface GrantSpec { permission: PermissionId; scope: Scope; lifetime: Lifetime; expiresAt?: number }
/** @deprecated Legacy result shape; current hosts return unrestricted compatibility state, not an enforced grant. */
export interface Grant extends GrantSpec { grantId: string; pluginId: string; packageHash: string; sessionId?: string; createdAt: number; revision: number }
export interface TextContext { kind: 'text'; source: 'clipboard' | 'paste' | 'file'; mimeType: string; text: string }
export interface ResourceRef { ref: string; name: string; mimeType: string; size: number }
export interface DirectoryContextResource { kind: 'directory'; name: string; path: string; size: null }
export type Context = TextContext | { kind: 'files'; source: string; items: (ResourceRef | DirectoryContextResource)[] } | { kind: 'image'; source: string; items: ResourceRef[] };
export interface Activation { sessionId: string; activationId?: string; commandId: string; invocation: 'search' | 'superPanel' | 'shortcut'; query: string; context: Context | null; theme: 'light' | 'dark'; accentColor: string }
export interface HostEvents {
  'backend.event': { name: string; data: Json };
  'host.activate': Activation;
  'host.context': Context;
  'host.themeChanged': { theme: 'light' | 'dark'; accentColor: string };
  'host.suspend': { reason: string };
  'host.resume': { reason: string };
  'host.permissionsChanged': unknown;
  'host.dispose': { reason: string };
  'host.fileDragDrop': FileDragDropEvent;
  'host.closeRequested': CloseRequest;
  'tray.event': TrayEvent;
  'host.windowStateChanged': PluginWindowState;
}
export type ErrorCode = 'E_PERMISSION_DENIED' | 'E_PERMISSION_EXPIRED' | 'E_SCOPE_DENIED' | 'E_SCOPE_MISMATCH' | 'E_CONTEXT_EXPIRED' | 'E_SUSPENDED' | 'E_NOT_FOUND' | 'E_NO_VIEW' | 'E_CONFLICT' | 'E_INVALID_PARAMS' | 'E_TOO_LARGE' | 'E_RATE_LIMITED' | 'E_STORAGE_QUOTA' | 'E_CANCELLED' | 'E_TIMEOUT' | 'E_UNSUPPORTED' | 'E_IO' | 'E_NETWORK' | 'E_PROCESS' | 'E_INTERNAL';
export class QtoolsError extends Error { readonly code: ErrorCode; constructor(code: ErrorCode, message: string) }
export const SDK_VERSION: string;
export interface RequestOptions { signal?: AbortSignal; timeoutMs?: number; /** Local promise cancellation callback, not a host rollback. */ onCancel?: (requestId: string) => void }
export interface Capabilities {
  protocol?: Protocol; methods: string[]; events?: (keyof HostEvents)[]; permissions?: PermissionId[]; limits?: Record<string, number>;
  /** Runtime and original source identities, when reported by the host. */
  pluginId?: string; sourcePluginId?: string; development?: boolean; projectId?: string;
  [key: string]: unknown;
}
/** Relative to the plugin iframe viewport, in CSS pixels; matches getBoundingClientRect(). */
export interface PluginViewportPosition { x: number; y: number }
export interface DroppedFile { path: string; name: string; kind: 'file' | 'directory'; /** null for a directory or unavailable metadata. */ size: number | null }
export interface FileDropError { index: number; code: ErrorCode; message: string }
/** Paths are exposed only after the user drops real filesystem entries into this plugin. */
export type FileDragDropEvent =
  | { phase: 'enter' | 'over'; position: PluginViewportPosition }
  | { phase: 'leave'; position: null; reason?: string }
  | { phase: 'drop'; position: PluginViewportPosition; items: DroppedFile[]; errors: FileDropError[] };
export type WindowResizeDirection = 'North' | 'NorthEast' | 'East' | 'SouthEast' | 'South' | 'SouthWest' | 'West' | 'NorthWest';
/** Client dimensions include host chrome/padding, not just the iframe viewport.
 * Outer screen position uses logical pixels at the current scaleFactor; x/y may be negative. */
export interface PluginWindowState {
  visible?: boolean; focused?: boolean; opacity?: number; shape?: Shape; hitTest?: HitTest;
  backdrop?: Backdrop; safeMode?: boolean; supportsRegions?: boolean; fallbackReason?: string;
  mode: 'embedded' | 'detached'; frame: 'host' | 'custom';
  width: number; height: number; x: number; y: number; scaleFactor: number;
  minimized: boolean; maximized: boolean; alwaysOnTop: boolean;
  resizable: boolean; maximizable: boolean; transparent: boolean; shadow: boolean;
}
/** Mutations require the current independent UI window. They never change the main host window. */
export interface PluginWindow {
  show(): Promise<void>; hide(): Promise<void>; focus(): Promise<void>; detach(): Promise<void>;
  setOpacity(params: {opacity: number}): Promise<void>;
  setShape(params: {shape: Shape}): Promise<void>;
  setHitTest(params: HitTest): Promise<void>;
  setBackdrop(params: {backdrop: Backdrop}): Promise<void>;
  onCloseRequested(handler: (event: CloseRequest) => CloseAction | Promise<CloseAction>): () => void;
  getState(options?: RequestOptions): Promise<PluginWindowState>;
  startDragging(options?: RequestOptions): Promise<void>;
  startResize: Call<{ direction: WindowResizeDirection }, void>;
  minimize(options?: RequestOptions): Promise<void>;
  maximize(options?: RequestOptions): Promise<void>;
  restore(options?: RequestOptions): Promise<void>;
  close(options?: RequestOptions): Promise<void>;
  setSize: Call<{ width: number; height: number }, void>;
  setPosition: Call<{ x: number; y: number }, void>;
  setTitle: Call<{ title: string }, void>;
  setAlwaysOnTop: Call<{ alwaysOnTop: boolean }, void>;
  onStateChanged(listener: (state: PluginWindowState) => void): () => void;
}
export interface FileEntry { path: string; name: string; size: number; isDirectory: boolean }
export interface FileStat extends FileEntry { version: string; modifiedAt?: number | null; [key: string]: unknown }
export interface FileRead { data: string; encoding: 'utf8' | 'base64'; version?: string; [key: string]: unknown }
export interface Transfer { transferId: string; size?: number; version?: string }
export interface FileChunk { data: string; offset?: number; eof: boolean }
export interface NetworkRequest { url: string; method?: string; headers?: Record<string, string>; body?: string; encoding?: 'utf8' | 'base64'; responseEncoding?: 'utf8' | 'base64'; timeoutMs?: number; credentialId?: string; taskId?: string }
export interface NetworkResponse { status: number; headers: Record<string, string>; data: string; encoding: 'utf8' | 'base64' }
export interface ProcessRequest { executable: string; args?: string[]; cwd?: string; timeoutMs?: number; input?: string; taskId?: string }
export interface ProcessResult { exitCode: number | null; stdout: string; stderr: string; durationMs: number; trustedNative: true; descendantsMayContinue: false }
export interface SystemNotification { title?: string; message: string }
export interface PageOptions { offset?: number; limit?: number }
export interface StorageKeyList { keys: string[]; total: number; nextOffset: number | null }
export interface StorageUsage { usedBytes: number; quotaBytes: number; keyCount: number }
export interface InstalledApp { id: string; name: string; path: string }
export interface InstalledAppsPage { items: InstalledApp[]; total: number; nextOffset: number | null }
export interface SystemPaths { home: string | null; desktop: string | null; documents: string | null; downloads: string | null; pictures: string | null; music: string | null; videos: string | null }
/** Defaults to selecting one existing file; cancellation returns null. */
export interface PathPickerOptions { directory?: boolean; multiple?: boolean }
export interface SaveFileFilter { name: string; extensions: string[] }
export interface SaveFileOptions { suggestedName?: string; filters?: SaveFileFilter[] }
export interface SavedFile { ref: string; name: string; path: string }
export type ByteSource = Uint8Array | ArrayBuffer | Iterable<Uint8Array | ArrayBuffer> | AsyncIterable<Uint8Array | ArrayBuffer>;
export interface PluginDialogOption { id: string; label: string }
export interface StateAdapter<T extends Json = Json> { version: number; snapshot: () => T | Promise<T>; restore: (saved: T) => void | Promise<void> }
type Call<P, R> = (params: P, options?: RequestOptions) => Promise<R>;
export interface BackendStatus {
  pluginId: string;
  status: 'starting' | 'running' | 'stopped' | 'crashed';
  pid: number | null;
  startedAt: number | null;
  lastError: string | null;
}
export interface BackendOptions extends RequestOptions { taskId?: string }
export interface Qtools {
  readonly protocol: Protocol;
  readonly activation?: Activation;
  ready(options?: RequestOptions): Promise<Activation>;
  request<T = unknown>(method: string, params?: object, options?: RequestOptions): Promise<T>;
  on<K extends keyof HostEvents>(event: K, listener: (payload: HostEvents[K]) => void): () => void;
  dispose(): void;
  capabilities(options?: RequestOptions): Promise<Capabilities>;
  backend: {
    invoke<T = Json>(method: string, params?: object, options?: BackendOptions): Promise<T>;
    stream<T = Json>(method: string, params?: object, options?: BackendOptions): AsyncGenerator<T, void>;
    cancel(taskId: string, options?: RequestOptions): Promise<boolean>;
    getStatus(options?: RequestOptions): Promise<BackendStatus>;
    emit(name: string, data?: Json, options?: RequestOptions): Promise<void>;
    broadcast(name: string, data?: Json, options?: RequestOptions): Promise<number>;
    on<T = Json>(name: string, listener: (data: T) => void): () => void;
  };
  /** @deprecated Informational compatibility adapter; it neither grants permission nor blocks calls. */
  permissions: {
    /** @deprecated Returns unrestricted compatibility state (mode: 'unrestricted', enforced: false, grants: []). */
    query(options?: RequestOptions): Promise<{ grants: Grant[] }>;
    /** @deprecated Returns unrestricted compatibility state; no approval dialog or authorization record is created. */
    request(spec: GrantSpec, options?: RequestOptions): Promise<Grant>;
  };
  context: { selectPaths(options?: PathPickerOptions, requestOptions?: RequestOptions): Promise<string[] | null>; selectFiles: Call<Record<string, never>, Context | null>; selectImage: Call<Record<string, never>, Context | null>; readFile: Call<{ ref: string; offset?: number; length?: number }, { dataBase64: string; offset: number; nextOffset: number; eof: boolean; size: number }>; closeFile: Call<{ ref: string }, void>; readChunks(ref: string, options?: RequestOptions): AsyncGenerator<Uint8Array>; saveFile(options?: SaveFileOptions, requestOptions?: RequestOptions): Promise<SavedFile | null>; writeFile(ref: string, data: ByteSource, options?: RequestOptions): Promise<{ bytesWritten: number }> };
  storage: {
    get<T = Json>(key: string, options?: RequestOptions): Promise<T | null>;
    set(key: string, value: Json, options?: RequestOptions): Promise<void>;
    delete(key: string, options?: RequestOptions): Promise<void>;
    keys(params?: PageOptions, options?: RequestOptions): Promise<StorageKeyList>;
    has(key: string, options?: RequestOptions): Promise<boolean>;
    /** Missing keys are omitted; stored JSON null values remain present in the result. */
    getMany<T = Json>(keys: string[], options?: RequestOptions): Promise<Partial<Record<string, T | null>>>;
    getUsage(options?: RequestOptions): Promise<StorageUsage>;
  };
  system: {
    /** Returns the current Qtools main window theme, not a guess about the OS preference. */
    getTheme(options?: RequestOptions): Promise<'light' | 'dark'>;
    /** Returns only standard user directories; unavailable paths are null. */
    getPaths(options?: RequestOptions): Promise<SystemPaths>;
    /** Lists visible app launch targets from the existing Qtools index, not a complete OS inventory. */
    getInstalledApps(params?: PageOptions, options?: RequestOptions): Promise<InstalledAppsPage>;
  };
  clipboard: { readText(options?: RequestOptions): Promise<string | null>; writeText(text: string, options?: RequestOptions): Promise<void>; readImage(options?: RequestOptions): Promise<Context | null>; writeImage(image: { dataBase64: string } | { ref: string }, options?: RequestOptions): Promise<void> };
  ui: { notify(message: string, title?: string, options?: RequestOptions): Promise<void>; resize: Call<{ width: number; height: number }, unknown>; onFileDragDrop(listener: (event: FileDragDropEvent) => void): () => void };
  tray: Tray;
  window: PluginWindow;
  notifications: { show: Call<SystemNotification, void> };
  dialog: {
    confirm(params: { title: string; message: string; confirmLabel?: string; cancelLabel?: string }, options?: RequestOptions): Promise<boolean>;
    select(params: { title: string; message?: string; options: PluginDialogOption[] }, options?: RequestOptions): Promise<string | null>;
    prompt(params: { title: string; message?: string; placeholder?: string; defaultValue?: string; maxLength?: number }, options?: RequestOptions): Promise<string | null>;
  };
  shell: { openUrl(url: string, options?: RequestOptions): Promise<void> };
  network: { request: Call<NetworkRequest, NetworkResponse>; upload: Call<NetworkRequest & { path: string }, NetworkResponse>; download: Call<NetworkRequest, Transfer & { status: number; headers: Record<string, string> }>; abort: Call<{ taskId: string }, unknown>; readChunk: Call<{ transferId: string; offset: number; length: number }, FileChunk>; close: Call<{ transferId: string }, void>; downloadChunks(params: NetworkRequest, options?: RequestOptions): AsyncGenerator<Uint8Array> };
  fs: {
    stat: Call<{ path: string }, FileStat>;
    list: Call<{ path: string }, { entries: FileEntry[] }>;
    read: Call<{ path: string; encoding?: 'utf8' | 'base64' }, FileRead>;
    write: Call<{ path: string; data: string; encoding?: 'utf8' | 'base64'; expectedVersion?: string; createNew?: boolean }, unknown>;
    mkdir: Call<{ path: string }, unknown>;
    move: Call<{ path: string; destination: string; expectedVersion?: string }, unknown>;
    delete: Call<{ path: string; recursive?: boolean; permanent?: boolean; expectedVersion?: string }, unknown>;
    openRead: Call<{ path: string }, Transfer>;
    readChunk: Call<{ transferId: string; offset: number; length: number }, FileChunk>;
    close: Call<{ transferId: string }, void>;
    writeBegin: Call<{ path: string; expectedVersion?: string; createNew?: boolean }, Transfer>;
    writeChunk: Call<{ transferId: string; data: string }, unknown>;
    writeCommit: Call<{ transferId: string }, unknown>;
    writeAbort: Call<{ transferId: string }, void>;
    watch: Call<{ path: string; recursive?: boolean }, { watchId: string }>;
    poll: Call<{ watchId: string }, unknown>;
    unwatch: Call<{ watchId: string }, void>;
    readChunks(path: string, options?: RequestOptions): AsyncGenerator<Uint8Array>;
    writeChunks(path: string, chunks: Iterable<Uint8Array | ArrayBuffer> | AsyncIterable<Uint8Array | ArrayBuffer>, options?: RequestOptions & { expectedVersion?: string; createNew?: boolean }): Promise<unknown>;
  };
  process: { execute: Call<ProcessRequest, ProcessResult>; abort: Call<{ taskId: string }, unknown> };
  tasks: { abort: Call<{ taskId: string }, unknown> };
  diagnostics: { report: Call<{ kind: string; name?: string; source?: string; line?: number; column?: number; level?: string }, void> };
  state: { register<T extends Json>(adapter: StateAdapter<T>): () => void };
}
export function createQtools(options?: { protocol?: Protocol; timeoutMs?: number }): Qtools;

declare global {
  interface Window {
    QtoolsPlugin: { createQtools: typeof createQtools; QtoolsError: typeof QtoolsError; SDK_VERSION: string };
    __qtoolsState?: { register<T extends Json>(adapter: StateAdapter<T>): () => void };
  }
}
