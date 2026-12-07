import { useLayoutEffect, useRef, type ReactNode } from 'react';

export function PluginInstallDialog({ busy, onClose, returnFocus, children }: {
  busy: boolean; onClose: () => void; returnFocus: HTMLElement | null; children: ReactNode;
}) {
  const dialog = useRef<HTMLElement>(null);
  const current = useRef({ busy, onClose });
  current.current = { busy, onClose };

  useLayoutEffect(() => {
    const previous = returnFocus ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    dialog.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (event.isComposing || event.keyCode === 229) return;
        event.preventDefault(); event.stopImmediatePropagation();
        if (!current.current.busy) current.current.onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const controls = [...(dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, a[href], [tabindex="0"]') ?? [])]
        .filter(element => element.tabIndex >= 0 && !element.closest('[hidden], [inert]') && element.checkVisibility());
      const first = controls[0], last = controls.at(-1);
      if (!first) { event.preventDefault(); dialog.current?.focus({ preventScroll: true }); return; }
      const outside = !dialog.current?.contains(document.activeElement) || document.activeElement === dialog.current;
      if (event.shiftKey && (outside || document.activeElement === first)) {
        event.preventDefault(); last?.focus();
      } else if (!event.shiftKey && (outside || document.activeElement === last)) {
        event.preventDefault(); first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      if (previous?.isConnected) {
        if (!previous.matches(':disabled')) previous.focus({ preventScroll: true });
        else previous.closest('.plugin-manager')?.querySelector<HTMLElement>('.plugin-library-tabs button[aria-pressed="true"], .plugin-detail-back')?.focus({ preventScroll: true });
      }
    };
  }, []);

  return <div className="dialog-backdrop plugin-install-backdrop" onMouseDown={event => {
    event.stopPropagation();
    if (event.target === event.currentTarget && !current.current.busy) current.current.onClose();
  }}>
    <section ref={dialog} className="plugin-review plugin-install-dialog" role="dialog" aria-modal="true" aria-labelledby="plugin-review-title" aria-busy={busy} tabIndex={-1}>
      {children}
    </section>
  </div>;
}
