import { useEffect, useRef, useState } from 'react';
import { Copy, Minus, Pin, PinOff, Square, X } from 'lucide-react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { desktop, errorText } from '../services/api';

function AlwaysOnTopButton({ onError }: { onError?: (message: string) => void }) {
  const [window] = useState(getCurrentWindow);
  const [alwaysOnTop, setAlwaysOnTop] = useState<boolean | null>(null);
  const [pending, setPending] = useState(true);
  const knownState = useRef<boolean | null>(null);
  const changing = useRef(true);
  const mounted = useRef(false);
  const reportError = useRef(onError);
  reportError.current = onError;

  useEffect(() => {
    let disposed = false;
    mounted.current = true;
    void window.isAlwaysOnTop().then(value => {
      if (!disposed) { knownState.current = value; setAlwaysOnTop(value); }
    }).catch(error => {
      if (!disposed) reportError.current?.(`读取窗口置顶状态失败：${errorText(error)}`);
    }).finally(() => {
      if (!disposed) { changing.current = false; setPending(false); }
    });
    return () => { disposed = true; mounted.current = false; };
  }, [window]);

  const toggle = async () => {
    if (changing.current) return;
    changing.current = true;
    setPending(true);
    const previous = knownState.current;
    try {
      const next = previous === null ? await window.isAlwaysOnTop() : !previous;
      if (previous !== null) await window.setAlwaysOnTop(next);
      if (mounted.current) { knownState.current = next; setAlwaysOnTop(next); }
    } catch (error) {
      if (mounted.current) reportError.current?.(`${previous === null ? '读取窗口置顶状态' : '切换窗口置顶'}失败：${errorText(error)}`);
    } finally {
      changing.current = false;
      if (mounted.current) setPending(false);
    }
  };
  const label = alwaysOnTop ? '取消置顶' : '置顶';
  return <button type="button" className="window-pin" aria-label={label} title={alwaysOnTop === null ? pending ? '正在读取置顶状态' : '重试读取置顶状态' : label}
    aria-pressed={alwaysOnTop ?? undefined} disabled={pending} onClick={() => void toggle()}>{alwaysOnTop ? <PinOff size={15} /> : <Pin size={15} />}</button>;
}

export function WindowControls({ allowAlwaysOnTop = false, onError }: { allowAlwaysOnTop?: boolean; onError?: (message: string) => void }) {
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
    {allowAlwaysOnTop && <AlwaysOnTopButton onError={onError} />}
    <button aria-label="最小化" title="最小化" onClick={() => void window.minimize()}><Minus size={15} /></button>
    <button aria-label={maximized ? '还原' : '最大化'} title={maximized ? '还原' : '最大化'} onClick={() => void (maximized ? window.unmaximize() : window.maximize())}>{maximized ? <Copy size={13} /> : <Square size={13} />}</button>
    <button className="window-close" aria-label="关闭" title="关闭" onClick={() => void window.close()}><X size={15} /></button>
  </div>;
}
