/** Implemented legacy wire contract. New capabilities use plugin-protocol-v2.d.ts. */
export type PluginPermissionIdV1 = 'context.text' | 'clipboard.readText' | 'storage' | 'ui.notify' | 'shell.openUrl';
export interface PluginPermissionV1 { id: PluginPermissionIdV1; reason: string }
export interface PluginAcceptedContextV1 { textMimeTypes?: string[]; fileExtensions?: never[]; image?: false }
export interface PluginCommandV1 { id: string; title: string; description?: string; keywords: string[]; accepts?: PluginAcceptedContextV1 }
export interface PluginManifestV1 {
  manifestVersion: 1; id: string; version: string; name: string; description?: string; publisher?: string;
  engines: { qtools: string }; entry: string; icon?: string;
  contributes: { commands: PluginCommandV1[] }; permissions?: PluginPermissionV1[];
}
export type PluginInvocationV1 = 'search' | 'superPanel';
export type PluginContextSourceV1 = 'clipboard' | 'paste' | 'file';
export interface PluginContextV1 { kind: 'text'; source: PluginContextSourceV1; mimeType: string; text: string }
export interface PluginActivationV1 {
  sessionId: string; commandId: string; invocation: PluginInvocationV1; query: string;
  context: PluginContextV1 | null; theme: 'light' | 'dark'; accentColor: string;
}
/** Every non-ready request id is a strictly increasing positive integer string. */
export type PluginHostRequestV1 =
  | { protocol: 'qtools.plugin/1'; id: string; method: 'plugin.ready'; params: Record<string, never> }
  | { protocol: 'qtools.plugin/1'; id: string; method: 'storage.get' | 'storage.delete'; params: { key: string } }
  | { protocol: 'qtools.plugin/1'; id: string; method: 'storage.set'; params: { key: string; value: unknown } }
  | { protocol: 'qtools.plugin/1'; id: string; method: 'clipboard.readText'; params: Record<string, never> }
  | { protocol: 'qtools.plugin/1'; id: string; method: 'ui.notify'; params: { title?: string; message: string } }
  | { protocol: 'qtools.plugin/1'; id: string; method: 'shell.openUrl'; params: { url: string } };
export interface PluginHostResponseV1 { protocol: 'qtools.plugin/1'; id: string; ok: true; result: unknown }
export interface PluginHostErrorResponseV1 {
  protocol: 'qtools.plugin/1'; id: string; ok: false;
  error: { code: string; message: string };
}
export type PluginHostEventV1 =
  | { protocol: 'qtools.plugin/1'; event: 'host.activate'; payload: PluginActivationV1 }
  | { protocol: 'qtools.plugin/1'; event: 'host.context'; payload: PluginContextV1 }
  | { protocol: 'qtools.plugin/1'; event: 'host.themeChanged'; payload: { theme: 'light' | 'dark'; accentColor: string } }
  | { protocol: 'qtools.plugin/1'; event: 'host.suspend' | 'host.resume' | 'host.permissionsChanged' | 'host.dispose'; payload: { reason?: string; [key: string]: unknown } };
export type PluginHostMessageV1 = PluginHostResponseV1 | PluginHostErrorResponseV1 | PluginHostEventV1;
