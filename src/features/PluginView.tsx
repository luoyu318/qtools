import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, AlertTriangle, LoaderCircle } from 'lucide-react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { WindowControls } from '../components/WindowControls';
import { desktop, request } from '../services/api';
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

export function PluginView({ launch, onBack, onError }: { launch: PluginLaunch; onBack: () => void; onError: (message: string) => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const port = useRef<MessagePort | null>(null);
  const ready = useRef(false);
  const closed = useRef(false);
  const [failed, setFailed] = useState('');
  const [connecting, setConnecting] = useState(true);
  const source = launch.runtimeUrl;
  const name = launch.runtime.manifest.name;

  const close = useCallback((error?: string) => {
    if (closed.current) return;
    closed.current = true;
    const channel = port.current;
    try { channel?.postMessage({ protocol: 'qtools.plugin/1', event: 'host.dispose', payload: { reason: error ? 'error' : 'closed' } }); } catch { /* The sandbox may already be gone. */ }
    channel?.close();
    port.current = null;
    void request('end_plugin_session', { sessionId: launch.activation.sessionId }).catch(() => {});
    if (error) setFailed(error);
    else onBack();
  }, [launch.activation.sessionId, onBack]);

  const respondError = useCallback((channel: MessagePort, id: string, message: string) => {
    channel.postMessage({ protocol: 'qtools.plugin/1', id, ok: false, error: { code: errorCode(message), message } });
  }, []);

  const handleRequest = useCallback(async (channel: MessagePort, message: WireMessage) => {
    if (message.protocol !== 'qtools.plugin/1' || typeof message.id !== 'string' || message.id.length > 64) return;
    const id = message.id;
    const method = message.method ?? '';
    const params = message.params ?? {};
    if (method === 'plugin.ready') {
      if (ready.current) return;
      try {
        await request('plugin_session_ready', { sessionId: launch.activation.sessionId });
        if (closed.current) return;
        ready.current = true;
        setConnecting(false);
        channel.postMessage({ protocol: 'qtools.plugin/1', event: 'host.activate', payload: launch.activation });
      } catch (error) {
        close(`插件启动失败：${String(error)}`);
      }
      return;
    }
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
  }, [close, launch, name, respondError]);

  const onFrameLoad = useCallback(() => {
    if (closed.current || port.current) return;
    const channel = new MessageChannel();
    port.current = channel.port1;
    channel.port1.onmessage = event => {
      void handleRequest(channel.port1, event.data as WireMessage);
    };
    channel.port1.start();
    frame.current?.contentWindow?.postMessage({ type: 'qtools:init' }, '*', [channel.port2]);
    window.setTimeout(() => {
      if (!ready.current && !closed.current) close('插件启动超时，入口脚本没有完成与 Qtools 的连接。');
    }, 10_000);
  }, [close, handleRequest]);

  useEvent<string>('plugin-revoked', pluginId => {
    if (pluginId !== launch.runtime.manifest.id) return;
    close('插件已停用或权限已撤销。');
    onError('插件已停用或权限已撤销，会话已结束。');
  });

  useEffect(() => () => {
    closed.current = true;
    port.current?.close();
    port.current = null;
    void request('end_plugin_session', { sessionId: launch.activation.sessionId }).catch(() => {});
  }, [launch.activation.sessionId]);

  return <section className="plugin-view" aria-label={name}>
    <header className="plugin-header" onMouseDown={event => {
      const target = event.target;
      if (desktop && event.button === 0 && !(target instanceof HTMLElement && target.closest('button, .window-controls'))) {
        void getCurrentWindow().startDragging();
      }
    }} onDragStart={event => { event.preventDefault(); }}>
      <button className="icon-button" aria-label="返回搜索" title="返回搜索" onClick={() => close()}><ArrowLeft size={18} /></button>
      <strong>{name}</strong><span className="badge">隔离插件</span>
      <WindowControls />
    </header>
    {failed ? <div className="plugin-failure" role="alert"><AlertTriangle size={21} /><strong>插件无法继续运行</strong><span>{failed}</span><button className="button small" onClick={onBack}>返回搜索</button></div>
      : <div className="plugin-frame-wrap">
        {connecting && <div className="plugin-loading"><LoaderCircle className="spin" size={20} /><span>正在启动 {name}…</span></div>}
        <iframe ref={frame} title={name} sandbox="allow-scripts" referrerPolicy="no-referrer" src={source} onLoad={onFrameLoad} />
      </div>}
  </section>;
}
