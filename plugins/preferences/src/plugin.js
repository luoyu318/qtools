const qtools = QtoolsPlugin.createQtools({ protocol: 'qtools.plugin/3' });
window.exampleQtools = qtools;

const output = document.querySelector('#result');
const value = id => document.getElementById(id).value.trim();

qtools.on('host.activate', () => {
  output.textContent = '已就绪。点击按钮读取或保存本插件的偏好。';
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
  if (action === 'save') {
    await qtools.storage.set('preference', value('text'));
    return { saved: true };
  }
  if (action === 'load') {
    const saved = await qtools.storage.get('preference');
    if (typeof saved === 'string') document.querySelector('#text').value = saved;
    return saved;
  }
  throw new Error(`Unknown action: ${action}`);
}

for (const button of document.querySelectorAll('button[data-action]')) {
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      const result = await run(button.dataset.action);
      output.textContent = JSON.stringify(result ?? null, null, 2);
    } catch (error) {
      output.textContent = `${error.code || 'ERROR'}: ${error.message}`;
    } finally {
      button.disabled = false;
    }
  });
}
