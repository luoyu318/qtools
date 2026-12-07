import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowUpRight, AlertTriangle, LoaderCircle } from 'lucide-react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { WindowControls } from '../components/WindowControls';
import { PluginIcon } from '../components/PluginIcon';
import { PluginPermissionDialog } from './PluginPermissionDialog';
import { desktop, errorText, request } from '../services/api';
import { useEvent } from '../hooks';
import type { PluginContext, PluginGrant, PluginLaunch, PluginPermission, Preferences } from '../types';

type WireMessage = { protocol?: string; id?: unknown; method?: string; params?: unknown };

function permissionFor(launch: PluginLaunch, id: string): PluginPermission | undefined {
  return launch.runtime.manifest.permissions?.find(permission => permission.id === id);
}

export function pluginFailure(error: unknown): { code: string; message: string } {
  let value: unknown = error;
  if (typeof value === 'string' && value.trim().startsWith('{')) { try { value = JSON.parse(value); } catch { /* Legacy plain-text errors remain supported. */ } }
  if (value && typeof value === 'object' && 'code' in value && 'message' in value
    && typeof value.code === 'string' && /^E_[A-Z_]+$/.test(value.code) && typeof value.message === 'string') return { code: value.code, message: value.message };
  const message = errorText(error);
  return { code: 'E_INTERNAL', message };
}

