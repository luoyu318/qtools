import test from 'node:test';
import assert from 'node:assert/strict';
import { createQtools, QtoolsError } from './index.js';

function fixture(options = {}) {
  const listeners = new Map();
  const sent = [];
  const environment = { parent: {}, addEventListener: (name, listener) => listeners.set(name, listener), removeEventListener: name => listeners.delete(name) };
  let closed = false;
  const port = { start() {}, close() { closed = true; }, postMessage(data) { assert.equal(closed, false, 'must send cleanup before closing the port'); sent.push(data); } };
  const qtools = createQtools({ window: environment, timeoutMs: 50, ...options });
  const offer = (protocol = 'qtools.plugin/2', source = environment.parent) => listeners.get('message')?.({ source, data: { type: 'qtools:init', protocol }, ports: [port] });
  const receive = data => port.onmessage({ data: { protocol: 'qtools.plugin/2', ...data } });
  const activate = () => receive({ event: 'host.activate', payload: { sessionId: 'test', commandId: 'main', context: null, theme: 'light', query: '', invocation: 'search' } });
  return { qtools, sent, environment, offer, receive, activate, get closed() { return closed; } };
}

test('accepts only the parent init channel and sends ready before numbered calls', async () => {
  const f = fixture();
  f.offer('qtools.plugin/2', {});
  assert.equal(f.sent.length, 0);
  f.offer();
  assert.equal(f.sent[0].method, 'plugin.ready');
  f.activate();
  const first = f.qtools.storage.get('a');
  await Promise.resolve();
  assert.equal(f.sent[1].id, '1');
  f.receive({ id: '1', ok: true, result: { persisted: true } });
  assert.deepEqual(await first, { persisted: true });
  const second = f.qtools.storage.delete('a');
  await Promise.resolve();
  assert.equal(f.sent[2].id, '2');
  f.receive({ id: '2', ok: false, error: { code: 'E_PERMISSION_DENIED', message: 'Denied' } });
  await assert.rejects(second, reason => reason instanceof QtoolsError && reason.code === 'E_PERMISSION_DENIED');
  f.qtools.dispose();
});

test('read-only storage and system helpers preserve host payloads and result shapes', async () => {
  const f = fixture(); f.offer(); f.activate();
  const options = { timeoutMs: 1000 };
  try {
    for (const [invoke, method, params, result] of [
      [() => f.qtools.storage.keys(), 'storage.keys', {}, { keys: ['a'], total: 1, nextOffset: null }],
      [() => f.qtools.storage.keys({ offset: 2, limit: 3 }, options), 'storage.keys', { offset: 2, limit: 3 }, { keys: ['c'], total: 8, nextOffset: 3 }],
      [() => f.qtools.storage.has('a', options), 'storage.has', { key: 'a' }, true],
      [() => f.qtools.storage.getMany(['a', 'missing'], options), 'storage.getMany', { keys: ['a', 'missing'] }, { a: null }],
      [() => f.qtools.storage.getUsage(options), 'storage.getUsage', {}, { usedBytes: 5, quotaBytes: 1048576, keyCount: 1 }],
      [() => f.qtools.system.getTheme(options), 'system.getTheme', {}, 'dark'],
      [() => f.qtools.system.getPaths(options), 'system.getPaths', {}, { home: 'D:\\用户', desktop: null, documents: null, downloads: null, pictures: null, music: null, videos: null }],
      [() => f.qtools.system.getInstalledApps(), 'system.getInstalledApps', {}, { items: [], total: 0, nextOffset: null }],
      [() => f.qtools.system.getInstalledApps({ offset: 1, limit: 10 }, options), 'system.getInstalledApps', { offset: 1, limit: 10 }, { items: [{ id: 'app:example', name: 'Example', path: 'shell:AppsFolder\\Example!App' }], total: 2, nextOffset: null }],
    ]) {
      const pending = invoke();
      await new Promise(resolve => setImmediate(resolve));
      const message = f.sent.at(-1);
      assert.equal(message.method, method);
      assert.deepEqual(message.params, params);
      f.receive({ id: message.id, ok: true, result });
      assert.deepEqual(await pending, result);
    }
  } finally { f.qtools.dispose(); }
});

test('read-only helpers preserve host errors and support request cancellation', async () => {
  const f = fixture(); f.offer(); f.activate();
  try {
    const batch = f.qtools.storage.getMany(['large']);
    await new Promise(resolve => setImmediate(resolve));
    f.receive({ id: f.sent.at(-1).id, ok: false, error: { code: 'E_TOO_LARGE', message: 'Reduce the batch.' } });
    await assert.rejects(batch, { code: 'E_TOO_LARGE' });
    const controller = new AbortController();
    const cancelled = [];
    const apps = f.qtools.system.getInstalledApps({}, { signal: controller.signal, onCancel: requestId => cancelled.push(requestId) });
    await new Promise(resolve => setImmediate(resolve));
    const requestId = f.sent.at(-1).id;
    controller.abort();
    await assert.rejects(apps, { code: 'E_CANCELLED' });
    assert.deepEqual(cancelled, [requestId]);
  } finally { f.qtools.dispose(); }
});

