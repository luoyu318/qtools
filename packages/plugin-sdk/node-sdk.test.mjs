import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createNodeClient, qtools } from './node.js';

function fixture() {
  const calls = [], handlers = new Map(), stops = new Set(), activations = new Set();
  const transport = {
    activation: null,
    runtime: Object.freeze({ pluginId: 'dev.example.test', version: '1.0.0', sessionId: 'node-session', dataPath: 'data', nodeVersion: process.version }),
    ready() { return Promise.resolve(this.activation); },
    request(method, params, options) { calls.push({ method, params, options }); return Promise.resolve({ method, params }); },
    handle(method, handler) { handlers.set(method, handler); return () => handlers.delete(method); },
    onStop(handler) { stops.add(handler); return () => stops.delete(handler); },
    onActivate(handler) { activations.add(handler); return () => activations.delete(handler); },
  };
  return { calls, handlers, stops, activations, transport, sdk: createNodeClient(transport) };
}

test('Node entry keeps ESM and CJS singleton identity and reports missing host explicitly', async () => {
  assert.equal(createRequire(import.meta.url)('./node.cjs').qtools, qtools);
  await assert.rejects(qtools.storage.get('missing-host'), { code: 'E_CONTEXT_EXPIRED' });
});

test('Node host methods preserve payloads, request options and runtime metadata', async () => {
  const f = fixture();
  const controller = new AbortController();
  const options = { signal: controller.signal, timeoutMs: 1234 };
  await f.sdk.storage.set('result', { done: true }, options);
  await f.sdk.notifications.show({ message: 'Finished' });
  await f.sdk.dialog.prompt({ title: 'Name' });
  await f.sdk.context.saveFile({ suggestedName: 'export.bin' });
  assert.deepEqual(f.calls.map(call => call.method), ['storage.set', 'notifications.show', 'dialog.prompt', 'context.saveFile']);
  assert.equal(f.calls[0].options, options);
  assert.equal(f.sdk.runtime, f.transport.runtime);
  assert.equal(await f.sdk.ready(), null);
});

test('Node read-only storage and system APIs preserve payloads, options and results', async () => {
  const f = fixture();
  const controller = new AbortController();
  const options = { signal: controller.signal, timeoutMs: 1234 };
  const results = [
    { keys: ['a'], total: 1, nextOffset: null },
    { keys: ['b'], total: 3, nextOffset: 2 },
    true,
    { a: null },
    { usedBytes: 5, quotaBytes: 1048576, keyCount: 1 },
    'light',
    { home: 'D:\\用户', desktop: null, documents: null, downloads: null, pictures: null, music: null, videos: null },
    { items: [], total: 0, nextOffset: null },
    { items: [{ id: 'app:example', name: 'Example', path: 'shell:AppsFolder\\Example!App' }], total: 2, nextOffset: null },
  ];
  f.transport.request = (method, params, forwardedOptions) => {
    f.calls.push({ method, params, options: forwardedOptions });
    return Promise.resolve(results[f.calls.length - 1]);
  };
  for (const [invoke, method, params, forwardedOptions] of [
    [() => f.sdk.storage.keys(), 'storage.keys', {}, undefined],
    [() => f.sdk.storage.keys({ offset: 1, limit: 2 }, options), 'storage.keys', { offset: 1, limit: 2 }, options],
    [() => f.sdk.storage.has('a', options), 'storage.has', { key: 'a' }, options],
    [() => f.sdk.storage.getMany(['a', 'missing'], options), 'storage.getMany', { keys: ['a', 'missing'] }, options],
    [() => f.sdk.storage.getUsage(options), 'storage.getUsage', {}, options],
    [() => f.sdk.system.getTheme(options), 'system.getTheme', {}, options],
    [() => f.sdk.system.getPaths(options), 'system.getPaths', {}, options],
    [() => f.sdk.system.getInstalledApps(), 'system.getInstalledApps', {}, undefined],
    [() => f.sdk.system.getInstalledApps({ offset: 1, limit: 10 }, options), 'system.getInstalledApps', { offset: 1, limit: 10 }, options],
  ]) {
    assert.deepEqual(await invoke(), results[f.calls.length - 1]);
    const call = f.calls.at(-1);
    assert.equal(call.method, method);
    assert.deepEqual(call.params, params);
    assert.equal(call.options, forwardedOptions);
  }
  const error = Object.assign(new Error('Response too large.'), { code: 'E_TOO_LARGE' });
  f.transport.request = () => Promise.reject(error);
  await assert.rejects(f.sdk.storage.getMany(['large']), error);
});

test('Node path picker forwards options and returns real paths or null without reshaping', async () => {
  const f = fixture();
  const paths = ['D:\\工作目录\\报告.txt', '\\\\server\\share\\other.txt'];
  const results = [paths, ['D:\\工作目录'], null];
  f.transport.request = (method, params, options) => {
    f.calls.push({ method, params, options });
    return Promise.resolve(results.shift());
  };
  const controller = new AbortController();
  const onCancel = () => {};
  const options = { signal: controller.signal, timeoutMs: 120_000, onCancel };
  assert.deepEqual(await f.sdk.context.selectPaths({ directory: false, multiple: true }, options), paths);
  assert.equal(f.calls[0].method, 'context.selectPaths');
  assert.equal(f.calls[0].params.directory, false);
  assert.equal(f.calls[0].params.multiple, true);
  assert.equal(typeof f.calls[0].params.taskId, 'string');
  assert.ok(f.calls[0].params.taskId);
  assert.deepEqual(f.calls[0].options, options);
  assert.deepEqual(await f.sdk.context.selectPaths({ directory: true }), ['D:\\工作目录']);
  assert.equal(f.calls[1].options.timeoutMs, 300_000);
  assert.equal(f.calls[1].params.directory, true);
  assert.equal(await f.sdk.context.selectPaths(), null);
  assert.deepEqual(Object.keys(f.calls[2].params), ['taskId']);
  assert.equal(f.calls[2].options.timeoutMs, 300_000);
  assert.equal(new Set(f.calls.map(call => call.params.taskId)).size, 3);
});

