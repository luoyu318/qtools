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
export type BackendHandler<P = unknown, R = unknown> = (params: P) => R | Promise<R>;
export interface NodeTransport {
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
  capabilities(options?: RequestOptions): Promise<Capabilities>;
  backend: {
    handle<P = unknown, R = unknown>(method: string, handler: BackendHandler<P, R>): () => void;
  };
  lifecycle: {
    onStop(handler: () => void | Promise<void>): () => void;
    onActivate(handler: (activation: NodeActivation) => void | Promise<void>): () => void;
  };
  onActivate(handler: (activation: NodeActivation) => void | Promise<void>): () => void;
  storage: Qtools['storage'];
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
  ui: Qtools['ui'];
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
