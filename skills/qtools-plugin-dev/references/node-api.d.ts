import type { Activation, Capabilities, Context, GrantSpec, PathPickerOptions, RequestOptions, SaveFileOptions, SystemNotification, Qtools } from './sdk-api.js';

/** Background startup has no UI command and follows the system theme. */
export interface NodeActivation extends Omit<Activation, 'invocation' | 'theme'> {
  invocation: Activation['invocation'] | 'background';
  theme: Activation['theme'] | 'system';
}
export interface NodeRuntime {
  /** Host runtime identity; source projects receive a stable development suffix. */
  readonly pluginId: string;
  /** Original source manifest ID. Older hosts may omit this field. */
  readonly sourcePluginId?: string;
  /** Present for source projects in hosts that provide development identities. */
  readonly projectId?: string;
  readonly development?: boolean;
  readonly version: string;
  readonly sessionId: string;
  readonly dataPath: string;
  readonly nodeVersion: string;
}
export interface BackendCall { sessionId: string; taskId: string; signal: AbortSignal }
export type BackendHandler<P = unknown, R = unknown> = (params: P, call: BackendCall) => R | Promise<R>;
export interface CommandInvocation {
  commandId: string;
  query: string;
  invocation: 'search' | 'superPanel' | 'shortcut';
  context: Context | null;
}
export type SearchProviderResult<D = import('./sdk-api.js').Json> = {
  id: string;
  title: string;
  subtitle?: string;
} & ({ completion: string; data?: never } | { completion?: never; data?: D });
export interface SearchExecution<D = import('./sdk-api.js').Json> {
  query: string;
  id: string;
  data: D | null;
}
export interface SearchProvider<D = import('./sdk-api.js').Json, R = unknown> {
  search(query: string, call: BackendCall): SearchProviderResult<D>[] | Promise<SearchProviderResult<D>[]>;
  execute(result: SearchExecution<D>, call: BackendCall): R | Promise<R>;
}
export interface NodeTransport {
  on?(name: string, listener: (...args: any[]) => void): () => void;
  request<T = unknown>(method: string, params?: object, options?: RequestOptions): Promise<T>;
  handle<P = unknown, R = unknown>(method: string, handler: BackendHandler<P, R>): () => void;
  onStop(handler: () => void | Promise<void>): () => void;
  onActivate(handler: (activation: NodeActivation) => void | Promise<void>): () => void;
  readonly activation: NodeActivation | null;
  readonly runtime: NodeRuntime;
  ready(options?: RequestOptions): Promise<NodeActivation | null>;
}
export interface NodeSavedFile { path: string; name: string }
export interface NodeQtools {
  readonly protocol: 'qtools.plugin/3';
  readonly activation: NodeActivation | null;
  readonly runtime: NodeRuntime;
  ready(options?: RequestOptions): Promise<NodeActivation | null>;
  request<T = unknown>(method: string, params?: object, options?: RequestOptions): Promise<T>;
  tray: Qtools['tray'];
  window: { show(params: {commandId: string}): Promise<unknown> };
  capabilities(options?: RequestOptions): Promise<Capabilities>;
  on: Qtools['on'];
  backend: {
    on<T = import('./sdk-api.js').Json>(name: string, listener: (data: T, sender: { sessionId: string }) => void): () => void;
    emit(name: string, data?: import('./sdk-api.js').Json, options?: RequestOptions & { sessionId?: string }): Promise<number>;
    broadcast: Qtools['backend']['broadcast'];
    getStatus: Qtools['backend']['getStatus'];
    handle<P = unknown, R = unknown>(method: string, handler: BackendHandler<P, R>): () => void;
  };
  commands: {
    /** Registers the backend handler for a manifest-declared action or background command. */
    register<R = unknown>(commandId: string, handler: BackendHandler<CommandInvocation, R>): () => void;
  };
  search: {
    /** Registers both handlers for a manifest-declared persistent backend search provider. */
    registerProvider<D = import('./sdk-api.js').Json, R = unknown>(id: string, provider: SearchProvider<D, R>): () => void;
  };
  lifecycle: {
    onStop(handler: () => void | Promise<void>): () => void;
    onActivate(handler: (activation: NodeActivation) => void | Promise<void>): () => void;
  };
  onActivate(handler: (activation: NodeActivation) => void | Promise<void>): () => void;
  storage: Qtools['storage'];
  system: Qtools['system'];
  clipboard: Qtools['clipboard'];
  notifications: { show(params: SystemNotification, options?: RequestOptions): Promise<void> };
  dialog: Qtools['dialog'];
  context: {
    /** Returns absolute operating-system paths, or null when the picker is cancelled. */
    selectPaths(options?: PathPickerOptions, requestOptions?: RequestOptions): Promise<string[] | null>;
    selectFiles(params?: Record<string, never>, options?: RequestOptions): Promise<Context | null>;
    selectImage(params?: Record<string, never>, options?: RequestOptions): Promise<Context | null>;
    /** Returns an operating-system path for Node fs/streams and external programs. */
    saveFile(params?: SaveFileOptions, options?: RequestOptions): Promise<NodeSavedFile | null>;
  };
  ui: Pick<Qtools['ui'], 'notify' | 'resize'>;
  shell: Qtools['shell'];
  diagnostics: Qtools['diagnostics'];
  /** @deprecated Informational adapters. Capability declarations do not block calls. */
  permissions: {
    query(options?: RequestOptions): Promise<unknown>;
    request(spec: GrantSpec, options?: RequestOptions): Promise<unknown>;
  };
}
export function createNodeClient(transport?: NodeTransport): NodeQtools;
export const qtools: NodeQtools;
export const SDK_VERSION: string;
export default qtools;
