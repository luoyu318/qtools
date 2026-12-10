const qtools = QtoolsPlugin.createQtools({ protocol: 'qtools.plugin/3' });
const editor = document.querySelector('#editor');
const status = document.querySelector('#status');
const result = document.querySelector('#result');
const buttons = [...document.querySelectorAll('.action')];
let connected = false;
let busy = false;
function updateButtons() { buttons.forEach(button => { button.disabled = !connected || busy; }); }
function show(value, message = '执行成功', error = false) {
  result.textContent = JSON.stringify(value ?? null, null, 2);
  status.textContent = message;
  status.dataset.error = String(error);
}
function bind(id, operation) {
  document.querySelector(`#${id}`).addEventListener('click', async () => {
    if (!connected || busy) return;
    busy = true; updateButtons(); status.textContent = '正在执行…';
    try { show(await operation()); }
    catch (error) { show({ code: error.code ?? 'E_PLUGIN', message: error.message }, '执行失败', true); }
    finally { busy = false; updateButtons(); }
  });
}
bind('runtime', () => qtools.backend.invoke('runtime'));
bind('echo', () => qtools.backend.invoke('echo', { text: editor.value }));
bind('file', () => qtools.backend.invoke('file.roundtrip', { text: editor.value }));
bind('stream', () => qtools.backend.invoke('file.stream'));
bind('child', () => qtools.backend.invoke('child'));
bind('store', async () => { await qtools.storage.set('workbench.text', editor.value); return { saved: true, text: editor.value, source: 'UI → host storage' }; });
bind('restore', () => qtools.backend.invoke('storage.read'));
bind('notify', async () => { await qtools.ui.notify('UI 与宿主 API 通信正常', 'Node 开发能力示例'); return { delivered: true }; });
bind('confirm', async () => ({ confirmed: await qtools.dialog.confirm({ title: '业务确认', message: '这是普通业务确认，点击确认或取消后，插件会显示你的选择。', confirmLabel: '确认', cancelLabel: '取消' }) }));
bind('capabilities', () => qtools.capabilities());
qtools.on('host.themeChanged', theme => { document.documentElement.style.colorScheme = theme.theme; });
qtools.on('host.activate', activation => {
  if (activation.context?.kind === 'text') editor.value = activation.context.text.slice(0, 8000);
});
qtools.state.register({ version: 1, snapshot: () => ({ text: editor.value }), restore: saved => { if (typeof saved.text === 'string') editor.value = saved.text; } });
updateButtons();
qtools.ready().then(async activation => {
  document.documentElement.style.colorScheme = activation.theme;
  connected = true; busy = true; updateButtons();
  try { show(await qtools.backend.invoke('runtime'), '后台已就绪'); }
  catch (error) { show({ code: error.code, message: error.message }, '后台连接失败', true); }
  finally { busy = false; updateButtons(); document.body.dataset.ready = 'true'; }
}).catch(error => show({ code: error.code, message: error.message }, '宿主连接失败', true));
