import { useEffect, useState } from 'react';
import { Copy, Minus, Square, X } from 'lucide-react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { desktop } from '../services/api';

export function WindowControls() {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    if (!desktop) return;
    const window = getCurrentWindow();
    let disposed = false;
    let stop: (() => void) | undefined;
    void window.isMaximized().then(value => { if (!disposed) setMaximized(value); });
    void window.onResized(() => { void window.isMaximized().then(value => { if (!disposed) setMaximized(value); }); })
      .then(unlisten => { if (disposed) unlisten(); else stop = unlisten; });
    return () => { disposed = true; stop?.(); };
  }, []);
  if (!desktop) return null;
  const window = getCurrentWindow();
  return <div className="window-controls" aria-label="窗口控制">
    <button aria-label="最小化" title="最小化" onClick={() => void window.minimize()}><Minus size={15} /></button>
    <button aria-label={maximized ? '还原' : '最大化'} title={maximized ? '还原' : '最大化'} onClick={() => void (maximized ? window.unmaximize() : window.maximize())}>{maximized ? <Copy size={13} /> : <Square size={13} />}</button>
    <button className="window-close" aria-label="关闭" title="关闭" onClick={() => void window.close()}><X size={15} /></button>
  </div>;
}
