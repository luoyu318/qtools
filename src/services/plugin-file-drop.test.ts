import { describe, expect, it, vi } from 'vitest';
import { createPluginFileDrop, pluginDragPosition, type NativePluginFileDrag, type PluginDropResult, type PluginFrameGeometry } from './plugin-file-drop';

const geometry: PluginFrameGeometry = {
  left: 8, top: 66, width: 800, height: 600,
  offsetWidth: 800, offsetHeight: 600,
  clientLeft: 0, clientTop: 0, clientWidth: 800, clientHeight: 600,
};
const drop: PluginDropResult = { items: [{ path: 'C:\\Files\\例子.txt', name: '例子.txt', kind: 'file', size: 42 }], errors: [] };
const native = (phase: NativePluginFileDrag['phase'], x = 108, y = 166): NativePluginFileDrag => ({ phase, sessionId: 'test-session', position: { x, y }, ...(phase === 'drop' ? { dropId: 'native-drop' } : {}) });
function harness() {
  let available = true;
  let over: (() => void) | undefined;
  const emit = vi.fn();
  const resolve = vi.fn().mockResolvedValue(drop);
  const onError = vi.fn();
  const controller = createPluginFileDrop({
    available: () => available, geometry: () => geometry, pixelRatio: () => 1,
    emit, resolve, onError,
    schedule: callback => { over = callback; return 1; },
    cancel: () => { over = undefined; },
  });
  return { ...controller, emit, resolve, onError, block: () => { available = false; }, flush: () => { const callback = over; over = undefined; callback?.(); } };
}

describe('plugin drag coordinates', () => {
  it.each([1, 1.25, 1.5, 2])('converts physical pixels and the actual frame offset at DPR %s', ratio => {
    expect(pluginDragPosition({ x: 108 * ratio, y: 166 * ratio }, geometry, ratio)).toEqual({ x: 100, y: 100 });
  });
  it('accounts for a scaled iframe border and returns content viewport coordinates', () => {
    expect(pluginDragPosition({ x: 112, y: 170 }, {
      ...geometry, width: 1600, height: 1200, clientLeft: 2, clientTop: 2, clientWidth: 796, clientHeight: 596,
    }, 1)).toEqual({ x: 50, y: 50 });
  });
  it('excludes the host title bar, the iframe border and its far edges', () => {
    for (const position of [{ x: 108, y: 58 }, { x: 7, y: 166 }, { x: 808, y: 166 }, { x: 108, y: 666 }]) {
      expect(pluginDragPosition(position, geometry, 1)).toBeNull();
    }
    expect(pluginDragPosition({ x: 9, y: 67 }, { ...geometry, clientLeft: 2, clientTop: 2 }, 1)).toBeNull();
  });
  it('rejects invalid and unavailable geometry', () => {
    expect(pluginDragPosition({ x: NaN, y: 100 }, geometry, 1)).toBeNull();
    expect(pluginDragPosition({ x: 100, y: 100 }, null, 1)).toBeNull();
    expect(pluginDragPosition({ x: 100, y: 100 }, geometry, 0)).toBeNull();
    expect(pluginDragPosition({ x: 100, y: 100 }, { ...geometry, width: 0 }, 1)).toBeNull();
  });
});

describe('plugin file drag lifecycle', () => {
  it('synthesizes entry from an over event and sends the latest over once per frame without paths', () => {
    const router = harness();
    router.receive({ ...native('enter', 100, 20), paths: ['private'] } as NativePluginFileDrag);
    expect(router.emit).not.toHaveBeenCalled();
    router.receive(native('over'));
    router.receive(native('over', 208, 266));
    expect(router.emit).toHaveBeenCalledExactlyOnceWith({ phase: 'enter', position: { x: 100, y: 100 } });
    router.flush();
    expect(router.emit.mock.calls.at(-1)?.[0]).toEqual({ phase: 'over', position: { x: 200, y: 200 } });
    expect(router.resolve).not.toHaveBeenCalled();
  });
  it('leaves the plugin when the pointer crosses into host chrome while staying inside the WebView', () => {
    const router = harness();
    router.receive(native('enter'));
    router.receive(native('over', 108, 20));
    router.flush();
    expect(router.emit.mock.calls.map(([event]) => event.phase)).toEqual(['enter', 'leave']);
    expect(router.emit.mock.calls[1][0]).toEqual({ phase: 'leave', position: null, reason: 'outside' });
    router.receive(native('over'));
    expect(router.emit.mock.calls.at(-1)?.[0].phase).toBe('enter');
  });
  it('resolves only an inside drop and clears the overlay while keeping a post-drop native leave valid', async () => {
    const router = harness();
    let finish!: (value: PluginDropResult) => void;
    router.resolve.mockImplementation(() => new Promise<PluginDropResult>(resolve => { finish = resolve; }));
    router.receive(native('enter'));
    router.receive(native('drop'));
    router.receive({ sessionId: 'test-session', phase: 'leave' });
    expect(router.emit.mock.calls.map(([event]) => event.phase)).toEqual(['enter', 'leave']);
    finish(drop); await Promise.resolve();
    expect(router.emit.mock.calls.at(-1)?.[0]).toEqual({ phase: 'drop', position: { x: 100, y: 100 }, ...drop });
    expect(router.resolve).toHaveBeenCalledExactlyOnceWith('native-drop');
    router.receive(native('drop', 108, 20));
    expect(router.resolve).toHaveBeenCalledTimes(1);
  });
  it.each(['dialog', 'suspended', 'moving', 'closed', 'geometry-changed'])('discards late metadata after %s and clears the active overlay', async reason => {
    const router = harness();
    let finish!: (value: PluginDropResult) => void;
    router.resolve.mockImplementation(() => new Promise<PluginDropResult>(resolve => { finish = resolve; }));
    router.receive(native('enter'));
    router.receive(native('drop'));
    router.reset(reason);
    finish(drop); await Promise.resolve();
    expect(router.emit.mock.calls.some(([event]) => event.phase === 'drop')).toBe(false);
    router.receive(native('enter'));
    router.block(); router.receive(native('over'));
    expect(router.emit.mock.calls.at(-1)?.[0]).toEqual({ phase: 'leave', position: null, reason: 'unavailable' });
  });
  it('keeps the latest drag when an earlier drop finishes late', async () => {
    const router = harness();
    let finish!: (value: PluginDropResult) => void;
    router.resolve.mockImplementation(() => new Promise<PluginDropResult>(resolve => { finish = resolve; }));
    router.receive(native('drop'));
    router.receive(native('enter', 208, 266));
    finish(drop); await Promise.resolve();
    expect(router.emit.mock.calls).toEqual([[{ phase: 'enter', position: { x: 200, y: 200 } }]]);
  });
  it('stops pending work and subscriptions on disposal', async () => {
    const router = harness();
    router.receive(native('enter'));
    router.receive(native('over'));
    router.dispose(); router.flush(); router.receive(native('drop'));
    expect(router.resolve).not.toHaveBeenCalled();
    expect(router.emit.mock.calls.map(([event]) => event.phase)).toEqual(['enter', 'leave']);
  });
});
