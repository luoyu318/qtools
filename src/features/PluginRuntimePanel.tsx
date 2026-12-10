import { useCallback, useEffect, useRef, useState } from 'react';
import { useEvent } from '../hooks';
import { errorText, request } from '../services/api';
import type { PluginRuntimeStatus } from '../types';

const statusNames: Record<PluginRuntimeStatus['status'], string> = { starting: '正在启动', running: '运行中', stopped: '已停止', crashed: '异常退出' };

export function PluginRuntimePanel({ pluginId, onError, enabled = true }: { pluginId: string; onError: (message: string) => void; enabled?: boolean }) {
  const [runtime, setRuntime] = useState<PluginRuntimeStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const scopeRef = useRef(0);
  const queryRef = useRef(0);
  const refresh = useCallback(async () => {
    const scope = scopeRef.current;
    const query = ++queryRef.current;
    try {
      const runtimes = await request<PluginRuntimeStatus[]>('list_plugin_runtimes');
      if (scope !== scopeRef.current || query !== queryRef.current) return;
      setRuntime(Array.isArray(runtimes) ? runtimes.find(item => item.pluginId === pluginId) ?? null : null);
      setFailure('');
    } catch (error) {
      // A runtime event or a newer query may have superseded this snapshot.
      // Do not let its late rejection replace the current event state.
      if (scope === scopeRef.current && query === queryRef.current) setFailure(errorText(error));
      throw error;
    }
  }, [pluginId]);
  useEffect(() => {
    ++scopeRef.current;
    ++queryRef.current;
    setRuntime(null);
    setFailure('');
    setBusy(false);
    void refresh().catch(() => {});
    return () => {
      ++scopeRef.current;
      ++queryRef.current;
    };
  }, [refresh]);
  useEvent<PluginRuntimeStatus>('plugin-runtime-changed', next => {
    if (next.pluginId === pluginId) {
      ++queryRef.current;
      setRuntime(next);
      setFailure('');
    }
  });
  const act = async (command: 'stop_plugin_runtime' | 'restart_plugin_runtime') => {
    const scope = scopeRef.current;
    setBusy(true); setFailure('');
    try {
      await request(command, { pluginId });
      if (scope === scopeRef.current) await refresh();
    } catch (error) {
      if (scope === scopeRef.current) {
        const message = errorText(error);
        setFailure(message);
        onError(message);
      }
    } finally {
      if (scope === scopeRef.current) setBusy(false);
    }
  };
  const selectedRuntime = runtime?.pluginId === pluginId ? runtime : null;
  return <section className="plugin-runtime-panel" aria-label="Node 后台状态">
    <h3>Node 后台</h3>
    <p><strong>{selectedRuntime ? statusNames[selectedRuntime.status] : '尚未启动'}</strong>{selectedRuntime?.pid ? ` · PID ${selectedRuntime.pid}` : ''}{selectedRuntime?.startedAt ? ` · ${new Date(selectedRuntime.startedAt).toLocaleString()}` : ''}</p>
    <p>返回搜索或关闭插件界面后，后台任务可以继续运行。停止后台会结束该插件的后台任务。</p>
    {!enabled && <p className="helper">插件已停用，启用后才能启动后台。</p>}
    {(failure || selectedRuntime?.lastError) && <p className="plugin-consent-error" role="alert">{failure || selectedRuntime?.lastError}</p>}
    <div className="plugin-platform-actions"><button className="button small" disabled={!enabled || busy || selectedRuntime?.status === 'starting'} onClick={() => void act('restart_plugin_runtime')}>{selectedRuntime?.status === 'running' ? '重启后台' : '启动后台'}</button><button className="button small" disabled={busy || !selectedRuntime || selectedRuntime.status === 'stopped' || selectedRuntime.status === 'crashed'} onClick={() => void act('stop_plugin_runtime')}>停止后台</button></div>
  </section>;
}
