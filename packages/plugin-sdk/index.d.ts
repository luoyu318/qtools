export type Protocol = 'qtools.plugin/1' | 'qtools.plugin/2';
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type PermissionId = 'context.text' | 'context.image' | 'context.files.selected' | 'storage'
  | 'clipboard.readText' | 'clipboard.writeText' | 'clipboard.readImage' | 'clipboard.writeImage'
  | 'ui.notify' | 'ui.resize' | 'shell.openUrl' | 'network.request' | 'network.private'
  | 'credentials.use' | 'fs.read' | 'fs.write' | 'fs.delete' | 'fs.watch' | 'fs.network' | 'process.execute';
export type Lifetime = 'once' | 'session' | 'persistent';
export interface Permission { id: PermissionId; reason: string }
export interface Command { id: string; title: string; description?: string; keywords: string[]; accepts?: { textMimeTypes?: string[]; fileExtensions?: string[]; image?: boolean } }
export interface DataCompatibility { version: number; compatibleVersions?: number[] }
export interface Manifest { manifestVersion: 1 | 2; id: string; version: string; name: string; description?: string; publisher?: string; engines: { qtools: string }; entry: string; icon?: string; contributes: { commands: Command[] }; permissions?: Permission[]; /** v2 storage schema; omitted means version 1. */ data?: DataCompatibility }
export type Scope = { kind: 'paths'; paths: string[]; recursive?: boolean }
  | { kind: 'all-user-accessible'; includeRemovable?: boolean }
  | { kind: 'origins'; origins: string[]; methods?: string[]; allowHttp?: boolean }
  | { kind: 'all-public'; methods?: string[]; allowHttp?: boolean }
  | { hosts: string[]; ports?: number[] }
  | { executable: string; sha256?: string; args?: string[]; cwd?: string; trusted: true }
  | { credentialIds?: string[] } | Record<string, never>;
export interface GrantSpec { permission: PermissionId; scope: Scope; lifetime: Lifetime; expiresAt?: number }
export interface Grant extends GrantSpec { grantId: string; pluginId: string; packageHash: string; sessionId?: string; createdAt: number; revision: number }
export interface TextContext { kind: 'text'; source: 'clipboard' | 'paste' | 'file'; mimeType: string; text: string }
export interface ResourceRef { ref: string; name: string; mimeType: string; size: number }
export type Context = TextContext | { kind: 'files'; source: string; items: ResourceRef[] } | { kind: 'image'; source: string; items: ResourceRef[] };
export interface Activation { sessionId: string; commandId: string; invocation: 'search' | 'superPanel'; query: string; context: Context | null; theme: 'light' | 'dark'; accentColor: string }
export interface HostEvents {
  'host.activate': Activation;
  'host.context': Context;
  'host.themeChanged': { theme: 'light' | 'dark'; accentColor: string };
  'host.suspend': { reason: string };
  'host.resume': { reason: string };
  'host.permissionsChanged': unknown;
  'host.dispose': { reason: string };
}
export type ErrorCode = 'E_PERMISSION_DENIED' | 'E_PERMISSION_EXPIRED' | 'E_SCOPE_DENIED' | 'E_SCOPE_MISMATCH' | 'E_CONTEXT_EXPIRED' | 'E_SUSPENDED' | 'E_NOT_FOUND' | 'E_CONFLICT' | 'E_INVALID_PARAMS' | 'E_TOO_LARGE' | 'E_RATE_LIMITED' | 'E_STORAGE_QUOTA' | 'E_CANCELLED' | 'E_TIMEOUT' | 'E_UNSUPPORTED' | 'E_IO' | 'E_NETWORK' | 'E_PROCESS' | 'E_INTERNAL';
export class QtoolsError extends Error { readonly code: ErrorCode; constructor(code: ErrorCode, message: string) }
export const SDK_VERSION: string;
export interface RequestOptions { signal?: AbortSignal; timeoutMs?: number; /** Local promise cancellation callback, not a host rollback. */ onCancel?: (requestId: string) => void }
export interface Capabilities { protocol?: Protocol; methods: string[]; permissions?: PermissionId[]; limits?: Record<string, number>; [key: string]: unknown }
export interface FileEntry { path: string; name: string; size: number; isDirectory: boolean }
export interface FileStat extends FileEntry { version: string; modifiedAt?: number | null; [key: string]: unknown }
export interface FileRead { data: string; encoding: 'utf8' | 'base64'; version?: string; [key: string]: unknown }
export interface Transfer { transferId: string; size?: number; version?: string }
export interface FileChunk { data: string; offset?: number; eof: boolean }
export interface NetworkRequest { url: string; method?: string; headers?: Record<string, string>; body?: string; encoding?: 'utf8' | 'base64'; responseEncoding?: 'utf8' | 'base64'; timeoutMs?: number; credentialId?: string; taskId?: string }
export interface NetworkResponse { status: number; headers: Record<string, string>; data: string; encoding: 'utf8' | 'base64' }
export interface ProcessRequest { executable: string; args?: string[]; cwd?: string; timeoutMs?: number; input?: string; taskId?: string }
export interface ProcessResult { exitCode: number | null; stdout: string; stderr: string; durationMs: number; trustedNative: true; descendantsMayContinue: false }
export interface StateAdapter<T extends Json = Json> { version: number; snapshot: () => T | Promise<T>; restore: (saved: T) => void | Promise<void> }
type Call<P, R> = (params: P, options?: RequestOptions) => Promise<R>;
export interface Qtools {
  readonly protocol: Protocol;
  readonly activation?: Activation;
  ready(options?: RequestOptions): Promise<Activation>;
  request<T = unknown>(method: string, params?: object, options?: RequestOptions): Promise<T>;
  on<K extends keyof HostEvents>(event: K, listener: (payload: HostEvents[K]) => void): () => void;
  dispose(): void;
  capabilities(options?: RequestOptions): Promise<Capabilities>;
  permissions: { query(options?: RequestOptions): Promise<{ grants: Grant[] }>; request(spec: GrantSpec, options?: RequestOptions): Promise<Grant> };
  context: { selectFiles: Call<Record<string, never>, Context | null>; selectImage: Call<Record<string, never>, Context | null>; readFile: Call<{ ref: string; offset?: number; length?: number }, { dataBase64: string; offset: number; nextOffset: number; eof: boolean; size: number }>; closeFile: Call<{ ref: string }, void>; readChunks(ref: string, options?: RequestOptions): AsyncGenerator<Uint8Array> };
  storage: { get<T = Json>(key: string, options?: RequestOptions): Promise<T | null>; set(key: string, value: Json, options?: RequestOptions): Promise<void>; delete(key: string, options?: RequestOptions): Promise<void> };
  clipboard: { readText(options?: RequestOptions): Promise<string | null>; writeText(text: string, options?: RequestOptions): Promise<void>; readImage(options?: RequestOptions): Promise<Context | null>; writeImage(image: { dataBase64: string } | { ref: string }, options?: RequestOptions): Promise<void> };
  ui: { notify(message: string, title?: string, options?: RequestOptions): Promise<void>; resize: Call<{ width: number; height: number }, unknown> };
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