test('repeated activations preserve the SDK channel and update ready and activation', async () => {
  const f = fixture(); f.offer(); f.activate();
  try {
    const activations = [];
    const remove = f.qtools.on('host.activate', activation => activations.push(activation));
    const next = {
      sessionId: 'test', activationId: 'activation-next', commandId: 'main', invocation: 'shortcut',
      query: 'new input', context: { kind: 'text', source: 'paste', mimeType: 'text/plain', text: 'new input' }, theme: 'dark',
    };
    f.receive({ event: 'host.activate', payload: next });
    assert.deepEqual(activations, [next]);
    assert.equal(await f.qtools.ready(), next);
    assert.equal(f.qtools.activation, next);
    assert.equal(f.sent.filter(message => message.method === 'plugin.ready').length, 1);
    assert.equal(f.closed, false);
    remove();
    f.receive({ event: 'host.activate', payload: { ...next, activationId: 'activation-final' } });
    assert.equal(activations.length, 1);
  } finally { f.qtools.dispose(); }
});

test('backend events filter names, unsubscribe and preserve directed request methods', async () => {
  const f = fixture(); f.offer(); f.activate();
  try {
    const received = [];
    const remove = f.qtools.backend.on('job.progress', value => received.push(value));
    f.receive({ event: 'backend.event', payload: { name: 'other', data: 1 } });
    f.receive({ event: 'backend.event', payload: { name: 'job.progress', data: { count: 2 } } });
    assert.deepEqual(received, [{ count: 2 }]);
    remove();
    f.receive({ event: 'backend.event', payload: { name: 'job.progress', data: 3 } });
    assert.equal(received.length, 1);
    for (const name of ['host.activate', 'backend.event', '', 'has space']) {
      assert.throws(() => f.qtools.backend.on(name, () => {}), { code: 'E_INVALID_PARAMS' });
      assert.throws(() => f.qtools.backend.emit(name), { code: 'E_INVALID_PARAMS' });
    }
    for (const [name, args, params, result] of [
      ['emit', ['job.ready', { active: true }], { name: 'job.ready', data: { active: true } }, null],
      ['broadcast', ['job.ready'], { name: 'job.ready', data: null }, 2],
      ['getStatus', [], {}, { pluginId: 'dev.example.events', status: 'running', pid: 2, startedAt: 42, lastError: null }],
    ]) {
      const pending = f.qtools.backend[name](...args);
      await new Promise(resolve => setImmediate(resolve));
      const request = f.sent.at(-1);
      assert.equal(request.method, `backend.${name}`);
      assert.deepEqual(request.params, params);
      f.receive({ id: request.id, ok: true, result });
      assert.deepEqual(await pending, result);
    }
  } finally { f.qtools.dispose(); }
});

test('backend streams pull on demand, cancel on early return and release reusable task IDs', async () => {
  const f = fixture(); f.offer(); f.activate();
  try {
    const stream = f.qtools.backend.stream('tokens', { text: 'hello' }, { taskId: 'generation' });
    assert.equal(f.sent.length, 1);
    const first = stream.next();
    await new Promise(resolve => setImmediate(resolve));
    const request = f.sent.at(-1);
    assert.equal(request.method, 'backend.stream');
    assert.deepEqual(request.params, { method: 'tokens', params: { text: 'hello' }, taskId: 'generation' });
    f.receive({ id: request.id, ok: true, result: { done: false, value: 'one' } });
    assert.deepEqual(await first, { value: 'one', done: false });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.sent.length, 2);
    await assert.rejects(f.qtools.backend.invoke('other', {}, { taskId: 'generation' }), { code: 'E_CONFLICT' });
    const second = stream.next();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.sent.at(-1).method, 'backend.next');
    assert.deepEqual(f.sent.at(-1).params, { taskId: 'generation' });
    f.receive({ id: f.sent.at(-1).id, ok: true, result: { done: false, value: 'two' } });
    assert.deepEqual(await second, { value: 'two', done: false });
    await stream.return();
    assert.equal(f.sent.at(-1).method, 'backend.cancel');
    assert.deepEqual(f.sent.at(-1).params, { taskId: 'generation' });
    const again = f.qtools.backend.invoke('other', {}, { taskId: 'generation' });
    await new Promise(resolve => setImmediate(resolve));
    f.receive({ id: f.sent.at(-1).id, ok: true, result: 'reused' });
    assert.equal(await again, 'reused');
  } finally { f.qtools.dispose(); }
});

test('backend abort, timeout and disposal cancel the actual task once and ignore late output', async () => {
  for (const cause of ['abort', 'timeout', 'dispose']) {
    const f = fixture(); f.offer(); f.activate();
    try {
      const controller = new AbortController();
      const pending = f.qtools.backend.invoke('slow', {}, { taskId: 'slow-task', signal: controller.signal, timeoutMs: cause === 'timeout' ? 5 : 1000 });
      const rejected = assert.rejects(pending, { code: { abort: 'E_CANCELLED', timeout: 'E_TIMEOUT', dispose: 'E_CONTEXT_EXPIRED' }[cause] });
      await new Promise(resolve => setImmediate(resolve));
      const request = f.sent.at(-1);
      if (cause === 'abort') controller.abort();
      if (cause === 'dispose') f.qtools.dispose();
      await rejected;
      assert.equal(f.sent.filter(message => message.method === 'backend.cancel').length, 1);
      assert.deepEqual(f.sent.at(-1).params, { taskId: 'slow-task' });
      f.receive({ id: request.id, ok: true, result: 'late' });
    } finally { f.qtools.dispose(); }
  }
});

