import { qtools } from '@qtools/plugin-sdk/node';
import { searchResults } from './search.mjs';

const unregister = [];

unregister.push(qtools.backend.handle('lab.snapshot', async () => {
  const [theme, paths, usage, appPage] = await Promise.all([
    qtools.system.getTheme(),
    qtools.system.getPaths(),
    qtools.storage.getUsage(),
    qtools.system.getInstalledApps({ offset: 0, limit: 5 }),
  ]);
  return {
    runtime: {
      pluginId: qtools.runtime.pluginId,
      sourcePluginId: qtools.runtime.sourcePluginId ?? qtools.runtime.pluginId,
      nodeVersion: qtools.runtime.nodeVersion,
    },
    theme,
    availablePaths: Object.entries(paths).filter(([, value]) => value !== null).map(([key]) => key),
    storage: usage,
    apps: { firstPageCount: appPage.items.length, total: appPage.total, nextOffset: appPage.nextOffset },
  };
}));

unregister.push(qtools.backend.handle('lab.storage.read', async () => ({
  uiValue: await qtools.storage.get('lab.ui.note'),
  nodeValue: await qtools.storage.get('lab.node.note'),
  keys: await qtools.storage.keys({ limit: 20 }),
  usage: await qtools.storage.getUsage(),
})));

unregister.push(qtools.backend.handle('lab.event.ping', async ({ message = 'hello from UI' } = {}, call) => {
  await qtools.backend.emit('lab.node.pong', { message, received: true }, { sessionId: call.sessionId });
  return { sent: true };
}));

unregister.push(qtools.backend.handle('lab.stream', async function* ({ count = 5 } = {}, { signal }) {
  const boundedCount = Math.max(1, Math.min(10, Number.isInteger(count) ? count : 5));
  for (let index = 1; index <= boundedCount; index += 1) {
    signal.throwIfAborted();
    yield { index, total: boundedCount, message: `流项目 ${index}/${boundedCount}` };
  }
}));

unregister.push(qtools.backend.handle('lab.paths.select', async () => {
  const paths = await qtools.context.selectPaths({ multiple: true });
  if (!paths) return { cancelled: true, count: 0 };
  return { cancelled: false, count: paths.length, names: paths.map(path => path.split(/[\\/]/).pop()) };
}));

unregister.push(qtools.backend.on('lab.ui.ping', async (data, sender) => {
  await qtools.backend.emit('lab.node.pong', {
    message: typeof data?.message === 'string' ? data.message : '',
    source: 'event',
  }, { sessionId: sender.sessionId });
}));

unregister.push(qtools.commands.register('action-probe', async (input, { signal }) => {
  signal.throwIfAborted();
  const result = {
    commandId: input.commandId,
    invocation: input.invocation,
    query: input.query,
    contextKind: input.context?.kind ?? null,
    completedAt: new Date().toISOString(),
  };
  await qtools.notifications.show({ title: 'API Lab action 已执行', message: `调用方式：${result.invocation}` });
  return result;
}));

unregister.push(qtools.commands.register('background-probe', async (input, { signal }) => {
  signal.throwIfAborted();
  await qtools.storage.set('lab.node.note', {
    commandId: input.commandId,
    invocation: input.invocation,
    query: input.query,
    completedAt: new Date().toISOString(),
  });
  await qtools.notifications.show({ title: 'API Lab background 已执行', message: 'Node 后台已写入共享存储。' });
  return await qtools.storage.get('lab.node.note');
}));

unregister.push(qtools.search.registerProvider('lab-calculator', {
  search(query, { signal }) {
    signal.throwIfAborted();
    return searchResults(query);
  },
  async execute(result, { signal }) {
    signal.throwIfAborted();
    if (typeof result.data?.value !== 'string') throw new TypeError('动态搜索结果已失效，请重新搜索。');
    await qtools.clipboard.writeText(result.data.value, { signal });
    await qtools.notifications.show({ title: 'API Lab 动态搜索', message: '结果已复制到剪贴板。' }, { signal });
    return { copied: true };
  },
}));

qtools.lifecycle.onStop(() => {
  for (const remove of unregister.reverse()) remove();
});
