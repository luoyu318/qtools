const qtools = QtoolsPlugin.createQtools({ protocol: 'qtools.plugin/3' });
window.exampleQtools = qtools;

const output = document.querySelector('#result');
const value = id => document.getElementById(id).value.trim();
let controller = null;

qtools.on('host.activate', () => {
  output.textContent = '已就绪。填写文件路径和上传网址后，点击按钮开始传输。';
});
qtools.on('host.themeChanged', ({ theme }) => {
  document.documentElement.style.colorScheme = theme;
});
qtools.state.register({
  version: 1,
  snapshot: () => ({
    fields: Object.fromEntries([...document.querySelectorAll('input')].map(input => [input.id, input.value])),
    output: output.textContent,
  }),
  restore: saved => {
    for (const [id, text] of Object.entries(saved.fields)) document.getElementById(id).value = text;
    output.textContent = saved.output;
  },
});

async function run(action) {
  if (action === 'capabilities') return qtools.capabilities();
  const url = new URL(value('url'));
  const path = value('path');
  if (!path) throw new Error('请先填写要上传的文件绝对路径。');
  if (action === 'upload') {
    return qtools.network.upload({ url: url.href, method: 'POST', path, responseEncoding: 'utf8' }, { signal: controller.signal });
  }
  throw new Error(`Unknown action: ${action}`);
}

for (const button of document.querySelectorAll('button[data-action]')) {
  button.addEventListener('click', async () => {
    const action = button.dataset.action;
    if (action === 'cancel') {
      controller?.abort();
      output.textContent = '已请求取消当前上传。';
      return;
    }
    if (controller) return;
    controller = new AbortController();
    for (const actionButton of document.querySelectorAll('button[data-action]')) {
      if (actionButton.dataset.action !== 'cancel') actionButton.disabled = true;
    }
    try {
      const result = await run(action);
      output.textContent = JSON.stringify(result ?? null, null, 2);
    } catch (error) {
      output.textContent = `${error.code || 'ERROR'}: ${error.message}`;
    } finally {
      controller = null;
      for (const actionButton of document.querySelectorAll('button[data-action]')) actionButton.disabled = false;
    }
  });
}
