const qtools = QtoolsPlugin.createQtools({ protocol: 'qtools.plugin/3' });
window.exampleQtools = qtools;

const output = document.querySelector('#result');
const value = id => document.getElementById(id).value.trim();

qtools.on('host.activate', () => {
  output.textContent = '已就绪。输入目录后，可列出文件或转换文本副本。';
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
  const directory = value('directory');
  if (!directory) throw new Error('请先填写要处理的目录绝对路径。');
  const listing = await qtools.fs.list({ path: directory });
  if (action === 'list') return listing;
  if (action === 'batch') {
    const completed = [];
    const entries = listing.entries
      .filter(entry => !entry.isDirectory && /\.txt$/i.test(entry.name) && !entry.name.endsWith('.uppercase.txt') && entry.size <= 65536)
      .slice(0, 10);
    for (const entry of entries) {
      const text = await qtools.fs.read({ path: entry.path, encoding: 'utf8' });
      const destination = `${entry.path}.uppercase.txt`;
      await qtools.fs.write({ path: destination, data: text.data.toUpperCase(), encoding: 'utf8', createNew: true });
      completed.push(destination);
    }
    return { completed };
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
