/**
 * Proposed public TypeScript contract for Qtools Plugin Protocol v1.
 * This file describes the protocol; it is not a runtime implementation yet.
 */

export type PluginPermissionIdV1 =
  | 'context.text'
  | 'context.image'
  | 'context.files.selected'
  | 'clipboard.readText'
  | 'clipboard.readImage'
  | 'storage'
  | 'ui.notify'
  | 'shell.openUrl';

export interface PluginPermissionV1 {
  id: PluginPermissionIdV1;
  reason: string;
}

export interface PluginAcceptedContextV1 {
  textMimeTypes?: string[];
  fileExtensions?: string[];
  image?: boolean;
}

export interface PluginCommandV1 {
  id: string;
  title: string;
  description?: string;
  keywords: string[];
  accepts?: PluginAcceptedContextV1;
}

export interface PluginManifestV1 {
  manifestVersion: 1;
  id: string;
  version: string;
  name: string;
  description?: string;
  publisher?: string;
  engines: { qtools: string };
  entry: string;
  icon?: string;
  contributes: { commands: PluginCommandV1[] };
  permissions?: PluginPermissionV1[];
}

export type PluginInvocationV1 = 'search' | 'superPanel';
export type PluginContextSourceV1 = 'paste' | 'drop' | 'selection' | 'filePicker';

/** Opaque host-issued reference; never a filesystem path. Expires with the session. */
export interface PluginContextRefV1 {
  token: string;
  name?: string;
  mimeType: string;
  size: number;
}

export type PluginContextV1 =
  | {
      kind: 'text';
      source: PluginContextSourceV1;
      mimeType: string;
      text: string;
    }
  | {
      kind: 'image';
      source: PluginContextSourceV1;
      ref: PluginContextRefV1;
    }
  | {
      kind: 'files';
      source: PluginContextSourceV1;
      files: PluginContextRefV1[];
    };

export interface PluginActivationV1 {
  sessionId: string;
  commandId: string;
  invocation: PluginInvocationV1;
  query: string;
  context?: PluginContextV1;
  theme: 'light' | 'dark';
  accentColor: string;
}

export type PluginHostRequestV1 =
  | { protocol: 'qtools.plugin/1'; id: string; method: 'plugin.ready'; params: Record<string, never> }
  | { protocol: 'qtools.plugin/1'; id: string; method: 'context.read'; params: { token: string; encoding: 'utf8' | 'base64' } }
  | { protocol: 'qtools.plugin/1'; id: string; method: 'storage.get'; params: { key: string } }
  | { protocol: 'qtools.plugin/1'; id: string; method: 'storage.set'; params: { key: string; value: unknown } }
  | { protocol: 'qtools.plugin/1'; id: string; method: 'storage.delete'; params: { key: string } }
  | { protocol: 'qtools.plugin/1'; id: string; method: 'clipboard.readText'; params: Record<string, never> }
  | { protocol: 'qtools.plugin/1'; id: string; method: 'clipboard.readImage'; params: Record<string, never> }
  | { protocol: 'qtools.plugin/1'; id: string; method: 'ui.notify'; params: { level: 'info' | 'success' | 'warning' | 'error'; message: string } }
  | { protocol: 'qtools.plugin/1'; id: string; method: 'ui.resize'; params: { width?: number; height?: number } }
  | { protocol: 'qtools.plugin/1'; id: string; method: 'shell.openUrl'; params: { url: string } };

export interface PluginHostResponseV1 {
  protocol: 'qtools.plugin/1';
  id: string;
  ok: true;
  result: unknown;
}

export interface PluginHostErrorResponseV1 {
  protocol: 'qtools.plugin/1';
  id: string;
  ok: false;
  error: {
    code:
      | 'E_PERMISSION_DENIED'
      | 'E_CONTEXT_EXPIRED'
      | 'E_NOT_FOUND'
      | 'E_INVALID_PARAMS'
      | 'E_TOO_LARGE'
      | 'E_RATE_LIMITED'
      | 'E_TIMEOUT'
      | 'E_UNSUPPORTED'
      | 'E_STORAGE_QUOTA'
      | 'E_INTERNAL';
    message: string;
  };
}

export type PluginHostEventV1 =
  | { protocol: 'qtools.plugin/1'; event: 'host.activate'; payload: PluginActivationV1 }
  | { protocol: 'qtools.plugin/1'; event: 'host.context'; payload: PluginContextV1 }
  | { protocol: 'qtools.plugin/1'; event: 'host.themeChanged'; payload: { theme: 'light' | 'dark'; accentColor: string } }
  | { protocol: 'qtools.plugin/1'; event: 'host.suspend'; payload: { reason: 'hidden' } }
  | { protocol: 'qtools.plugin/1'; event: 'host.dispose'; payload: { reason: 'closed' | 'disabled' | 'uninstalled' | 'error' } };

export type PluginHostMessageV1 = PluginHostResponseV1 | PluginHostErrorResponseV1 | PluginHostEventV1;
