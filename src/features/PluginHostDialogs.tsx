import { useEffect, useRef, useState } from 'react';
import { useEvent } from '../hooks';
import { errorText, request } from '../services/api';
import { normalizePluginDialog, PluginRequestDialog, type PluginDialogSpec } from './PluginRequestDialog';

interface HostDialogRequest {
  requestId: string; pluginId: string; pluginName: string; method: string; params: Record<string, unknown>;
}
interface QueuedDialog extends HostDialogRequest { spec: PluginDialogSpec }

export function PluginHostDialogs({ onError }: { onError: (message: string) => void }) {
  const [queue, setQueue] = useState<QueuedDialog[]>([]);
  const pending = useRef(new Set<string>());
  const resolving = useRef(new Set<string>());
  const cancelled = useRef(new Set<string>());
  const open = queue.length > 0;
  useEffect(() => {
    document.documentElement.dataset.qtoolsHostDialogOpen = String(open);
    document.dispatchEvent(new CustomEvent('qtools:host-dialog-visibility', { detail: open }));
    return () => {
      if (open) {
        document.documentElement.dataset.qtoolsHostDialogOpen = 'false';
        document.dispatchEvent(new CustomEvent('qtools:host-dialog-visibility', { detail: false }));
      }
    };
  }, [open]);
  useEvent<HostDialogRequest>('plugin-dialog-request', payload => {
    if (!payload || typeof payload.requestId !== 'string' || pending.current.has(payload.requestId) || cancelled.current.has(payload.requestId)) return;
    try {
      const spec = normalizePluginDialog(payload.method, payload.params);
      pending.current.add(payload.requestId);
      setQueue(current => [...current, { ...payload, spec }]);
    } catch (error) {
      onError(errorText(error));
      void request('resolve_plugin_dialog', { requestId: payload.requestId, result: null }).catch(() => {});
    }
  });
  useEvent<{ requestId: string }>('plugin-dialog-cancelled', payload => {
    if (!payload || typeof payload.requestId !== 'string') return;
    pending.current.delete(payload.requestId);
    cancelled.current.add(payload.requestId);
    if (cancelled.current.size > 512) cancelled.current.delete(cancelled.current.values().next().value!);
    setQueue(current => current.filter(item => item.requestId !== payload.requestId));
  });
  useEffect(() => () => {
    for (const requestId of pending.current) void request('resolve_plugin_dialog', { requestId, result: null }).catch(() => {});
    pending.current.clear();
  }, []);
  const current = queue[0];
  const resolve = async (result: boolean | string | null) => {
    if (!current || resolving.current.has(current.requestId)) return;
    resolving.current.add(current.requestId);
    try {
      await request('resolve_plugin_dialog', { requestId: current.requestId, result });
      pending.current.delete(current.requestId);
      setQueue(items => items.filter(item => item.requestId !== current.requestId));
    } catch (error) { onError(errorText(error)); }
    finally { resolving.current.delete(current.requestId); }
  };
  return current ? <PluginRequestDialog key={current.requestId} pluginName={current.pluginName} spec={current.spec} onResolve={result => void resolve(result)} /> : null;
}
