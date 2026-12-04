import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowUpRight, ArrowDownLeft, AlertTriangle, LoaderCircle } from 'lucide-react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { WindowControls } from '../components/WindowControls';
import { desktop, errorText, request } from '../services/api';
import { useEvent } from '../hooks';
import type { PluginLaunch, PluginPermission } from '../types';

type WireMessage = { protocol?: string; id?: unknown; method?: string; params?: Record<string, unknown> };

function permissionFor(launch: PluginLaunch, id: string): PluginPermission | undefined {
  return launch.runtime.manifest.permissions?.find(permission => permission.id === id);
}

function errorCode(message: string): string {
  if (/权限|授权/.test(message)) return 'E_PERMISSION_DENIED';
  if (/频繁/.test(message)) return 'E_RATE_LIMITED';
  if (/本地存储空间已满/.test(message)) return 'E_STORAGE_QUOTA';
  if (/未支持|不支持的接口/.test(message)) return 'E_UNSUPPORTED';
  if (/未找到|未安装/.test(message)) return 'E_NOT_FOUND';
  if (/超过|过长|已满/.test(message)) return 'E_TOO_LARGE';
  if (/不存在|已结束|已卸载|已停用/.test(message)) return 'E_CONTEXT_EXPIRED';
  return 'E_INVALID_PARAMS';
}

