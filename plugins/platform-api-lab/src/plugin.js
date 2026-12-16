const qtools = QtoolsPlugin.createQtools({ protocol: 'qtools.plugin/3' });
const result = document.querySelector('#result');
const status = document.querySelector('#status');
const note = document.querySelector('#note');
const buttons = [...document.querySelectorAll('button')];
let connected = false;
let busy = false;

function updateButtons() {
  buttons.forEach(button => { button.disabled = !connected || busy; });
}

function show(value, message = '完成', error = false) {
  result.textContent = JSON.stringify(value ?? null, null, 2);
  status.textContent = message;
  status.dataset.error = String(error);
}

async function run(label, operation, success = `${label}完成`) {
  if (!connected || busy) return;
  busy = true;
  updateButtons();
  status.textContent = `${label}…`;
  try {
    show(await operation(), success);
  } catch (error) {
    show({ code: error.code ?? 'E_PLUGIN', message: error.message }, `${label}失败`, true);
  } finally {
    busy = false;
    updateButtons();
  }
}

let pingSequence = 0;

async function pingBackend() {
  const message = '事件 ' + ++pingSequence;
  let unsubscribe;
  let timeout;
  try {
    // A fast reply can arrive before emit resolves. Subscribe first and
    // keep the button busy until both the send and its own reply finish.
    const reply = new Promise((resolve, reject) => {
      unsubscribe = qtools.backend.on('lab.node.pong', payload => {
        if (payload?.message === message) resolve(payload);
      });
      timeout = setTimeout(() => reject(new Error('等待 Node 后台事件超时')), 5000);
    });
    const [payload] = await Promise.all([reply, qtools.backend.emit('lab.ui.ping', { message })]);
    return payload;
  } finally {
    clearTimeout(timeout);
    unsubscribe?.();
  }
}

document.querySelector('#snapshot').addEventListener('click', () => run('读取系统与存储摘要', async () => {
  const [theme, paths, apps, keys, usage, backend] = await Promise.all([
    qtools.system.getTheme(),
    qtools.system.getPaths(),
    qtools.system.getInstalledApps({ offset: 0, limit: 5 }),
    qtools.storage.keys({ limit: 20 }),
    qtools.storage.getUsage(),
    qtools.backend.invoke('lab.snapshot'),
  ]);
  return {
    ui: { theme, availablePathNames: Object.entries(paths).filter(([, value]) => value !== null).map(([key]) => key), apps: { visible: apps.items.length, total: apps.total, nextOffset: apps.nextOffset }, keys, usage },
    node: backend,
  };
}));

document.querySelector('#save').addEventListener('click', () => run('UI 写共享存储', async () => {
  const value = { text: note.value, savedAt: new Date().toISOString() };
  await qtools.storage.set('lab.ui.note', value);
  return { saved: value, present: await qtools.storage.has('lab.ui.note') };
}));

document.querySelector('#read').addEventListener('click', () => run('Node 读取共享存储', () => qtools.backend.invoke('lab.storage.read')));
document.querySelector('#picker').addEventListener('click', () => run('Node 打开文件选择器', () => qtools.backend.invoke('lab.paths.select')));
document.querySelector('#event').addEventListener('click', () =>
  run('发送并等待后台事件', pingBackend, '收到 Node 后台事件'));
document.querySelector('#stream').addEventListener('click', () => run('消费后台流', async () => {
  const items = [];
  for await (const item of qtools.backend.stream('lab.stream', { count: 5 })) items.push(item);
  return items;
}));
document.querySelector('#capabilities').addEventListener('click', () => run('读取宿主 API 清单', () => qtools.capabilities()));

qtools.on('host.activate', activation => {
  const context = activation.context;
  if (context?.kind === 'text') note.value = context.text.slice(0, 2000);
  const summary = context?.kind === 'files' || context?.kind === 'image'
    ? { kind: context.kind, source: context.source, items: context.items.map(item => ({ name: item.name, mimeType: item.mimeType, size: item.size, kind: item.kind })) }
    : context?.kind === 'text' ? { kind: context.kind, source: context.source, mimeType: context.mimeType, characters: [...context.text].length }
      : null;
  show({ commandId: activation.commandId, invocation: activation.invocation, context: summary }, '收到插件激活');
});

qtools.ready().then(activation => {
  document.documentElement.style.colorScheme = activation.theme;
  connected = true;
  updateButtons();
  show({ sessionId: activation.sessionId, commandId: activation.commandId }, '宿主连接成功');
  document.body.dataset.ready = 'true';
}).catch(error => show({ code: error.code, message: error.message }, '宿主连接失败', true));