test('backend handlers and lifecycle hooks can be registered and removed', async () => {
  const f = fixture();
  const remove = f.sdk.backend.handle('double', ({ value }) => value * 2);
  assert.equal(await f.handlers.get('double')({ value: 8 }), 16);
  remove();
  assert.equal(f.handlers.size, 0);
  let closed = 0, activated = 0;
  const removeStop = f.sdk.lifecycle.onStop(() => { closed++; });
  const removeActivate = f.sdk.onActivate(() => { activated++; });
  for (const handler of f.stops) await handler();
  for (const handler of f.activations) await handler({});
  assert.equal(closed, 1); assert.equal(activated, 1);
  removeStop(); removeActivate();
  assert.equal(f.stops.size, 0); assert.equal(f.activations.size, 0);
  assert.throws(() => f.sdk.backend.handle('', () => {}), { code: 'E_INVALID_PARAMS' });
});

test('command handlers register under the host command route and can be removed', async () => {
  const f = fixture();
  const invocation = { commandId: 'convert-text', query: 'convert', invocation: 'search', context: null };
  const remove = f.sdk.commands.register('convert-text', params => ({ query: params.query }));
  assert.deepEqual(await f.handlers.get('command.convert-text')(invocation), { query: 'convert' });
  remove();
  assert.equal(f.handlers.has('command.convert-text'), false);
  assert.throws(() => f.sdk.commands.register('Convert Text', () => {}), { code: 'E_INVALID_PARAMS' });
  assert.throws(() => f.sdk.commands.register('valid-id', null), { code: 'E_INVALID_PARAMS' });
});

test('search providers preserve query, result data and cancellation context and unregister both routes', async () => {
  const f = fixture();
  const controller = new AbortController();
  const call = { sessionId: 'node-session', taskId: 'search-task', signal: controller.signal };
  const result = { id: 'sum', title: '420', data: { value: 420 } };
  const provider = {
    search(query, context) {
      assert.equal(query, '12*35');
      assert.equal(context, call);
      return [result];
    },
    execute(selection, context) {
      assert.deepEqual(selection, { query: '12*35', id: 'sum', data: { value: 420 } });
      assert.equal(context.signal, controller.signal);
      return selection.data.value;
    },
  };
  const remove = f.sdk.search.registerProvider('calculator', provider);
  assert.deepEqual(await f.handlers.get('search.query.calculator')({ query: '12*35' }, call), [result]);
  assert.equal(await f.handlers.get('search.execute.calculator')({ query: '12*35', id: 'sum', data: { value: 420 } }, call), 420);
  assert.throws(() => f.sdk.search.registerProvider('calculator', provider), { code: 'E_CONFLICT' });
  remove();
  assert.equal(f.handlers.has('search.query.calculator'), false);
  assert.equal(f.handlers.has('search.execute.calculator'), false);
  const replacement = f.sdk.search.registerProvider('calculator', provider);
  remove();
  assert.equal(f.handlers.has('search.query.calculator'), true);
  replacement();
  assert.equal(f.handlers.size, 0);
  assert.throws(() => f.sdk.search.registerProvider('Invalid Name', provider), { code: 'E_INVALID_PARAMS' });
  assert.throws(() => f.sdk.search.registerProvider('valid-id', { search() {} }), { code: 'E_INVALID_PARAMS' });
  assert.throws(() => f.sdk.search.registerProvider('valid-id', null), { code: 'E_INVALID_PARAMS' });
});

test('search registration rolls back when its execute route cannot be installed', () => {
  const f = fixture();
  const provider = { search: () => [], execute: () => null };
  const originalHandle = f.transport.handle;
  f.transport.handle = (method, handler) => {
    if (method === 'search.execute.calculator') throw Object.assign(new Error('Route exists.'), { code: 'E_CONFLICT' });
    return originalHandle(method, handler);
  };
  assert.throws(() => f.sdk.search.registerProvider('calculator', provider), { code: 'E_CONFLICT' });
  assert.equal(f.handlers.size, 0);
  f.transport.handle = originalHandle;
  const remove = f.sdk.search.registerProvider('calculator', provider);
  assert.equal(f.handlers.size, 2);
  remove();
});

test('Node tray and independent window requests use the plugin transport', async () => {
  const f = fixture();
  await f.sdk.tray.create({ tooltip: 'App' });
  await f.sdk.tray.update({ revision: 3, tooltip: 'Done' });
  await f.sdk.window.show({ commandId: 'main' });
  await f.sdk.tray.getState();
  await f.sdk.tray.remove();
  assert.deepEqual(f.calls.map(c => c.method), ['tray.create','tray.update','window.show','tray.getState','tray.remove']);
  assert.deepEqual(f.calls[2].params, {commandId:'main'});
});
