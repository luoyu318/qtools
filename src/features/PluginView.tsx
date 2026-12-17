import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowUpRight, AlertTriangle, Bug, LoaderCircle, PanelTop, RefreshCw } from 'lucide-react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { WindowControls } from '../components/WindowControls';
import { PluginIcon } from '../components/PluginIcon';
import { PluginRuntimePanel } from './PluginRuntimePanel';
import { desktop, errorText, request } from '../services/api';
import { createPluginFileDrop, frameDragGeometry, type NativePluginFileDrag, type PluginDropResult } from '../services/plugin-file-drop';
import { useEvent } from '../hooks';
import type { PluginActivation, PluginLaunch, PluginWindowFrame, PluginWindowState, Preferences } from '../types';

type WireMessage = { protocol?: string; id?: unknown; method?: string; params?: unknown };
type DevBinding = { generation: number; viewId: string; pluginSessionId: string };
type DevUiRequest = { requestId: string; generation: number; viewId: string; method: 'inspect' | 'action'; params?: Record<string, unknown> };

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

type PluginViewProps = {
  launch: PluginLaunch; detached?: boolean; windowFrame?: PluginWindowFrame; onWindowFrameChanged?: (frame: PluginWindowFrame) => void;
  devBinding?: DevBinding; onBack: (sessionId: string) => void; onError: (message: string) => void;
};

export function PluginView(props: PluginViewProps) {
  const [current, setCurrent] = useState(props.launch);
  const [refreshing, setRefreshing] = useState(false);
  const [developmentError, setDevelopmentError] = useState('');
  const refreshingRef = useRef(false);
  const queuedRefresh = useRef(false);
  const mounted = useRef(false);
  const currentRef = useRef(current);
  currentRef.current = current;
  const applyActivation = useCallback((activation: PluginActivation) => {
    const latest = currentRef.current;
    if (activation.sessionId !== latest.activation.sessionId || !activation.activationId
      || activation.activationId === latest.activation.activationId) return;
    const next = { ...latest, activation };
    currentRef.current = next;
    setCurrent(next);
  }, []);
  useEvent<PluginActivation>('plugin-reactivated', applyActivation);
  useEvent('tauri://focus', () => {
    if (!desktop) return;
    const latest = currentRef.current;
    void request<PluginLaunch>('get_plugin_session_launch', { sessionId: latest.activation.sessionId })
      .then(launch => {
        if (mounted.current && currentRef.current.activation === latest.activation) applyActivation(launch.activation);
      })
      .catch(() => {});
  });
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; queuedRefresh.current = false; };
  }, []);
  useEffect(() => { setCurrent(props.launch); setDevelopmentError(''); }, [props.launch]);
  const reload = useCallback(async () => {
    if (!mounted.current) return;
    if (refreshingRef.current) { queuedRefresh.current = true; return; }
    const launch = currentRef.current;
    if (!launch.development) return;
    refreshingRef.current = true;
    setRefreshing(true);
    try {
      const next = await request<PluginLaunch>('dev_run_project', {
        projectId: launch.development.projectId, commandId: launch.activation.commandId, text: launch.activation.query,
        expectedSessionId: launch.activation.sessionId,
      });
      if (mounted.current && currentRef.current.activation.sessionId === launch.activation.sessionId) {
        currentRef.current = next;
        setCurrent(next); setDevelopmentError('');
      }
    } catch (error) {
      if (mounted.current && currentRef.current.activation.sessionId === launch.activation.sessionId) setDevelopmentError(errorText(error));
    }
    finally {
      refreshingRef.current = false;
      if (!mounted.current) return;
      setRefreshing(false);
      if (queuedRefresh.current) { queuedRefresh.current = false; void reload(); }
    }
  }, []);
  useEvent<{ pluginId: string }>('dev-source-changed', event => {
    if (event.pluginId === currentRef.current.runtime.manifest.id && currentRef.current.development) void reload();
  });
  useEvent<{ pluginId?: string; projectId?: string; message?: string; error?: string }>('dev-project-error', event => {
    const launch = currentRef.current;
    if (launch.development && (event.pluginId === launch.runtime.manifest.id || event.projectId === launch.development.projectId)) setDevelopmentError(event.message || event.error || '源码检查失败。');
  });
  useEvent<{ sessionId: string }>('dev-session-ended', event => {
    if (currentRef.current.development && event.sessionId === currentRef.current.activation.sessionId) props.onBack(event.sessionId);
  });
  const debug = useCallback(() => {
    void request('dev_open_devtools', { sessionId: currentRef.current.activation.sessionId }).catch(error => props.onError(errorText(error)));
  }, [props.onError]);
  useEffect(() => {
    if (!current.development) return;
    const keydown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'i') { event.preventDefault(); debug(); }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'r') { event.preventDefault(); void reload(); }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [current.development, debug, reload]);
  const binding = current.development?.activeView || props.devBinding;
  return <>
    {developmentError && <div className="notice error" role="alert">源码更新失败：{developmentError}</div>}
    <PluginViewContent key={current.activation.sessionId} {...props} launch={current} devBinding={binding || undefined}
      developmentReload={current.development ? reload : undefined} developmentDebug={current.development ? debug : undefined} developmentRefreshing={refreshing} />
  </>;
}

