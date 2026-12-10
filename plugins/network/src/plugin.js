const qtools = QtoolsPlugin.createQtools({ protocol: 'qtools.plugin/3' });
window.exampleQtools = qtools;

const output = document.querySelector('#result');
const value = id => document.getElementById(id).value.trim();
let controller = null;

qtools.on('host.activate', () => {
  output.textContent = '已就绪。输入网址后，可发送请求或下载响应。';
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
  if (action === 'request') {
    return qtools.network.request({ url: url.href, responseEncoding: 'utf8' }, { signal: controller.signal });
  }
  if (action === 'download') {
    let bytes = 0;
    for await (const chunk of qtools.network.downloadChunks({ url: url.href }, { signal: controller.signal })) bytes += chunk.length;
    return { bytes };
  }
  throw new Error(`Unknown action: ${action}`);
}

for (const button of document.querySelectorAll('button[data-action]')) {
  button.addEventListener('click', async () => {
    const action = button.dataset.action;
    if (action === 'cancel') {
      controller?.abort();
      output.textContent = '已请求取消当前传输。';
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
