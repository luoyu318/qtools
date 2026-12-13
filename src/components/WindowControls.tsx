import { useEffect, useRef, useState } from 'react';
import { Copy, Minus, Pin, PinOff, Square, X } from 'lucide-react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { desktop, errorText } from '../services/api';

type NativePinState = { alwaysOnTop: boolean };

function AlwaysOnTopButton({ nativeState, onError, onStateChanged }: { nativeState?: NativePinState | null; onError?: (message: string) => void; onStateChanged?: () => void }) {
  const [window] = useState(getCurrentWindow);
  const [alwaysOnTop, setAlwaysOnTop] = useState<boolean | null>(null);
  const [pending, setPending] = useState(true);
  const knownState = useRef<boolean | null>(null);
  const changing = useRef(true);
  const writing = useRef(false);
  const revision = useRef(0);
  const mounted = useRef(false);
  const reportError = useRef(onError);
  reportError.current = onError;

  useEffect(() => {
    let disposed = false;
    mounted.current = true;
    const current = ++revision.current;
    void window.isAlwaysOnTop().then(value => {
      if (!disposed && current === revision.current) { knownState.current = value; setAlwaysOnTop(value); }
    }).catch(error => {
      if (!disposed && current === revision.current) reportError.current?.(`读取窗口置顶状态失败：${errorText(error)}`);
    }).finally(() => {
      if (!disposed && current === revision.current) { changing.current = false; setPending(false); }
    });
    return () => { disposed = true; mounted.current = false; };
  }, [window]);

  useEffect(() => {
    if (!nativeState) return;
    // Each host snapshot supersedes earlier native reads and pending writes.
    revision.current += 1;
    knownState.current = nativeState.alwaysOnTop;
    setAlwaysOnTop(nativeState.alwaysOnTop);
    if (!writing.current) { changing.current = false; setPending(false); }
  }, [nativeState]);

  const toggle = async () => {
    if (changing.current) return;
    changing.current = true;
    writing.current = true;
    const current = ++revision.current;
    setPending(true);
    const previous = knownState.current;
    try {
      const next = previous === null ? await window.isAlwaysOnTop() : !previous;
      if (previous !== null) await window.setAlwaysOnTop(next);
      if (mounted.current && current === revision.current) { knownState.current = next; setAlwaysOnTop(next); }
      if (mounted.current) onStateChanged?.();
    } catch (error) {
      if (mounted.current) reportError.current?.(`${previous === null ? '读取窗口置顶状态' : '切换窗口置顶'}失败：${errorText(error)}`);
    } finally {
      writing.current = false;
      changing.current = false;
      if (mounted.current) setPending(false);
    }
  };
  const label = alwaysOnTop ? '取消置顶' : '置顶';
  return <button type="button" className="window-pin" aria-label={label} title={alwaysOnTop === null ? pending ? '正在读取置顶状态' : '重试读取置顶状态' : label}
    aria-pressed={alwaysOnTop ?? undefined} disabled={pending} onClick={() => void toggle()}>{alwaysOnTop ? <PinOff size={15} /> : <Pin size={15} />}</button>;
}

export function WindowControls({ allowAlwaysOnTop = false, maximizable = true, nativeState, onError, onStateChanged }: { allowAlwaysOnTop?: boolean; maximizable?: boolean; nativeState?: NativePinState | null; onError?: (message: string) => void; onStateChanged?: () => void }) {
  const [maximized, setMaximized] = useState(false);
  const reportError = useRef(onError);
  reportError.current = onError;
  useEffect(() => {
    if (!desktop) return;
    const window = getCurrentWindow();
    let disposed = false;
    let revision = 0;
    let stop: (() => void) | undefined;
    const report = (message: string, error: unknown) => {
      if (disposed) return;
      if (reportError.current) reportError.current(`${message}：${errorText(error)}`);
      else console.error(message, error);
    };
    const refresh = async () => {
      const current = ++revision;
      try {
        const value = await window.isMaximized();
        if (!disposed && current === revision) setMaximized(value);
      } catch (error) { report('读取窗口状态失败', error); }
    };
    void refresh();
    void window.onResized(() => { void refresh(); })
      .then(unlisten => { if (disposed) unlisten(); else stop = unlisten; })
      .catch(error => report('监听窗口状态失败', error));
    return () => { disposed = true; stop?.(); };
  }, []);
  if (!desktop) return null;
  const window = getCurrentWindow();
  return <div className="window-controls" aria-label="窗口控制">
    {allowAlwaysOnTop && <AlwaysOnTopButton nativeState={nativeState} onError={onError} onStateChanged={onStateChanged} />}
    <button aria-label="最小化" title="最小化" onClick={() => void window.minimize().then(onStateChanged)}><Minus size={15} /></button>
    <button aria-label={maximized ? '还原' : '最大化'} title={maximized ? '还原' : '最大化'} disabled={!maximized && !maximizable} onClick={() => void (maximized ? window.unmaximize() : window.maximize()).then(onStateChanged)}>{maximized ? <Copy size={13} /> : <Square size={13} />}</button>
    <button className="window-close" aria-label="关闭" title="关闭" onClick={() => void window.close()}><X size={15} /></button>
  </div>;
}