function resolvedTheme(theme: string) {
  return theme === 'dark' || theme === 'light' ? theme : window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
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
  const pendingConsent = useRef<{ resolve: (grant: PluginGrant | null) => void } | null>(null);
  const nativeConfirming = useRef(false);
  const suspension = useRef(false);
  const suspensionGeneration = useRef(0);
  const seenRequestId = useRef(0);
  const callbacks = useRef({ onBack, onError });
  callbacks.current = { onBack, onError };
  const [failed, setFailed] = useState('');
  const [connecting, setConnecting] = useState(true);
  const [busy, setBusy] = useState(false);
  const [contextBusy, setContextBusy] = useState(false);
  const [consent, setConsent] = useState<{ permission: PluginPermission; scope: Record<string, unknown> } | null>(null);
  const preferences = useRef({ theme: launch.activation.theme, accentColor: launch.activation.accentColor });
  const source = launch.runtimeUrl;
  const name = launch.runtime.manifest.name;
  const title = detached
    ? launch.runtime.manifest.contributes.commands.find(command => command.id === launch.activation.commandId)?.title || name
    : name;
  const protocol = launch.runtime.manifest.manifestVersion === 2 ? 'qtools.plugin/2' : 'qtools.plugin/1';

  const emit = useCallback((event: string, payload: unknown) => {
    if (closed.current) return;
    try { port.current?.postMessage({ protocol, event, payload }); } catch { /* Closed transport. */ }
  }, [protocol]);

  const setSuspended = useCallback(async (next: boolean) => {
    if (!ready.current || closed.current || moving.current || suspension.current === next) return;
    suspension.current = next;
    const generation = ++suspensionGeneration.current;
    try {
      await request('set_plugin_session_suspended', { sessionId: launch.activation.sessionId, suspended: next });
      if (generation === suspensionGeneration.current && !closed.current) emit(next ? 'host.suspend' : 'host.resume', { reason: next ? 'hidden' : 'shown' });
    } catch (error) {
      if (generation === suspensionGeneration.current) suspension.current = !next;
      // A disappearing or transferring source may no longer own the session.
      // This must not prevent its back/close/transfer actions.
      if (!closed.current && !moving.current && !['E_CONTEXT_EXPIRED', 'E_PERMISSION_DENIED'].includes(pluginFailure(error).code)) callbacks.current.onError(pluginFailure(error).message);
    }
  }, [emit, launch.activation.sessionId]);

  const disconnect = useCallback(() => {
    clearTimeout(startupTimer.current);
    port.current?.close(); port.current = null;
    statePort.current?.close(); statePort.current = null;
    for (const pending of stateRequests.current.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('插件连接已关闭。'));
    }
    stateRequests.current.clear();
    pendingConsent.current?.resolve(null); pendingConsent.current = null;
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
    try { channel?.postMessage({ protocol, event: 'host.dispose', payload: { reason: error ? 'error' : 'closed' } }); } catch { /* The sandbox may already be gone. */ }
    setConsent(null);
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
  }, [disconnect, launch.activation.sessionId, launch.viewState, protocol]);

  const respondError = useCallback((channel: MessagePort, id: string, error: unknown) => {
    if (closed.current) return;
    channel.postMessage({ protocol, id, ok: false, error: pluginFailure(error) });
  }, [protocol]);

  const handleRequest = useCallback(async (channel: MessagePort, message: WireMessage) => {
    if (!message || message.protocol !== protocol || typeof message.id !== 'string' || message.id.length > 64) return;
    const id = message.id;
    const method = message.method ?? '';
    const params = message.params && typeof message.params === 'object' && !Array.isArray(message.params) ? { ...message.params as Record<string, unknown> } : {};
    if (method === 'plugin.ready') {
      if (ready.current || startup.current || closed.current) return;
      startup.current = (async () => {
        try {
          channel.postMessage({ protocol, event: 'host.activate', payload: { ...launch.activation, theme: resolvedTheme(preferences.current.theme), accentColor: preferences.current.accentColor } });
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
      respondError(channel, id, { code: 'E_CONTEXT_EXPIRED', message: '插件会话尚未就绪或已结束。' });
      return;
    }
    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)) || Number(id) <= seenRequestId.current) {
      respondError(channel, id, { code: 'E_INVALID_PARAMS', message: '插件请求编号无效。' });
      return;
    }
    seenRequestId.current = Number(id);
    try {
      if (typeof method !== 'string' || !method || method.length > 80) throw { code: 'E_INVALID_PARAMS', message: '插件请求方法无效。' };
      if (message.params !== undefined && (!message.params || typeof message.params !== 'object' || Array.isArray(message.params))) throw { code: 'E_INVALID_PARAMS', message: '插件请求参数必须是对象。' };
      if (new TextEncoder().encode(JSON.stringify(params)).byteLength > 256 * 1024) throw { code: 'E_TOO_LARGE', message: '插件请求超过 256 KB。' };
    } catch (error) { respondError(channel, id, error); return; }
    if (method === 'clipboard.readText' && protocol === 'qtools.plugin/1') {
      const permission = permissionFor(launch, 'clipboard.readText');
      if (!permission || !launch.grantedPermissions.includes(permission.id)
        || !window.confirm(`${name} 请求读取当前剪贴板文本。\n用途：${permission.reason}\n\n是否允许本次读取？`)) {
        respondError(channel, id, { code: 'E_PERMISSION_DENIED', message: '剪贴板读取未获本次确认。' });
        return;
      }
    }
    if (method === 'shell.openUrl') {
      const permission = permissionFor(launch, 'shell.openUrl');
      const url = typeof params.url === 'string' ? params.url : '';
      if (!permission || (protocol === 'qtools.plugin/1' && !launch.grantedPermissions.includes(permission.id))
        || !window.confirm(`${name} 请求打开网页：\n${url}\n用途：${permission.reason}\n\n是否打开？`)) {
        respondError(channel, id, { code: 'E_PERMISSION_DENIED', message: '打开网址未获本次确认。' });
        return;
      }
    }
    if (method === 'fs.delete') {
      delete params.confirmed;
      if (params.permanent === true || params.recursive === true) {
        if (!window.confirm(`${name} 请求${params.permanent ? '永久' : '递归'}删除文件。\n目标：${String(params.path ?? params.ref ?? '')}\n${params.recursive ? '包含目录下的所有内容。\n' : ''}此操作可能无法恢复，是否继续？`)) {
          respondError(channel, id, { code: 'E_CANCELLED', message: '用户取消了删除。' }); return;
        }
        params.confirmed = true;
      }
    }
    if (method === 'process.execute') {
      if (nativeConfirming.current || pendingConsent.current) { respondError(channel, id, { code: 'E_RATE_LIMITED', message: '请先完成当前授权确认。' }); return; }
      nativeConfirming.current = true;
      delete params.confirmed;
      delete params.sha256;
      try {
        const details = await request<{ executable: string; sha256: string; args: string[]; cwd: string | null }>('get_plugin_execution_details', {
          sessionId: launch.activation.sessionId, executable: params.executable, args: params.args ?? [], cwd: params.cwd ?? null,
        });
        if (closed.current) return;
        if (!details || typeof details.sha256 !== 'string') throw { code: 'E_INVALID_PARAMS', message: '无法确认本机程序内容。' };
        const input = typeof params.input === 'string' ? params.input : '';
        if (!window.confirm(`${name} 请求执行本机程序。\n程序：${details.executable}\nSHA-256：${details.sha256}\n参数：${JSON.stringify(details.args)}\n工作目录：${details.cwd ?? '(默认)'}\n标准输入：${input.length} 个字符${input ? `\n${input.slice(0, 4096)}${input.length > 4096 ? '\n（其余内容未展开）' : ''}` : ''}\n\n该程序以当前用户权限运行，不受插件文件或网络范围约束。是否执行？`)) {
          respondError(channel, id, { code: 'E_CANCELLED', message: '用户取消了程序执行。' }); return;
        }
        params.executable = details.executable; params.args = details.args; params.cwd = details.cwd; params.sha256 = details.sha256;
      } catch (error) {
        respondError(channel, id, error); return;
      } finally {
        nativeConfirming.current = false;
      }
      params.confirmed = true;
    }
    try {
      let result = await request<unknown>('plugin_request', {
        sessionId: launch.activation.sessionId,
        requestId: id,
        method,
        params,
      });
      if (method === 'permissions.request' && protocol === 'qtools.plugin/2') {
        const permission = permissionFor(launch, typeof params.permission === 'string' ? params.permission : '');
        if (!permission) throw { code: 'E_PERMISSION_DENIED', message: '插件没有声明此权限。' };
        if (pendingConsent.current || nativeConfirming.current) throw { code: 'E_RATE_LIMITED', message: '请先完成当前权限请求。' };
        const grant = await new Promise<PluginGrant | null>(resolve => {
          pendingConsent.current = { resolve };
          const scope = params.scope && typeof params.scope === 'object' && !Array.isArray(params.scope) ? params.scope as Record<string, unknown> : {};
          setConsent({ permission, scope });
        });
        if (!grant || closed.current) throw { code: 'E_PERMISSION_DENIED', message: '未授予此权限。' };
        result = grant;
        emit('host.permissionsChanged', { permission: permission.id });
      }
      if (method === 'context.selectFiles' || method === 'context.selectImage') emit('host.context', result);
      if (!closed.current) channel.postMessage({ protocol, id, ok: true, result });
    } catch (error) {
      respondError(channel, id, error);
    }
  }, [close, emit, launch, name, protocol, respondError, stateRequest]);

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
      if (message?.event === 'runtime.escape') {
        if (!detached && !moving.current && !pendingConsent.current && !nativeConfirming.current) close();
        return;
      }
      if (message?.event === 'runtime.report' && message.payload && typeof message.payload === 'object') {
        const { kind, name: errorName, source: sourceFile, line, column, level, argumentCount } = message.payload;
        void request('record_plugin_diagnostic', { sessionId: launch.activation.sessionId, payload: { kind, name: errorName, source: sourceFile, line, column, level, argumentCount } }).catch(() => {});
        return;
      }
      if (!message || typeof message.id !== 'string') return;
      const pending = stateRequests.current.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer); stateRequests.current.delete(message.id);
      if (message.ok === true) pending.resolve(message.state);
      else pending.reject(new Error(typeof message.error === 'string' ? message.error : '插件界面迁移失败。'));
    };
    stateChannel.port1.start();
    frame.current?.contentWindow?.postMessage({ type: 'qtools:state-init', escapeToHost: !detached }, '*', [stateChannel.port2]);
    frame.current?.contentWindow?.postMessage({ type: 'qtools:init', protocol }, '*', [channel.port2]);
    startupTimer.current = setTimeout(() => {
      if (!ready.current && !closed.current) close('插件启动超时，入口脚本没有完成与 Qtools 的连接。');
    }, 10_000);
  }, [close, detached, handleRequest, launch.activation.sessionId, protocol]);

  const detach = async () => {
    if (!ready.current || closed.current || moving.current) return;
    moving.current = true; setBusy(true);
    try {
      const viewState = await stateRequest('snapshot');
      if (closed.current) return;
      await request('open_plugin_window', { sessionId: launch.activation.sessionId, viewState });
      // The backend commits only after the target has restored its view and
      // reported ready. Cancellation leaves this iframe and its inputs intact.
    } catch (error) {
      moving.current = false; setBusy(false);
      callbacks.current.onError(errorText(error));
    }
  };

  const selectContext = async (kind: 'files' | 'image') => {
    if (!ready.current || closed.current || contextBusy) return;
    setContextBusy(true);
    try {
      const context = await request<PluginContext | null>('select_plugin_context', { sessionId: launch.activation.sessionId, kind });
      if (context && !closed.current) emit('host.context', context);
    } catch (error) { callbacks.current.onError(pluginFailure(error).message); }
    finally { setContextBusy(false); }
  };

  useEvent<Preferences>('preferences-changed', next => {
    preferences.current = { theme: next.theme, accentColor: next.accentColor };
    if (ready.current) emit('host.themeChanged', { theme: resolvedTheme(next.theme), accentColor: next.accentColor });
  });
  useEvent('launcher-shown', () => { if (!detached) void setSuspended(false); });
  useEvent('launcher-hidden', () => { if (!detached) void setSuspended(true); });
  useEvent<{ pluginId: string; permission?: string } | string>('plugin-permissions-changed', payload => {
    const pluginId = typeof payload === 'string' ? payload : payload.pluginId;
    if (pluginId === launch.runtime.manifest.id && ready.current) emit('host.permissionsChanged', typeof payload === 'string' ? {} : payload);
  });

  useEffect(() => {
    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    const themeChanged = () => { if (ready.current && preferences.current.theme === 'system') emit('host.themeChanged', { theme: resolvedTheme('system'), accentColor: preferences.current.accentColor }); };
    const visibilityChanged = () => { void setSuspended(document.hidden); };
    media?.addEventListener('change', themeChanged);
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => { media?.removeEventListener('change', themeChanged); document.removeEventListener('visibilitychange', visibilityChanged); };
  }, [emit, setSuspended]);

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
        if (!alreadyClosed) emit('host.dispose', { reason: 'closed' });
        closed.current = true;
        disconnect();
        if (!alreadyClosed) void request(!ready.current && launch.viewState != null ? 'cancel_plugin_transfer' : 'end_plugin_session', { sessionId: launch.activation.sessionId }).catch(() => {});
      }, 0);
    };
  }, [disconnect, emit, launch.activation.sessionId, launch.viewState]);

  return <section className={`plugin-view ${detached ? 'is-detached' : 'is-embedded'}`} aria-label={title}>
    <header className="plugin-header" onMouseDown={event => {
      const target = event.target;
      if (!desktop || event.button !== 0) return;
      if (target instanceof Element && target.closest('button, .window-controls')) return;
      void getCurrentWindow().startDragging().catch(error => callbacks.current.onError(errorText(error)));
    }} onDragStart={event => { event.preventDefault(); }}>
      {!detached && <button className="icon-button" aria-label="返回搜索" title="返回搜索" disabled={busy} onClick={() => close()}><ArrowLeft size={18} /></button>}
      <PluginIcon icon={launch.runtime.icon} className="plugin-header-icon" size={17} /><strong>{title}</strong>
      <div className="plugin-header-actions">
        {!detached && <button className="button small detach-button" onClick={() => void detach()} disabled={connecting || busy || Boolean(failed)}>
          <ArrowUpRight size={15} />{busy ? '正在迁移…' : '独立窗口'}
        </button>}
        {detached && <WindowControls />}
      </div>
    </header>
    {protocol === 'qtools.plugin/2' && (permissionFor(launch, 'context.files.selected') || permissionFor(launch, 'context.image')) && <div className="plugin-context-actions">
      {permissionFor(launch, 'context.files.selected') && <button className="button small" disabled={connecting || busy || contextBusy} onClick={() => void selectContext('files')}>添加文件</button>}
      {permissionFor(launch, 'context.image') && <button className="button small" disabled={connecting || busy || contextBusy} onClick={() => void selectContext('image')}>添加图片</button>}
      <span className="helper">只向插件提供本次选择的内容</span>
    </div>}
    {failed ? <div className="plugin-failure" role="alert"><AlertTriangle size={21} /><strong>插件无法继续运行</strong><span>{failed}</span><button className="button small" onClick={onBack}>返回搜索</button></div>
      : <div className="plugin-frame-wrap">
        {connecting && <div className="plugin-loading"><LoaderCircle className="spin" size={20} /><span>正在启动 {title}…</span></div>}
        {busy && <div className="plugin-loading plugin-moving"><LoaderCircle className="spin" size={20} /><span>正在切换窗口…</span></div>}
        <iframe ref={frame} title={title} sandbox="allow-scripts" referrerPolicy="no-referrer" src={source} onLoad={onFrameLoad} inert={busy || Boolean(consent)} />
      </div>}
    {consent && <PluginPermissionDialog key={`${consent.permission.id}-${consent.scope.kind || ''}`} name={name} version={launch.runtime.manifest.version} packageHash={launch.runtime.packageHash} permission={consent.permission} proposed={consent.scope} session sessionId={launch.activation.sessionId} pluginId={launch.runtime.manifest.id}
      hasNetworkAndFiles={Boolean(permissionFor(launch, 'network.request') && (permissionFor(launch, 'fs.read') || permissionFor(launch, 'context.files.selected')))}
      onApprove={async spec => {
        const grant = await request<PluginGrant>('grant_plugin_permission', { pluginId: launch.runtime.manifest.id, sessionId: launch.activation.sessionId, spec });
        const pending = pendingConsent.current; pendingConsent.current = null; setConsent(null); pending?.resolve(grant);
      }}
      onCancel={() => { const pending = pendingConsent.current; pendingConsent.current = null; setConsent(null); pending?.resolve(null); }} />}
  </section>;
}
