/** Qtools 0.4 plugin declarations. Capability metadata never blocks execution. */
export type { Manifest, Activation, Context, RequestOptions, PathPickerOptions, Qtools, Protocol } from '../packages/plugin-sdk/index.js';
import type { NodeActivation } from '../packages/plugin-sdk/node.js';
export type { NodeQtools, NodeRuntime, NodeTransport, NodeActivation, BackendHandler } from '../packages/plugin-sdk/node.js';

export interface NodeReady { kind: 'ready' }
export interface NodeHostRequest { kind: 'host'; id: string; method: string; params: Record<string, unknown> }
export interface BackendInvocation { kind: 'invoke'; id: string; method: string; params: Record<string, unknown> }
export type NodeResult = { kind: 'result'; id: string } & (
  | { ok: true; result: unknown }
  | { ok: false; error: { code: string; message: string } }
);
export interface NodeStop { kind: 'stop' }
export interface NodeActivationFrame { kind: 'activate'; activation: NodeActivation }
export interface NodeInit { kind: 'init'; activation: NodeActivation }
export interface NodeFatal { kind: 'fatal'; error: { code: string; message: string } }
/** Dedicated local pipe; UTF-8 JSON frames terminated by LF, at most 1 MiB each. */
export type NodeFrame = (NodeReady | NodeHostRequest | BackendInvocation | NodeResult | NodeStop | NodeActivationFrame | NodeInit | NodeFatal) & { auth: string };