test('backend completed and failed streams release tasks without spurious cancellation', async () => {
  const f = fixture(); f.offer(); f.activate();
  try {
    for (const response of [{ done: true }, { error: { code: 'E_PLUGIN', message: 'producer failed' } }]) {
      const stream = f.qtools.backend.stream('tokens', {}, { taskId: 'reusable' });
      const next = stream.next();
      const expected = response.error ? assert.rejects(next, { code: 'E_PLUGIN' }) : next;
      await new Promise(resolve => setImmediate(resolve));
      f.receive({ id: f.sent.at(-1).id, ok: !response.error, ...(response.error ? { error: response.error } : { result: response }) });
      if (response.error) await expected;
      else assert.deepEqual(await expected, { value: undefined, done: true });
    }
    assert.equal(f.sent.some(message => message.method === 'backend.cancel'), false);
  } finally { f.qtools.dispose(); }
});

test('handshake mismatch fails explicitly and rejects pending activation', async () => {
  const f = fixture({ protocol: 'qtools.plugin/1' });
  const activated = f.qtools.ready();
  f.offer('qtools.plugin/2');
  await assert.rejects(activated, { code: 'E_UNSUPPORTED' });
  assert.equal(f.closed, true);
});

test('window methods bind to the authenticated UI request channel and preserve parameters', async () => {
  const f = fixture(); f.offer(); f.activate();
  const state = { mode: 'detached', frame: 'custom', width: 720, height: 600, x: -500, y: 30, scaleFactor: 1.5, minimized: false, maximized: false, alwaysOnTop: false, resizable: true, maximizable: true, transparent: true, shadow: false };
  try {
    const calls = [
      ['getState', undefined, state], ['startDragging'], ['startResize', { direction: 'SouthEast' }],
      ['show'], ['hide'], ['focus'], ['detach'], ['setOpacity', { opacity: 0.45 }],
      ['setBackdrop', { backdrop: 'mica' }], ['setShape', { shape: {type: 'ellipse'} }],
      ['setHitTest', { mode: 'passthrough' }],
      ['minimize'], ['maximize'], ['restore'], ['close'], ['setSize', { width: 640, height: 480 }],
      ['setPosition', { x: -500, y: 30 }], ['setTitle', { title: 'Custom panel' }], ['setAlwaysOnTop', { alwaysOnTop: true }],
    ];
    for (const [name, params, result = null] of calls) {
      const pending = params === undefined ? f.qtools.window[name]() : f.qtools.window[name](params);
      await new Promise(resolve => setImmediate(resolve));
      const message = f.sent.at(-1);
      assert.equal(message.method, `window.${name}`);
      assert.deepEqual(message.params, params ?? {});
      f.receive({ id: message.id, ok: true, result });
      assert.deepEqual(await pending, result);
    }
    assert.equal(Object.isFrozen(f.qtools.window), true);
    const rejected = f.qtools.window.maximize();
    await new Promise(resolve => setImmediate(resolve));
    f.receive({ id: f.sent.at(-1).id, ok: false, error: { code: 'E_UNSUPPORTED', message: 'Use an independent window.' } });
    await assert.rejects(rejected, { code: 'E_UNSUPPORTED' });
  } finally { f.qtools.dispose(); }
});

test('file drag and window subscriptions support independent listeners, unsubscription and disposal', () => {
  const f = fixture(); f.offer(); f.activate();
  const phases = [], second = [], states = [];
  const offFirst = f.qtools.ui.onFileDragDrop(event => phases.push(event));
  f.qtools.ui.onFileDragDrop(event => second.push(event.phase));
  const offWindow = f.qtools.window.onStateChanged(state => states.push(state));
  const enter = { phase: 'enter', position: { x: 3.5, y: 20 } };
  const drop = { phase: 'drop', position: { x: 4, y: 21 }, items: [{ path: 'D:\\测试\\报告.txt', name: '报告.txt', kind: 'file', size: 0 }], errors: [{ index: 1, code: 'E_NOT_FOUND', message: 'Missing item.' }] };
  f.receive({ event: 'host.fileDragDrop', payload: enter });
  f.receive({ event: 'host.fileDragDrop', payload: drop });
  f.receive({ event: 'host.windowStateChanged', payload: { mode: 'embedded', frame: 'host' } });
  assert.deepEqual(phases, [enter, drop]);
  assert.deepEqual(second, ['enter', 'drop']);
  assert.deepEqual(states, [{ mode: 'embedded', frame: 'host' }]);
  offFirst(); offFirst(); offWindow();
  f.receive({ event: 'host.fileDragDrop', payload: { phase: 'leave', position: null, reason: 'cancelled' } });
  f.receive({ event: 'host.windowStateChanged', payload: { mode: 'detached', frame: 'custom' } });
  assert.equal(phases.length, 2); assert.equal(states.length, 1);
  assert.deepEqual(second, ['enter', 'drop', 'leave']);
  f.qtools.dispose();
  f.receive({ event: 'host.fileDragDrop', payload: enter });
  assert.equal(second.length, 3);
});

