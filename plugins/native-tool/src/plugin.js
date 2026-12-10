const qtools = QtoolsPlugin.createQtools({ protocol: 'qtools.plugin/3' });
window.exampleQtools = qtools;

const output = document.querySelector('#result');
const value = id => document.getElementById(id).value.trim();
let controller = null;

qtools.on('host.activate', () => {
  output.textContent = '已就绪。输入程序路径和参数后，可运行指定程序。';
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
  const executable = value('executable');
  if (!executable) throw new Error('请先填写要运行的程序绝对路径。');
  const args = JSON.parse(value('args'));
  const cwd = value('cwd');
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) throw new Error('参数必须是字符串数组。');
  if (action === 'execute') {
    return qtools.process.execute({ executable, args, ...(cwd ? { cwd } : {}), timeoutMs: 10000 }, { signal: controller.signal, timeoutMs: 300000 });
  }
  throw new Error(`Unknown action: ${action}`);
}

for (const button of document.querySelectorAll('button[data-action]')) {
  button.addEventListener('click', async () => {
    const action = button.dataset.action;
    if (action === 'cancel') {
      controller?.abort();
      output.textContent = '已请求停止当前程序。';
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
