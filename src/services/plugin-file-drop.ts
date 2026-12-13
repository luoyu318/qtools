export interface DragPosition { x: number; y: number }
export interface NativePluginFileDrag {
  sessionId: string;
  phase: 'enter' | 'over' | 'leave' | 'drop';
  position?: DragPosition;
  dropId?: string;
}
export interface PluginDroppedFile { path: string; name: string; kind: 'file' | 'directory'; size: number | null }
export interface PluginDropFailure { index: number; code: string; message: string }
export interface PluginDropResult { items: PluginDroppedFile[]; errors: PluginDropFailure[] }
export type PluginFileDragEvent =
  | { phase: 'enter' | 'over'; position: DragPosition }
  | { phase: 'leave'; position: null; reason: string }
  | ({ phase: 'drop'; position: DragPosition } & PluginDropResult);

export interface PluginFrameGeometry {
  left: number; top: number; width: number; height: number;
  offsetWidth: number; offsetHeight: number;
  clientLeft: number; clientTop: number; clientWidth: number; clientHeight: number;
}

/** Maps native WebView physical pixels to the iframe content viewport. */
export function pluginDragPosition(position: DragPosition | undefined, geometry: PluginFrameGeometry | null, pixelRatio: number): DragPosition | null {
  if (!position || !geometry || !Number.isFinite(pixelRatio) || pixelRatio <= 0
    || !Number.isFinite(position.x) || !Number.isFinite(position.y)
    || geometry.width <= 0 || geometry.height <= 0 || geometry.clientWidth <= 0 || geometry.clientHeight <= 0) return null;
  const scaleX = geometry.offsetWidth > 0 ? geometry.width / geometry.offsetWidth : 1;
  const scaleY = geometry.offsetHeight > 0 ? geometry.height / geometry.offsetHeight : 1;
  const x = (position.x / pixelRatio - geometry.left) / scaleX - geometry.clientLeft;
  const y = (position.y / pixelRatio - geometry.top) / scaleY - geometry.clientTop;
  return x >= 0 && y >= 0 && x < geometry.clientWidth && y < geometry.clientHeight ? { x, y } : null;
}

export function frameDragGeometry(frame: HTMLIFrameElement | null): PluginFrameGeometry | null {
  if (!frame || !frame.isConnected || !frame.getClientRects().length) return null;
  const { left, top, width, height } = frame.getBoundingClientRect();
  return { left, top, width, height, offsetWidth: frame.offsetWidth, offsetHeight: frame.offsetHeight,
    clientLeft: frame.clientLeft, clientTop: frame.clientTop, clientWidth: frame.clientWidth, clientHeight: frame.clientHeight };
}

export function createPluginFileDrop(options: {
  available: () => boolean;
  geometry: () => PluginFrameGeometry | null;
  pixelRatio: () => number;
  emit: (event: PluginFileDragEvent) => void;
  resolve: (dropId: string) => Promise<PluginDropResult>;
  onError: (error: unknown) => void;
  schedule?: (callback: () => void) => number;
  cancel?: (id: number) => void;
}) {
  let inside = false;
  let disposed = false;
  let revision = 0;
  let scheduled: number | undefined;
  let pendingPosition: DragPosition | undefined;
  let pendingDrop = false;
  const schedule = options.schedule || (callback => requestAnimationFrame(callback));
  const cancel = options.cancel || (id => cancelAnimationFrame(id));
  const clearOver = () => {
    if (scheduled !== undefined) cancel(scheduled);
    scheduled = undefined; pendingPosition = undefined;
  };
  const clear = (reason: string, invalidate: boolean) => {
    if (invalidate) { revision += 1; pendingDrop = false; }
    clearOver();
    if (inside && !disposed) options.emit({ phase: 'leave', position: null, reason });
    inside = false;
  };
  const reset = (reason = 'cancelled') => clear(reason, true);
  const receive = (event: NativePluginFileDrag) => {
    if (disposed) return;
    // Native platforms may send leave immediately after a successful drop.
    if (event.phase === 'leave') { clear('left', !pendingDrop); return; }
    if (!options.available()) { reset('unavailable'); return; }
    if (event.phase === 'enter') reset('new-drag');
    const position = pluginDragPosition(event.position, options.geometry(), options.pixelRatio());
    if (!position) { reset('outside'); return; }
    if (event.phase === 'drop') {
      clear('dropped', true);
      const current = ++revision;
      if (!event.dropId) { options.onError(new Error('拖放记录已失效，请重新拖入文件。')); return; }
      pendingDrop = true;
      void options.resolve(event.dropId).then(result => {
        if (!disposed && current === revision && options.available()) options.emit({ phase: 'drop', position, items: result.items, errors: result.errors });
      }).catch(error => { if (!disposed && current === revision && options.available()) options.onError(error); })
        .finally(() => { if (current === revision) pendingDrop = false; });
      return;
    }
    if (!inside) { inside = true; options.emit({ phase: 'enter', position }); }
    if (event.phase === 'over') {
      pendingPosition = position;
      if (scheduled === undefined) scheduled = schedule(() => {
        scheduled = undefined;
        const next = pendingPosition; pendingPosition = undefined;
        if (next && inside && options.available() && !disposed) options.emit({ phase: 'over', position: next });
        else if (!options.available()) reset('unavailable');
      });
    }
  };
  return { receive, reset, dispose: () => { reset('disposed'); disposed = true; } };
}
