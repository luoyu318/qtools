import { useEffect, useState, type ReactNode } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';

// Draw the same inset shadow as the launcher without Windows' undecorated
// non-client border. Maximized windows use the full client area instead.
export function WindowFrame({ children }: { children: ReactNode }) {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    const window = getCurrentWindow();
    let disposed = false;
    let revision = 0;
    let stop: (() => void) | undefined;
    const refresh = async () => {
      const current = ++revision;
      try {
        const value = await window.isMaximized();
        if (!disposed && current === revision) setMaximized(value);
      } catch (error) { console.error('Could not read window frame state', error); }
    };
    void refresh();
    void window.onResized(() => { void refresh(); })
      .then(unlisten => { if (disposed) unlisten(); else stop = unlisten; })
      .catch(error => console.error('Could not observe window frame state', error));
    return () => { disposed = true; stop?.(); };
  }, []);

  return <div className={`desktop-window-frame${maximized ? ' is-maximized' : ''}`}>{children}</div>;
}