test('system notifications use the dedicated notifications.show host method', async () => {
  const f = fixture(); f.offer(); f.activate();
  const notification = f.qtools.notifications.show({ title: 'Finished', message: 'The export is ready.' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.at(-1).method, 'notifications.show');
  assert.deepEqual(f.sent.at(-1).params, { title: 'Finished', message: 'The export is ready.' });
  f.receive({ id: f.sent.at(-1).id, ok: true, result: null });
  await notification;
  f.qtools.dispose();
});

test('host dialogs use v2 methods and cancellation aborts the exact pending dialog', async () => {
  const f = fixture(); f.offer(); f.activate();
  const confirmed = f.qtools.dialog.confirm({ title: 'Delete item?', message: 'This cannot be undone.' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.at(-1).method, 'dialog.confirm');
  f.receive({ id: f.sent.at(-1).id, ok: true, result: true });
  assert.equal(await confirmed, true);

  const controller = new AbortController();
  const prompted = f.qtools.dialog.prompt({ title: 'Name', message: 'Enter a name.' }, { signal: controller.signal });
  const rejected = assert.rejects(prompted, { code: 'E_CANCELLED' });
  await new Promise(resolve => setImmediate(resolve));
  const request = f.sent.at(-1);
  assert.equal(request.method, 'dialog.prompt');
  controller.abort();
  await rejected;
  assert.deepEqual(f.sent.at(-1), { protocol: 'qtools.plugin/2', id: '3', method: 'dialog.abort', params: { requestId: request.id } });
  f.qtools.dispose();
});

test('path picker returns real directory and file paths, and null when the user cancels', async () => {
  const f = fixture(); f.offer(); f.activate();
  try {
    const paths = ['D:\\工作目录\\项目 A', '\\\\server\\share\\目录'];
    const directories = f.qtools.context.selectPaths({ directory: true, multiple: true });
    await new Promise(resolve => setImmediate(resolve));
    const directoryPicker = f.sent.at(-1);
    assert.equal(directoryPicker.method, 'context.selectPaths');
    assert.equal(directoryPicker.params.directory, true);
    assert.equal(directoryPicker.params.multiple, true);
    assert.equal(typeof directoryPicker.params.taskId, 'string');
    assert.ok(directoryPicker.params.taskId);
    f.receive({ id: directoryPicker.id, ok: true, result: paths });
    assert.deepEqual(await directories, paths);

    const files = f.qtools.context.selectPaths();
    await new Promise(resolve => setImmediate(resolve));
    const filePicker = f.sent.at(-1);
    assert.deepEqual(Object.keys(filePicker.params), ['taskId']);
    const filePaths = ['D:\\工作目录\\报告.txt'];
    f.receive({ id: filePicker.id, ok: true, result: filePaths });
    assert.deepEqual(await files, filePaths);

    const cancelled = f.qtools.context.selectPaths({ directory: false, multiple: false });
    await new Promise(resolve => setImmediate(resolve));
    f.receive({ id: f.sent.at(-1).id, ok: true, result: null });
    assert.equal(await cancelled, null);
  } finally { f.qtools.dispose(); }
});

test('path picker waits five minutes by default and timeout aborts its host task', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(); f.offer(); f.activate();
  try {
    let settled = false;
    const selecting = f.qtools.context.selectPaths({ directory: true });
    const rejected = assert.rejects(selecting.finally(() => { settled = true; }), { code: 'E_TIMEOUT' });
    await new Promise(resolve => setImmediate(resolve));
    const picker = f.sent.at(-1);
    t.mock.timers.tick(299_999);
    await Promise.resolve();
    assert.equal(settled, false);
    assert.equal(f.sent.some(message => message.method === 'tasks.abort'), false);
    t.mock.timers.tick(1);
    await rejected;
    assert.equal(f.sent.at(-1).method, 'tasks.abort');
    assert.deepEqual(f.sent.at(-1).params, { taskId: picker.params.taskId });
  } finally { f.qtools.dispose(); }
});

test('path picker cancellation aborts only its own task and preserves request callbacks', async () => {
  const f = fixture(); f.offer(); f.activate();
  try {
    const controller = new AbortController();
    let cancelledRequestId;
    const first = f.qtools.context.selectPaths({ directory: true }, {
      signal: controller.signal,
      onCancel: id => { cancelledRequestId = id; },
    });
    const rejected = assert.rejects(first, { code: 'E_CANCELLED' });
    const second = f.qtools.context.selectPaths({ multiple: true });
    await new Promise(resolve => setImmediate(resolve));
    const [firstPicker, secondPicker] = f.sent.filter(message => message.method === 'context.selectPaths');
    assert.notEqual(firstPicker.params.taskId, secondPicker.params.taskId);
    controller.abort();
    await rejected;
    assert.equal(cancelledRequestId, firstPicker.id);
    assert.deepEqual(f.sent.at(-1).params, { taskId: firstPicker.params.taskId });
    assert.equal(f.sent.at(-1).method, 'tasks.abort');
    f.receive({ id: firstPicker.id, ok: true, result: ['C:\\late.txt'] });
    f.receive({ id: secondPicker.id, ok: true, result: ['C:\\selected.txt'] });
    assert.deepEqual(await second, ['C:\\selected.txt']);
    assert.equal(f.sent.filter(message => message.method === 'tasks.abort').length, 1);
  } finally { f.qtools.dispose(); }
});

test('disposing a pending path picker sends its task abort before closing the channel', async () => {
  const f = fixture(); f.offer(); f.activate();
  const selecting = f.qtools.context.selectPaths();
  const rejected = assert.rejects(selecting, { code: 'E_CONTEXT_EXPIRED' });
  await new Promise(resolve => setImmediate(resolve));
  const picker = f.sent.at(-1);
  f.qtools.dispose();
  assert.equal(f.closed, true);
  assert.equal(f.sent.at(-1).method, 'tasks.abort');
  assert.deepEqual(f.sent.at(-1).params, { taskId: picker.params.taskId });
  await rejected;
});

test('save picker preserves the real output path alongside its writable reference', async () => {
  const f = fixture(); f.offer(); f.activate();
  try {
    const selecting = f.qtools.context.saveFile({ suggestedName: 'report.txt' });
    await new Promise(resolve => setImmediate(resolve));
    const result = { ref: 'save-file-report', name: 'report.txt', path: 'D:\\工作目录\\report.txt' };
    f.receive({ id: f.sent.at(-1).id, ok: true, result });
    assert.deepEqual(await selecting, result);
  } finally { f.qtools.dispose(); }
});

test('save picker is a cancellable task and output bytes are written through its opaque reference', async () => {
  const f = fixture(); f.offer(); f.activate();
  const controller = new AbortController();
  const picking = f.qtools.context.saveFile({ suggestedName: 'report.txt' }, { signal: controller.signal });
  const rejected = assert.rejects(picking, { code: 'E_CANCELLED' });
  await new Promise(resolve => setImmediate(resolve));
  const picker = f.sent.at(-1);
  assert.equal(picker.method, 'context.saveFile');
  assert.equal(picker.params.suggestedName, 'report.txt');
  controller.abort();
  await rejected;
  const abort = f.sent.at(-1);
  assert.equal(abort.method, 'tasks.abort');
  assert.deepEqual(abort.params, { taskId: picker.params.taskId });

  const writing = f.qtools.context.writeFile('save-file-test', new Uint8Array([1, 2, 3]));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.sent.at(-1), { protocol: 'qtools.plugin/2', id: '3', method: 'context.writeBegin', params: { ref: 'save-file-test' } });
  f.receive({ id: '3', ok: true, result: { transferId: 'save-transfer-1' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.at(-1).method, 'context.writeChunk');
  assert.equal(f.sent.at(-1).params.data, 'AQID');
  f.receive({ id: '4', ok: true, result: { bytesWritten: 3 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.at(-1).method, 'context.writeCommit');
  f.receive({ id: '5', ok: true, result: { bytesWritten: 3 } });
  assert.deepEqual(await writing, { bytesWritten: 3 });
  f.qtools.dispose();
});

test('cancelling an opaque save write aborts the host transfer and never commits', async () => {
  const f = fixture(); f.offer(); f.activate();
  const controller = new AbortController();
  const writing = f.qtools.context.writeFile('save-file-test', new Uint8Array([1, 2, 3]), { signal: controller.signal });
  const rejected = assert.rejects(writing, { code: 'E_CANCELLED' });
  await new Promise(resolve => setImmediate(resolve));
  f.receive({ id: '1', ok: true, result: { transferId: 'save-transfer-2' } });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(f.sent.some(message => message.method === 'context.writeAbort' && message.params.transferId === 'save-transfer-2'));
  const cleanup = f.sent.at(-1);
  if (cleanup.method === 'context.writeAbort' && cleanup.id !== undefined) f.receive({ id: cleanup.id, ok: true, result: null });
  await rejected;
  assert.equal(f.sent.some(message => message.method === 'context.writeCommit'), false);
  f.qtools.dispose();
});

test('cancelled and timed out save allocations release late host transfers', async () => {
  for (const mode of ['abort', 'timeout']) {
    const f = fixture(); f.offer(); f.activate();
    const controller = new AbortController();
    const writing = f.qtools.context.writeFile(`save-${mode}`, new Uint8Array([1]), {
      signal: controller.signal,
      timeoutMs: mode === 'timeout' ? 5 : 50,
    });
    const rejected = assert.rejects(writing, { code: mode === 'abort' ? 'E_CANCELLED' : 'E_TIMEOUT' });
    await new Promise(resolve => setImmediate(resolve));
    const beginning = f.sent.at(-1);
    assert.equal(beginning.method, 'context.writeBegin');
    if (mode === 'abort') controller.abort();
    await rejected;
    assert.equal(f.sent.some(message => message.method === 'context.writeAbort'), false);
    f.receive({ id: beginning.id, ok: true, result: { transferId: `late-${mode}` } });
    assert.deepEqual(f.sent.at(-1).params, { transferId: `late-${mode}` });
    assert.equal(f.sent.at(-1).method, 'context.writeAbort');
    assert.equal(f.sent.some(message => ['context.writeChunk', 'context.writeCommit'].includes(message.method)), false);
    f.qtools.dispose();
  }
});

test('unanswered save allocations are bounded and a late reply makes room again', async () => {
  const f = fixture(); f.offer(); f.activate();
  const controllers = Array.from({ length: 16 }, () => new AbortController());
  const rejected = controllers.map((controller, index) => assert.rejects(
    f.qtools.context.writeFile(`pending-save-${index}`, [], { signal: controller.signal }),
    { code: 'E_CANCELLED' },
  ));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.filter(message => message.method === 'context.writeBegin').length, 16);
  for (const controller of controllers) controller.abort();
  await Promise.all(rejected);
  await assert.rejects(f.qtools.context.writeFile('overflow', []), { code: 'E_RATE_LIMITED' });
  assert.equal(f.sent.filter(message => message.method === 'context.writeBegin').length, 16);
  f.receive({ id: '1', ok: false, error: { code: 'E_CONTEXT_EXPIRED', message: 'No allocation was created.' } });
  const writing = f.qtools.context.writeFile('next-save', []);
  const disposed = assert.rejects(writing, { code: 'E_CONTEXT_EXPIRED' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.filter(message => message.method === 'context.writeBegin').length, 17);
  f.qtools.dispose();
  await disposed;
});

test('save cancellation, disposal and producer timeout release transfers without waiting for next or return', async () => {
  for (const mode of ['abort', 'dispose', 'timeout']) {
    const f = fixture(); f.offer(); f.activate();
    const controller = new AbortController();
    let reading = 0;
    let returning = 0;
    const never = new Promise(() => {});
    const producer = {
      [Symbol.asyncIterator]() { return this; },
      next() { reading++; return never; },
      return() { returning++; return never; },
    };
    const writing = f.qtools.context.writeFile(`save-${mode}`, producer, {
      signal: controller.signal,
      timeoutMs: mode === 'timeout' ? 5 : 50,
    });
    const rejected = assert.rejects(writing, { code: mode === 'abort' ? 'E_CANCELLED' : mode === 'dispose' ? 'E_CONTEXT_EXPIRED' : 'E_TIMEOUT' });
    await new Promise(resolve => setImmediate(resolve));
    f.receive({ id: f.sent.at(-1).id, ok: true, result: { transferId: `waiting-${mode}` } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reading, 1);
    if (mode === 'abort') controller.abort();
    if (mode === 'dispose') f.qtools.dispose();
    await rejected;
    assert.equal(returning, 1);
    const cleanups = f.sent.filter(message => message.method === 'context.writeAbort');
    assert.equal(cleanups.length, 1);
    assert.deepEqual(cleanups[0].params, { transferId: `waiting-${mode}` });
    assert.equal(f.sent.some(message => message.method === 'context.writeCommit'), false);
    f.qtools.dispose();
  }
});

test('late producer failure after cancellation is observed and never resumes host writes', async () => {
  const f = fixture(); f.offer(); f.activate();
  const controller = new AbortController();
  let rejectProducer;
  const producer = {
    [Symbol.asyncIterator]() { return this; },
    next() { return new Promise((_, reject) => { rejectProducer = reject; }); },
    return() { return Promise.reject(new Error('Producer cleanup failed.')); },
  };
  const writing = f.qtools.context.writeFile('save-file', producer, { signal: controller.signal });
  const rejected = assert.rejects(writing, { code: 'E_CANCELLED' });
  await new Promise(resolve => setImmediate(resolve));
  f.receive({ id: '1', ok: true, result: { transferId: 'late-producer' } });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await rejected;
  rejectProducer(new Error('Producer finally failed.'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.filter(message => message.method === 'context.writeAbort').length, 1);
  assert.equal(f.sent.some(message => ['context.writeChunk', 'context.writeCommit'].includes(message.method)), false);
  f.qtools.dispose();
});

test('save writes split Uint8Array and ArrayBuffer chunks at 64 KiB and preserve their bytes', async () => {
  const f = fixture(); f.offer(); f.activate();
  const first = Uint8Array.from({ length: 65539 }, (_, index) => index % 251);
  const last = new Uint8Array([254, 255]);
  const writing = f.qtools.context.writeFile('save-file', [first, Promise.resolve(last.buffer)]);
  await new Promise(resolve => setImmediate(resolve));
  f.receive({ id: '1', ok: true, result: { transferId: 'split-write' } });
  let total = 0;
  for (const bytes of [first.subarray(0, 65536), first.subarray(65536), last]) {
    await new Promise(resolve => setImmediate(resolve));
    const chunk = f.sent.at(-1);
    assert.equal(chunk.method, 'context.writeChunk');
    assert.equal(chunk.params.transferId, 'split-write');
    assert.deepEqual(new Uint8Array(Buffer.from(chunk.params.data, 'base64')), bytes);
    total += bytes.length;
    f.receive({ id: chunk.id, ok: true, result: { bytesWritten: total } });
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.at(-1).method, 'context.writeCommit');
  f.receive({ id: f.sent.at(-1).id, ok: true, result: { bytesWritten: total } });
  assert.deepEqual(await writing, { bytesWritten: 65541 });
  f.qtools.dispose();
  assert.equal(f.sent.some(message => message.method === 'context.writeAbort'), false);
});

test('empty save data commits an empty file without sending chunks', async () => {
  const f = fixture(); f.offer(); f.activate();
  const writing = f.qtools.context.writeFile('empty-save', new ArrayBuffer(0));
  await new Promise(resolve => setImmediate(resolve));
  f.receive({ id: '1', ok: true, result: { transferId: 'empty-write' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.at(-1).method, 'context.writeCommit');
  f.receive({ id: f.sent.at(-1).id, ok: true, result: { bytesWritten: 0 } });
  assert.deepEqual(await writing, { bytesWritten: 0 });
  assert.equal(f.sent.some(message => message.method === 'context.writeChunk'), false);
  f.qtools.dispose();
});

test('invalid and oversized save chunks release the transfer without writing or committing', async () => {
  for (const [data, code] of [
    [[new DataView(new ArrayBuffer(4))], 'E_INVALID_PARAMS'],
    [new Uint8Array(256 * 1024 * 1024 + 1), 'E_TOO_LARGE'],
  ]) {
    const f = fixture(); f.offer(); f.activate();
    const writing = f.qtools.context.writeFile('invalid-save', data);
    const rejected = assert.rejects(writing, { code });
    await new Promise(resolve => setImmediate(resolve));
    f.receive({ id: '1', ok: true, result: { transferId: 'invalid-write' } });
    await rejected;
    assert.equal(f.sent.at(-1).method, 'context.writeAbort');
    assert.deepEqual(f.sent.at(-1).params, { transferId: 'invalid-write' });
    assert.equal(f.sent.some(message => ['context.writeChunk', 'context.writeCommit'].includes(message.method)), false);
    f.qtools.dispose();
  }
});

test('disposing with a pending host dialog sends its concrete abort before the channel closes', async () => {
  const f = fixture(); f.offer(); f.activate();
  const prompting = f.qtools.dialog.prompt({ title: 'Name', message: 'Enter a name.' });
  const rejected = assert.rejects(prompting, { code: 'E_CONTEXT_EXPIRED' });
  await new Promise(resolve => setImmediate(resolve));
  const request = f.sent.at(-1);
  f.qtools.dispose();
  assert.equal(f.closed, true);
  assert.equal(f.sent.at(-1).method, 'dialog.abort');
  assert.deepEqual(f.sent.at(-1).params, { requestId: request.id });
  await rejected;
});

test('disposal rejects in-flight RPC and removes listeners and the port', async () => {
  const f = fixture(); f.offer(); f.activate();
  const task = f.qtools.capabilities(); await Promise.resolve();
  f.receive({ event: 'host.dispose', payload: { reason: 'closed' } });
  await assert.rejects(task, { code: 'E_CONTEXT_EXPIRED' });
  assert.equal(f.closed, true);
  await assert.rejects(f.qtools.storage.get('x'), { code: 'E_CONTEXT_EXPIRED' });
});

test('timeout and abort release pending calls and ignore late responses', async () => {
  const f = fixture(); f.offer(); f.activate();
  await assert.rejects(f.qtools.request('storage.get', { key: 'x' }, { timeoutMs: 2 }), { code: 'E_TIMEOUT' });
  f.receive({ id: '1', ok: true, result: 'too late' });
  const controller = new AbortController();
  const task = f.qtools.request('storage.get', { key: 'y' }, { signal: controller.signal });
  await Promise.resolve(); controller.abort();
  await assert.rejects(task, { code: 'E_CANCELLED' });
  const before = f.sent.length;
  await assert.rejects(f.qtools.request('storage.set', { key: 'huge', value: 'x'.repeat(300_000) }), { code: 'E_TOO_LARGE' });
  assert.equal(f.sent.length, before);
  f.qtools.dispose();
});

test('event unsubscribe and state adapter delegate to the host bridge', async () => {
  const f = fixture(); let calls = 0; let registered;
  const off = f.qtools.on('host.themeChanged', () => calls++);
  f.environment.__qtoolsState = { register(adapter) { registered = adapter; return () => { registered = null; }; } };
  const adapter = { version: 1, snapshot: () => ({ value: 42 }), restore() {} };
  const unregister = f.qtools.state.register(adapter);
  assert.equal(registered, adapter); unregister(); assert.equal(registered, null);
  f.offer(); f.activate();
  f.receive({ event: 'host.themeChanged', payload: { theme: 'dark' } }); off();
  f.receive({ event: 'host.themeChanged', payload: { theme: 'light' } });
  assert.equal(calls, 1); f.qtools.dispose();
});

test('chunk reader closes its host transfer when a consumer stops early', async () => {
  const f = fixture(); f.offer(); f.activate();
  const iterator = f.qtools.fs.readChunks('C:\\example.bin');
  const next = iterator.next(); await new Promise(resolve => setImmediate(resolve));
  f.receive({ id: '1', ok: true, result: { transferId: 'transfer-1', size: 10 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.at(-1).method, 'fs.readChunk');
  f.receive({ id: '2', ok: true, result: { data: 'YWJj', eof: false } });
  assert.deepEqual((await next).value, new Uint8Array([97, 98, 99]));
  const finish = iterator.return(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.at(-1).method, 'fs.close');
  f.receive({ id: '3', ok: true, result: null }); await finish; f.qtools.dispose();
});

test('network AbortSignal sends the concrete task abort rather than only rejecting the Promise', async () => {
  const f = fixture(); f.offer(); f.activate();
  const controller = new AbortController();
  const task = f.qtools.network.request({ url: 'https://example.com/', taskId: 'test-task' }, { signal: controller.signal });
  const rejected = assert.rejects(task, { code: 'E_CANCELLED' });
  await new Promise(resolve => setImmediate(resolve)); controller.abort();
  await rejected; await new Promise(resolve => setImmediate(resolve));
  const cancellation = f.sent.find(message => message.method === 'network.abort');
  assert.deepEqual(cancellation.params, { taskId: 'test-task' });
  f.receive({ id: cancellation.id, ok: true, result: { cancelled: true } }); f.qtools.dispose();
});

test('failed chunked write sends writeAbort and never commits a partial file', async () => {
  const f = fixture(); f.offer(); f.activate();
  const write = f.qtools.fs.writeChunks('C:\\result', [new Uint8Array([1, 2, 3])]);
  const rejected = assert.rejects(write, { code: 'E_PERMISSION_EXPIRED' });
  await new Promise(resolve => setImmediate(resolve));
  f.receive({ id: '1', ok: true, result: { transferId: 'write-1' } });
  await new Promise(resolve => setImmediate(resolve));
  f.receive({ id: '2', ok: false, error: { code: 'E_PERMISSION_EXPIRED', message: 'Revoked' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.at(-1).method, 'fs.writeAbort');
  f.receive({ id: '3', ok: true, result: null });
  await rejected; assert.equal(f.sent.some(message => message.method === 'fs.writeCommit'), false); f.qtools.dispose();
});

test('context reader follows nextOffset and closes its reference after EOF', async () => {
  const f = fixture(); f.offer(); f.activate();
  const iterator = f.qtools.context.readChunks('selected-file');
  const first = iterator.next(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.sent.at(-1).params, { ref: 'selected-file', offset: 0, length: 65536 });
  f.receive({ id: '1', ok: true, result: { dataBase64: 'YWJj', offset: 0, nextOffset: 3, eof: true, size: 3 } });
  assert.deepEqual((await first).value, new Uint8Array([97, 98, 99]));
  const finished = iterator.next(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.at(-1).method, 'context.closeFile');
  // A host that auto-closes at EOF may return not-found; cleanup remains idempotent.
  f.receive({ id: '2', ok: false, error: { code: 'E_NOT_FOUND', message: 'Already closed' } });
  assert.equal((await finished).done, true); f.qtools.dispose();
});

test('explicit disposal sends concrete cancellation for active host tasks before closing the port', async () => {
  const f = fixture(); f.offer(); f.activate();
  const network = f.qtools.network.request({ url: 'https://example.com/', taskId: 'network-task' });
  const process = f.qtools.process.execute({ executable: 'C:\\tool.exe', taskId: 'process-task' });
  const rejected = Promise.all([
    assert.rejects(network, { code: 'E_CONTEXT_EXPIRED' }),
    assert.rejects(process, { code: 'E_CONTEXT_EXPIRED' }),
  ]);
  await new Promise(resolve => setImmediate(resolve));
  f.qtools.dispose();
  assert.deepEqual(f.sent.slice(-2).map(({ method, params }) => ({ method, params })), [
    { method: 'network.abort', params: { taskId: 'network-task' } },
    { method: 'process.abort', params: { taskId: 'process-task' } },
  ]);
  assert.equal(f.closed, true);
  await rejected;
});

test('disposal releases file, download and context streams while consumers are paused at yield', async () => {
  for (const kind of ['file', 'network', 'context']) {
    const f = fixture(); f.offer(); f.activate();
    const iterator = kind === 'file' ? f.qtools.fs.readChunks('C:\\file.txt')
      : kind === 'network' ? f.qtools.network.downloadChunks({ url: 'https://example.com/file' })
        : f.qtools.context.readChunks('selected-file');
    const next = iterator.next(); await new Promise(resolve => setImmediate(resolve));
    if (kind !== 'context') {
      f.receive({ id: '1', ok: true, result: { transferId: 'stream-1', size: 100 } });
      await new Promise(resolve => setImmediate(resolve));
    }
    f.receive({ id: f.sent.at(-1).id, ok: true, result: kind === 'context'
      ? { dataBase64: 'YQ==', offset: 0, nextOffset: 1, eof: false, size: 100 }
      : { data: 'YQ==', offset: 0, eof: false } });
    assert.deepEqual((await next).value, new Uint8Array([97]));
    f.qtools.dispose();
    assert.equal(f.sent.at(-1).method, kind === 'file' ? 'fs.close' : kind === 'network' ? 'network.close' : 'context.closeFile');
    assert.deepEqual(f.sent.at(-1).params, kind === 'context' ? { ref: 'selected-file' } : { transferId: 'stream-1' });
    await iterator.return();
  }
});

test('disposal aborts an incomplete write even while its input producer is waiting', async () => {
  const f = fixture(); f.offer(); f.activate();
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  async function* chunks() { yield new Uint8Array([1]); await gate; yield new Uint8Array([2]); }
  const write = f.qtools.fs.writeChunks('C:\\result', chunks());
  const rejected = assert.rejects(write, { code: 'E_CONTEXT_EXPIRED' });
  await new Promise(resolve => setImmediate(resolve));
  f.receive({ id: '1', ok: true, result: { transferId: 'write-paused' } });
  await new Promise(resolve => setImmediate(resolve));
  f.receive({ id: '2', ok: true, result: {} });
  await new Promise(resolve => setImmediate(resolve));
  f.qtools.dispose();
  assert.equal(f.sent.at(-1).method, 'fs.writeAbort');
  assert.deepEqual(f.sent.at(-1).params, { transferId: 'write-paused' });
  resume(); await rejected;
  assert.equal(f.sent.some(message => message.method === 'fs.writeCommit'), false);
});

test('tray subscription, revision and async close replies stay scoped to the client', async () => {
  const f = fixture(); f.offer(); f.activate();
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const answer = () => f.receive({ id: f.sent.at(-1).id, ok: true, result: null });
  try {
    const events = [];
    const off = f.qtools.tray.onEvent(e => events.push(e.id));
    f.receive({ event: 'tray.event', payload: { id: 'open' } });
    off();
    f.receive({ event: 'tray.event', payload: { id: 'late' } });
    assert.deepEqual(events, ['open']);
    for (const name of ['create','update','getState','remove']) {
      const promise = f.qtools.tray[name]({ revision: 7 });
      await flush();
      assert.equal(f.sent.at(-1).method, 'tray.' + name);
      if (name === 'update') assert.equal(f.sent.at(-1).params.revision, 7);
      answer(); await promise;
    }
    const stop = f.qtools.window.onCloseRequested(async () => 'cancel');
    assert.throws(() => f.qtools.window.onCloseRequested(() => 'hide'));
    await flush(); assert.equal(f.sent.at(-1).method, 'window.watchClose'); answer();
    f.receive({ event: 'host.closeRequested', payload: { requestId: 42 } });
    await flush();
    assert.equal(f.sent.at(-1).method, 'window.resolveClose');
    assert.deepEqual(f.sent.at(-1).params, { requestId: 42, action: 'cancel' });
    answer(); stop(); await flush();
    assert.equal(f.sent.at(-1).params.enabled, false); answer();
  } finally { f.qtools.dispose(); }
});