function PluginViewContent({ launch, detached = false, windowFrame, onWindowFrameChanged, devBinding, onBack, onError, developmentReload, developmentDebug, developmentRefreshing }: PluginViewProps & {
  developmentReload?: () => Promise<void>; developmentDebug?: () => void; developmentRefreshing: boolean;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const port = useRef<MessagePort | null>(null);
  const activationRef = useRef(launch.activation);
  activationRef.current = launch.activation;
  const sentActivationId = useRef<string | undefined>(undefined);
  const ready = useRef(false);
  const closed = useRef(false);
  const statePort = useRef<MessagePort | null>(null);
  const stateSequence = useRef(0);
  const stateRequests = useRef(new Map<string, { resolve: (state: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>());
  const startup = useRef<Promise<void> | null>(null);
  const startupTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const disposeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const moving = useRef(false);
  const hostDialogOpen = useRef(document.documentElement.dataset.qtoolsHostDialogOpen === 'true');
  const suspension = useRef(false);
  const suspensionGeneration = useRef(0);
  const seenRequestId = useRef(0);
  const callbacks = useRef({ onBack, onError, onWindowFrameChanged });
  callbacks.current = { onBack, onError, onWindowFrameChanged };
  const [failed, setFailed] = useState('');
  const [connecting, setConnecting] = useState(true);
  const [busy, setBusy] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(hostDialogOpen.current);
  const [localFrame, setLocalFrame] = useState<PluginWindowFrame>(launch.runtime.manifest.window?.frame ?? 'host');
  const [nativeState, setNativeState] = useState<PluginWindowState | null>(null);
  const nativeStateRevision = useRef(0);
  const preferences = useRef({ theme: launch.activation.theme, accentColor: launch.activation.accentColor });
  const source = launch.runtimeUrl;
  const name = launch.runtime.manifest.name;
  const title = detached
    ? launch.runtime.manifest.contributes.commands.find(command => command.id === launch.activation.commandId)?.title || name
    : name;
  const detachShortcut = /Mac|iPhone|iPad|iPod/.test(navigator.platform) ? '⌘D' : 'Ctrl+D';
  const protocol = `qtools.plugin/${launch.runtime.manifest.manifestVersion}`;
  const headless = !launch.runtime.manifest.entry;
  const canDetach = !detached && !headless;
  const customFrame = detached && (windowFrame ?? localFrame) === 'custom';

  const emit = useCallback((event: string, payload: unknown) => {
    if (closed.current) return;
    try { port.current?.postMessage({ protocol, event, payload }); } catch { /* Closed transport. */ }
  }, [protocol]);

  useEvent<{ sessionId: string; event: string; payload: unknown }>('plugin-runtime-event', message => {
    if (message.sessionId !== launch.activation.sessionId || !ready.current || moving.current || suspension.current || headless) return;
    if (message.event === 'backend.event' || message.event.startsWith('host.')) emit(message.event, message.payload);
  });
  useEvent<PluginActivation>('plugin-reactivated', activation => {
    if (activation.sessionId !== launch.activation.sessionId || !activation.activationId) return;
    activationRef.current = activation;
    if (ready.current && sentActivationId.current !== activation.activationId) {
      emit('host.activate', { ...activation, theme: resolvedTheme(preferences.current.theme), accentColor: preferences.current.accentColor });
      sentActivationId.current = activation.activationId;
    }
  });

  const dropController = useRef<ReturnType<typeof createPluginFileDrop> | null>(null);
  const dropAvailable = useCallback(() => ready.current && !closed.current && !moving.current && !suspension.current
    && !hostDialogOpen.current && !document.hidden && !headless, [headless]);
  useEffect(() => {
    if (!desktop || headless || launch.runtime.manifest.manifestVersion < 2) return;
    const controller = createPluginFileDrop({
      available: dropAvailable,
      geometry: () => frameDragGeometry(frame.current),
      pixelRatio: () => window.devicePixelRatio || 1,
      emit: payload => emit('host.fileDragDrop', payload),
      resolve: dropId => request<PluginDropResult>('resolve_plugin_file_drop', { sessionId: launch.activation.sessionId, dropId }),
      onError: error => {
        if (!['E_CONTEXT_EXPIRED', 'E_PERMISSION_DENIED', 'E_CANCELLED'].includes(pluginFailure(error).code)) callbacks.current.onError(pluginFailure(error).message);
      },
    });
    dropController.current = controller;
    return () => { controller.dispose(); if (dropController.current === controller) dropController.current = null; };
  }, [dropAvailable, emit, headless, launch.activation.sessionId, launch.runtime.manifest.manifestVersion]);
  useEvent<NativePluginFileDrag>('plugin-native-file-drag', payload => {
    if (payload.sessionId === launch.activation.sessionId) dropController.current?.receive(payload);
  });
  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const reset = () => dropController.current?.reset('geometry-changed');
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(reset) : null;
    observer?.observe(element);
    window.addEventListener('scroll', reset, true);
    return () => { observer?.disconnect(); window.removeEventListener('scroll', reset, true); };
  }, []);

  const refreshWindowState = useCallback(async () => {
    if (!desktop || !ready.current || closed.current || moving.current || headless || launch.runtime.manifest.manifestVersion < 2) return;
    const revision = ++nativeStateRevision.current;
    try {
      const state = await request<PluginWindowState>('get_plugin_window_state', { sessionId: launch.activation.sessionId });
      if (state && revision === nativeStateRevision.current && !closed.current && !moving.current && ready.current) {
        setLocalFrame(state.frame);
        callbacks.current.onWindowFrameChanged?.(state.frame);
        setNativeState(state);
        emit('host.windowStateChanged', state);
      }
    } catch { /* Source views can lose ownership while a native event is queued. */ }
  }, [emit, headless, launch.activation.sessionId, launch.runtime.manifest.manifestVersion]);
  useEffect(() => { if (!connecting) void refreshWindowState(); }, [connecting, refreshWindowState]);
  const geometryChanged = () => { dropController.current?.reset('geometry-changed'); void refreshWindowState(); };
  useEvent('tauri://move', geometryChanged);
  useEvent('tauri://resize', geometryChanged);
  useEvent('tauri://scale-change', geometryChanged);
  useEvent('tauri://focus', () => { void refreshWindowState(); });
  useEvent('tauri://blur', () => { void refreshWindowState(); });
  useEvent<{ sessionId: string }>('plugin-window-state-changed', value => {
    if (value.sessionId === launch.activation.sessionId) void refreshWindowState();
  });
  useEvent<{ sessionId: string; frame: PluginWindowFrame }>('plugin-window-frame-changed', value => {
    if (value.sessionId !== launch.activation.sessionId) return;
    dropController.current?.reset('geometry-changed');
    nativeStateRevision.current += 1;
    setLocalFrame(value.frame); callbacks.current.onWindowFrameChanged?.(value.frame); void refreshWindowState();
  });
  const changeWindowFrame = useCallback(async (next: PluginWindowFrame) => {
    if (!detached || closed.current || moving.current || hostDialogOpen.current) return;
    try {
      dropController.current?.reset('geometry-changed');
      const state = await request<PluginWindowState>('set_plugin_window_frame', { sessionId: launch.activation.sessionId, frame: next });
      if (!closed.current && state) {
        nativeStateRevision.current += 1; setLocalFrame(state.frame); setNativeState(state);
        callbacks.current.onWindowFrameChanged?.(state.frame); emit('host.windowStateChanged', state);
      }
    } catch (error) { if (!closed.current) callbacks.current.onError(errorText(error)); }
  }, [detached, emit, launch.activation.sessionId]);
  const restoreWindowFrame = useCallback(() => changeWindowFrame('host'), [changeWindowFrame]);
  useEffect(() => {
    if (!detached) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'F12' && event.ctrlKey && event.altKey && event.shiftKey && !event.isComposing) {
        event.preventDefault(); void restoreWindowFrame();
      }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [detached, restoreWindowFrame]);

  const setSuspended = useCallback(async (next: boolean) => {
    if (!ready.current || closed.current || moving.current || suspension.current === next) return;
    suspension.current = next;
    if (next) dropController.current?.reset('suspended');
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
    dropController.current?.reset('closed');
    closed.current = true;
    const channel = port.current;
    try { channel?.postMessage({ protocol, event: 'host.dispose', payload: { reason: error ? 'error' : 'closed' } }); } catch { /* The sandbox may already be gone. */ }
    disconnect();
    if (!ready.current && launch.viewState != null) {
      void request('cancel_plugin_transfer', { sessionId: launch.activation.sessionId }).catch(() => {});
      if (error) callbacks.current.onError(error);
      callbacks.current.onBack(launch.activation.sessionId);
      return;
    }
    if (error && detached) {
      void (async () => {
        try {
          const state = await request<PluginWindowState>('set_plugin_window_frame', { sessionId: launch.activation.sessionId, frame: 'host' });
          nativeStateRevision.current += 1;
          setLocalFrame('host'); setNativeState(state);
          callbacks.current.onWindowFrameChanged?.('host');
          setFailed(error);
        } catch (failure) {
          callbacks.current.onError(`${error}（恢复宿主标题栏失败：${pluginFailure(failure).message}）`);
          callbacks.current.onBack(launch.activation.sessionId);
        } finally {
          void request('end_plugin_session', { sessionId: launch.activation.sessionId }).catch(() => {});
        }
      })();
      return;
    }
    void request('end_plugin_session', { sessionId: launch.activation.sessionId }).catch(() => {});
    if (error) setFailed(error);
    else callbacks.current.onBack(launch.activation.sessionId);
  }, [detached, disconnect, launch.activation.sessionId, launch.viewState, protocol]);

  const respondError = useCallback((channel: MessagePort, id: string, error: unknown) => {
    if (closed.current) return;
    channel.postMessage({ protocol, id, ok: false, error: pluginFailure(error) });
  }, [protocol]);

  const detach = useCallback(async () => {
    if (!canDetach || !ready.current || closed.current || moving.current || hostDialogOpen.current) return;
    dropController.current?.reset('moving');
    moving.current = true; setBusy(true);
    try {
      const viewState = await stateRequest('snapshot');
      if (closed.current) return;
      await request('open_plugin_window', { sessionId: launch.activation.sessionId, viewState });
    } catch (error) {
      moving.current = false; setBusy(false);
      callbacks.current.onError(errorText(error));
    }
  }, [canDetach, launch.activation.sessionId, stateRequest]);

  useEvent('plugin-tray-event', value => emit('tray.event', value));
  useEvent('plugin-close-request', value => emit('host.closeRequested', value));
  useEvent('plugin-close-timeout', () => {
    if (detached && window.confirm('插件未及时响应，是否强制关闭窗口？')) {
      void request('desktop_control', { pluginId: launch.runtime.manifest.id, actionName: 'forceCurrent', value: null });
    }
  });
  const handleRequest = useCallback(async (channel: MessagePort, message: WireMessage) => {
    if (!message || message.protocol !== protocol || typeof message.id !== 'string' || message.id.length > 64) return;
    const id = message.id;
    const method = message.method ?? '';
    const params = message.params && typeof message.params === 'object' && !Array.isArray(message.params) ? { ...message.params as Record<string, unknown> } : {};
    if (method === 'plugin.ready') {
      if (ready.current || startup.current || closed.current) return;
      startup.current = (async () => {
        try {
          try {
            const requestedActivation = activationRef.current;
            const latest = await request<PluginLaunch>('get_plugin_session_launch', { sessionId: launch.activation.sessionId });
            if (activationRef.current === requestedActivation && latest?.activation?.sessionId === launch.activation.sessionId) activationRef.current = latest.activation;
          } catch { /* The activation already included with this launch remains valid. */ }
          const initialActivation = activationRef.current;
          channel.postMessage({ protocol, event: 'host.activate', payload: { ...initialActivation, theme: resolvedTheme(preferences.current.theme), accentColor: preferences.current.accentColor } });
          sentActivationId.current = initialActivation.activationId;
          await stateRequest(launch.viewState == null ? 'ready' : 'restore', launch.viewState ?? undefined);
          if (closed.current) return;
          await request('plugin_session_ready', { sessionId: launch.activation.sessionId });
          if (closed.current) return;
          ready.current = true;
          const latestActivation = activationRef.current;
          if (latestActivation.activationId && sentActivationId.current !== latestActivation.activationId) {
            emit('host.activate', { ...latestActivation, theme: resolvedTheme(preferences.current.theme), accentColor: preferences.current.accentColor });
            sentActivationId.current = latestActivation.activationId;
          }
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
    try {
      const result = method === 'window.detach' ? await detach() : await request<unknown>('plugin_request', {
        sessionId: launch.activation.sessionId,
        requestId: id,
        method,
        params,
      });
      if (method === 'context.selectFiles' || method === 'context.selectImage') emit('host.context', result);
      if (!closed.current) channel.postMessage({ protocol, id, ok: true, result });
      if (method.startsWith('window.') && method !== 'window.close') void refreshWindowState();
    } catch (error) {
      respondError(channel, id, error);
    }
  }, [close, detach, emit, launch, protocol, refreshWindowState, respondError, stateRequest]);

  useEffect(() => {
    if (!canDetach) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.ctrlKey === event.metaKey || event.altKey || event.shiftKey || event.isComposing || event.keyCode === 229
        || (event.code !== 'KeyD' && event.key.toLowerCase() !== 'd') || hostDialogOpen.current || !ready.current || closed.current) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) void detach();
    };
    window.addEventListener('keydown', keydown, true);
    return () => window.removeEventListener('keydown', keydown, true);
  }, [canDetach, detach]);

  const onFrameLoad = useCallback(() => {
    if (!closed.current && port.current && developmentReload) { void developmentReload(); return; }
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
      if (message?.event === 'runtime.detach') {
        void detach();
        return;
      }
      if (message?.event === 'runtime.escape') {
        if (!detached && !moving.current && !hostDialogOpen.current) close();
        return;
      }
      if (message?.event === 'runtime.development-reload' && developmentReload) { void developmentReload(); return; }
      if (message?.event === 'runtime.development-debug' && developmentDebug) { developmentDebug(); return; }
      if (message?.event === 'runtime.restore-window-frame') { void restoreWindowFrame(); return; }
      if (message?.event === 'runtime.report' && message.payload && typeof message.payload === 'object') {
        const { kind, name: errorName, source: sourceFile, line, column, level, argumentCount, developmentMessage } = message.payload;
        void request('record_plugin_diagnostic', { sessionId: launch.activation.sessionId, payload: { kind, name: errorName, source: sourceFile, line, column, level, argumentCount,
          ...(launch.development && typeof developmentMessage === 'string' ? { developmentMessage: developmentMessage.slice(0, 4096) } : {}),
        } }).catch(() => {});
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
    frame.current?.contentWindow?.postMessage({ type: 'qtools:state-init', escapeToHost: !detached, detachToHost: canDetach, restoreWindowFrame: detached, developmentConsole: Boolean(launch.development) }, '*', [stateChannel.port2]);
    frame.current?.contentWindow?.postMessage({ type: 'qtools:init', protocol }, '*', [channel.port2]);
    startupTimer.current = setTimeout(() => {
      if (!ready.current && !closed.current) close('插件启动超时，入口脚本没有完成与 Qtools 的连接。');
    }, 10_000);
  }, [canDetach, close, detach, detached, developmentReload, developmentDebug, handleRequest, launch.activation.sessionId, launch.development, protocol, restoreWindowFrame]);

  useEffect(() => {
    const activation = launch.activation;
    if (!ready.current || !activation.activationId || sentActivationId.current === activation.activationId) return;
    activationRef.current = activation;
    emit('host.activate', { ...activation, theme: resolvedTheme(preferences.current.theme), accentColor: preferences.current.accentColor });
    sentActivationId.current = activation.activationId;
  }, [emit, launch.activation]);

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
    const dialogVisibilityChanged = (event: Event) => {
      hostDialogOpen.current = (event as CustomEvent<boolean>).detail === true;
      if (hostDialogOpen.current) dropController.current?.reset('dialog');
      setDialogOpen(hostDialogOpen.current);
    };
    document.addEventListener('qtools:host-dialog-visibility', dialogVisibilityChanged);
    return () => document.removeEventListener('qtools:host-dialog-visibility', dialogVisibilityChanged);
  }, []);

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
    close('插件已停止。');
    onError('插件已停止，会话已结束。');
  });

  useEvent<string>('plugin-transfer-cancelled', sessionId => {
    if (sessionId !== launch.activation.sessionId || closed.current) return;
    if (!ready.current && launch.viewState != null) {
      closed.current = true; disconnect(); callbacks.current.onBack(launch.activation.sessionId);
    } else if (moving.current) {
      moving.current = false; setBusy(false);
      callbacks.current.onError('插件窗口切换未完成，当前内容已保留，请重试。');
    }
  });

  useEvent<DevUiRequest>('dev-ui-request', message => {
    if (!devBinding || !ready.current || closed.current || !frame.current?.contentWindow
      || launch.activation.sessionId !== devBinding.pluginSessionId
      || message.generation !== devBinding.generation || message.viewId !== devBinding.viewId
      || typeof message.requestId !== 'string' || !['inspect', 'action'].includes(message.method)) return;
    try {
      frame.current.contentWindow.postMessage({
        type: 'qtools:dev-control',
        requestId: message.requestId,
        generation: message.generation,
        viewId: message.viewId,
        operation: message.method,
        params: message.params && typeof message.params === 'object' ? message.params : {},
      }, '*');
    } catch (error) {
      void request('dev_bridge_reply', {
        requestId: message.requestId, generation: message.generation, viewId: message.viewId,
        error: errorText(error),
      }).catch(() => {});
    }
  });

  useEffect(() => {
    if (!devBinding) return;
    const respond = (event: MessageEvent) => {
      const message = event.data;
      if (event.source !== frame.current?.contentWindow || !message || message.type !== 'qtools:dev-result'
        || typeof message.requestId !== 'string' || message.generation !== devBinding.generation
        || message.viewId !== devBinding.viewId || !/^[\w-]{1,80}$/.test(message.requestId)) return;
      const result = message.error === undefined ? message.result : undefined;
      const error = typeof message.error === 'string' ? message.error.slice(0, 512) : undefined;
      void request('dev_bridge_reply', {
        requestId: message.requestId,
        generation: message.generation,
        viewId: message.viewId,
        result,
        error,
      }).catch(() => {});
    };
    window.addEventListener('message', respond);
    return () => window.removeEventListener('message', respond);
  }, [devBinding?.generation, devBinding?.viewId]);

  useEffect(() => {
    if (!headless) return;
    let active = true;
    void request('plugin_session_ready', { sessionId: launch.activation.sessionId }).then(() => {
      if (!active || closed.current) return;
      ready.current = true; setConnecting(false);
    }).catch(error => { if (active) close(`插件启动失败：${errorText(error)}`); });
    return () => { active = false; };
  }, [close, headless, launch.activation.sessionId]);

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

  return <section className={`plugin-view ${detached ? 'is-detached' : 'is-embedded'}${customFrame ? ' is-custom' : ''}`} aria-label={title}>
    {!customFrame && <header className="plugin-header" onMouseDown={event => {
      const target = event.target;
      if (!desktop || event.button !== 0) return;
      if (target instanceof Element && target.closest('button, .window-controls')) return;
      void getCurrentWindow().startDragging().catch(error => callbacks.current.onError(errorText(error)));
    }} onDragStart={event => { event.preventDefault(); }}>
      {!detached && <button className="icon-button" aria-label="返回搜索" title="返回搜索" disabled={busy} onClick={() => close()}><ArrowLeft size={18} /></button>}
      <PluginIcon icon={launch.runtime.icon} className="plugin-header-icon" size={17} /><strong>{title}</strong>
      {launch.development && <span className="developer-badge">开发中</span>}
      <div className="plugin-header-actions">
        {detached && !failed && launch.runtime.manifest.window?.frame === 'custom' && <button className="icon-button" aria-label="使用自绘标题栏" title="使用自绘标题栏" onClick={() => void changeWindowFrame('custom')}><PanelTop size={15} /></button>}
        {launch.development && <><button className="icon-button" aria-label="重载开发插件" title="重载开发插件（Ctrl+R）" disabled={developmentRefreshing} onClick={() => void developmentReload?.()}><RefreshCw size={15} className={developmentRefreshing ? 'spin' : ''} /></button><button className="icon-button" aria-label="调试开发插件" title="调试开发插件（Ctrl+Shift+I）" onClick={developmentDebug}><Bug size={15} /></button></>}
        {canDetach && <button type="button" className="icon-button detach-button" aria-label="独立窗口" title={busy ? '正在迁移到独立窗口…' : `独立窗口（${detachShortcut}）`} aria-busy={busy}
          onClick={() => void detach()} disabled={connecting || busy || Boolean(failed)}>
          <ArrowUpRight size={15} />
        </button>}
        {detached && <WindowControls allowAlwaysOnTop nativeState={nativeState} maximizable={nativeState?.maximizable ?? launch.runtime.manifest.window?.maximizable ?? true} onError={onError} onStateChanged={() => { void refreshWindowState(); }} />}
      </div>
    </header>}
    {failed ? <div className="plugin-failure" role="alert"><AlertTriangle size={21} /><strong>插件无法继续运行</strong><span>{failed}</span><button className="button small" onClick={() => onBack(launch.activation.sessionId)}>{detached ? '关闭窗口' : '返回搜索'}</button></div>
      : headless ? <div className="plugin-headless-view"><PluginRuntimePanel pluginId={launch.runtime.manifest.id} onError={onError} /><p>这个插件通过 Node 后台工作，没有需要显示的页面。</p></div> : <div className="plugin-frame-wrap">
        {connecting && <div className="plugin-loading"><LoaderCircle className="spin" size={20} /><span>正在启动 {title}…</span></div>}
        {busy && <div className="plugin-loading plugin-moving"><LoaderCircle className="spin" size={20} /><span>正在切换窗口…</span></div>}
        <iframe ref={frame} title={title} sandbox={launch.development?.mode === 'server' ? 'allow-scripts allow-same-origin' : 'allow-scripts'} referrerPolicy="no-referrer" src={source} onLoad={onFrameLoad} inert={busy || dialogOpen} />
      </div>}
  </section>;
}