export function PluginView({ launch, detached = false, onBack, onError }: {
  launch: PluginLaunch; detached?: boolean; onBack: () => void; onError: (message: string) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const port = useRef<MessagePort | null>(null);
  const ready = useRef(false);
  const closed = useRef(false);
  const statePort = useRef<MessagePort | null>(null);
  const stateSequence = useRef(0);
  const stateRequests = useRef(new Map<string, { resolve: (state: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>());
  const startup = useRef<Promise<void> | null>(null);
  const startupTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const disposeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const moving = useRef(false);
  const callbacks = useRef({ onBack, onError });
  callbacks.current = { onBack, onError };
  const [failed, setFailed] = useState('');
  const [connecting, setConnecting] = useState(true);
  const [busy, setBusy] = useState(false);
  const source = launch.runtimeUrl;
  const name = launch.runtime.manifest.name;

  const disconnect = useCallback(() => {
    clearTimeout(startupTimer.current);
    port.current?.close(); port.current = null;
    statePort.current?.close(); statePort.current = null;
    for (const pending of stateRequests.current.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('插件连接已关闭。'));
    }
    stateRequests.current.clear();
  }, []);

  const stateRequest = useCallback((method: 'ready' | 'snapshot' | 'restore', state?: unknown) => new Promise<unknown>((resolve, reject) => {
    const channel = statePort.current;
    if (!channel) { reject(new Error('插件界面尚未连接，请稍后重试。')); return; }
    const id = String(++stateSequence.current);
    const timer = setTimeout(() => {
      stateRequests.current.delete(id);
      reject(new Error('读取或恢复插件界面超时，原窗口已保留。'));
    }, 5000);
    stateRequests.current.set(id, { resolve, reject, timer });
    try { channel.postMessage({ id, method, ...(state === undefined ? {} : { state }) }); }
    catch (error) {
      clearTimeout(timer); stateRequests.current.delete(id);
      reject(new Error(errorText(error)));
    }
  }), []);

  const close = useCallback((error?: string) => {
    if (closed.current) return;
    closed.current = true;
    const channel = port.current;
    try { channel?.postMessage({ protocol: 'qtools.plugin/1', event: 'host.dispose', payload: { reason: error ? 'error' : 'closed' } }); } catch { /* The sandbox may already be gone. */ }
    disconnect();
    if (!ready.current && launch.viewState != null) {
      void request('cancel_plugin_transfer', { sessionId: launch.activation.sessionId }).catch(() => {});
      if (error) callbacks.current.onError(error);
      callbacks.current.onBack();
      return;
    }
    void request('end_plugin_session', { sessionId: launch.activation.sessionId }).catch(() => {});
    if (error) setFailed(error);
    else callbacks.current.onBack();
  }, [disconnect, launch.activation.sessionId, launch.viewState]);

  const respondError = useCallback((channel: MessagePort, id: string, message: string) => {
    channel.postMessage({ protocol: 'qtools.plugin/1', id, ok: false, error: { code: errorCode(message), message } });
  }, []);

  const handleRequest = useCallback(async (channel: MessagePort, message: WireMessage) => {
    if (message.protocol !== 'qtools.plugin/1' || typeof message.id !== 'string' || message.id.length > 64) return;
    const id = message.id;
    const method = message.method ?? '';
    const params = message.params ?? {};
    if (method === 'plugin.ready') {
      if (ready.current || startup.current || closed.current) return;
      startup.current = (async () => {
        try {
          channel.postMessage({ protocol: 'qtools.plugin/1', event: 'host.activate', payload: launch.activation });
          await stateRequest(launch.viewState == null ? 'ready' : 'restore', launch.viewState ?? undefined);
          if (closed.current) return;
          await request('plugin_session_ready', { sessionId: launch.activation.sessionId });
          if (closed.current) return;
          ready.current = true;
          clearTimeout(startupTimer.current);
          setConnecting(false);
        } catch (error) {
          if (!closed.current) close(`插件启动失败：${errorText(error)}`);
        }
      })();
      await startup.current;
      return;
    }
    if (!ready.current && startup.current) await startup.current;
    if (!ready.current || closed.current) {
      respondError(channel, id, '插件会话尚未就绪或已结束。');
      return;
    }
    if (!/^\d+$/.test(id) || Number(id) > Number.MAX_SAFE_INTEGER) {
      respondError(channel, id, '插件请求编号无效。');
      return;
    }
    if (method === 'clipboard.readText') {
      const permission = permissionFor(launch, 'clipboard.readText');
      if (!permission || !launch.grantedPermissions.includes(permission.id)
        || !window.confirm(`${name} 请求读取当前剪贴板文本。\n用途：${permission.reason}\n\n是否允许本次读取？`)) {
        respondError(channel, id, '剪贴板读取未获本次确认。');
        return;
      }
    }
    if (method === 'shell.openUrl') {
      const permission = permissionFor(launch, 'shell.openUrl');
      const url = typeof params.url === 'string' ? params.url : '';
      if (!permission || !launch.grantedPermissions.includes(permission.id)
        || !window.confirm(`${name} 请求打开网页：\n${url}\n用途：${permission.reason}\n\n是否打开？`)) {
        respondError(channel, id, '打开网址未获本次确认。');
        return;
      }
    }
    try {
      const result = await request<unknown>('plugin_request', {
        sessionId: launch.activation.sessionId,
        requestId: id,
        method,
        params,
      });
      if (!closed.current) channel.postMessage({ protocol: 'qtools.plugin/1', id, ok: true, result });
    } catch (error) {
      respondError(channel, id, String(error));
    }
  }, [close, launch, name, respondError, stateRequest]);

  const onFrameLoad = useCallback(() => {
    if (closed.current || port.current) return;
    const channel = new MessageChannel();
    const stateChannel = new MessageChannel();
    port.current = channel.port1;
    statePort.current = stateChannel.port1;
    channel.port1.onmessage = event => {
      void handleRequest(channel.port1, event.data as WireMessage);
    };
    channel.port1.start();
    stateChannel.port1.onmessage = event => {
      const message = event.data;
      if (!message || typeof message.id !== 'string') return;
      const pending = stateRequests.current.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer); stateRequests.current.delete(message.id);
      if (message.ok === true) pending.resolve(message.state);
      else pending.reject(new Error(typeof message.error === 'string' ? message.error : '插件界面迁移失败。'));
    };
    stateChannel.port1.start();
    frame.current?.contentWindow?.postMessage({ type: 'qtools:state-init' }, '*', [stateChannel.port2]);
    frame.current?.contentWindow?.postMessage({ type: 'qtools:init' }, '*', [channel.port2]);
    startupTimer.current = setTimeout(() => {
      if (!ready.current && !closed.current) close('插件启动超时，入口脚本没有完成与 Qtools 的连接。');
    }, 10_000);
  }, [close, handleRequest]);

  const move = async () => {
    if (!ready.current || closed.current || moving.current) return;
    moving.current = true; setBusy(true);
    try {
      const viewState = await stateRequest('snapshot');
      if (closed.current) return;
      await request(detached ? 'attach_plugin' : 'open_plugin_window', { sessionId: launch.activation.sessionId, viewState });
      // The backend commits only after the target has restored its view and
      // reported ready. Cancellation leaves this iframe and its inputs intact.
    } catch (error) {
      moving.current = false; setBusy(false);
      callbacks.current.onError(errorText(error));
    }
  };

  useEvent<string>('plugin-revoked', pluginId => {
    if (pluginId !== launch.runtime.manifest.id) return;
    close('插件已停用或权限已撤销。');
    onError('插件已停用或权限已撤销，会话已结束。');
  });

  useEvent<string>('plugin-transfer-cancelled', sessionId => {
    if (sessionId !== launch.activation.sessionId || closed.current) return;
    if (!ready.current && launch.viewState != null) {
      closed.current = true; disconnect(); callbacks.current.onBack();
    } else if (moving.current) {
      moving.current = false; setBusy(false);
      callbacks.current.onError('插件窗口切换未完成，当前内容已保留，请重试。');
    }
  });

  useEffect(() => {
    clearTimeout(disposeTimer.current);
    return () => {
      // React StrictMode replays effects during mounting. Defer actual disposal
      // so that replay cannot terminate a session before its iframe connects.
      disposeTimer.current = setTimeout(() => {
        const alreadyClosed = closed.current;
        closed.current = true;
        disconnect();
        if (!alreadyClosed) void request(!ready.current && launch.viewState != null ? 'cancel_plugin_transfer' : 'end_plugin_session', { sessionId: launch.activation.sessionId }).catch(() => {});
      }, 0);
    };
  }, [disconnect, launch.activation.sessionId, launch.viewState]);

  return <section className={`plugin-view ${detached ? 'is-detached' : 'is-embedded'}`} aria-label={name}>
    <header className="plugin-header" onMouseDown={event => {
      const target = event.target;
      if (!desktop || event.button !== 0) return;
      if (target instanceof Element && target.closest('button, .window-controls')) return;
      void getCurrentWindow().startDragging().catch(error => callbacks.current.onError(errorText(error)));
    }} onDragStart={event => { event.preventDefault(); }}>
      {!detached && <button className="icon-button" aria-label="返回搜索" title="返回搜索" disabled={busy} onClick={() => close()}><ArrowLeft size={18} /></button>}
      <strong>{name}</strong><span className="badge">隔离插件</span>
      <button className="button small detach-button" onClick={() => void move()} disabled={connecting || busy || Boolean(failed)}>
        {detached ? <ArrowDownLeft size={15} /> : <ArrowUpRight size={15} />}{busy ? '正在迁移…' : detached ? '返回主窗口' : '独立窗口'}
      </button>
      {detached && <WindowControls />}
    </header>
    {failed ? <div className="plugin-failure" role="alert"><AlertTriangle size={21} /><strong>插件无法继续运行</strong><span>{failed}</span><button className="button small" onClick={onBack}>返回搜索</button></div>
      : <div className="plugin-frame-wrap">
        {connecting && <div className="plugin-loading"><LoaderCircle className="spin" size={20} /><span>正在启动 {name}…</span></div>}
        {busy && <div className="plugin-loading plugin-moving"><LoaderCircle className="spin" size={20} /><span>正在切换窗口…</span></div>}
        <iframe ref={frame} title={name} sandbox="allow-scripts" referrerPolicy="no-referrer" src={source} onLoad={onFrameLoad} inert={busy} />
      </div>}
  </section>;
}
