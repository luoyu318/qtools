import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// Resolve the declared package rather than a checkout-relative sibling, so
// init also works when the CLI is installed from its npm tarball.
const sdkRuntime = createRequire(import.meta.url).resolve('@qtools/plugin-sdk/runtime.js');
export async function initProject(target, { id, name } = {}) {
  target = path.resolve(target);
  const slug = path.basename(target).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'my-plugin';
  id ||= `dev.example.${slug}`;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/.test(id)) throw new Error('Use a lower-case reverse-domain --id.');
  const entries = await fs.readdir(target).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  if (entries.length) throw new Error('init requires a new or empty directory.');
  const cli = fileURLToPath(new URL('./bin/qtools-plugin.mjs', import.meta.url));
  const manifest = {
    manifestVersion: 2, id, version: '0.1.0', name: name || slug, description: 'A Qtools plugin created with qtools-plugin init.', publisher: 'Local developer',
    engines: { qtools: '>=0.2.0, <1.0.0' }, entry: 'dist/index.html',
    contributes: { commands: [{ id: 'main', title: name || slug, keywords: [slug], accepts: { textMimeTypes: ['text/plain'] } }] },
    permissions: [{ id: 'context.text', reason: 'Read only the text explicitly passed to this plugin command' }, { id: 'storage', reason: 'Save this plugin own editor content between activations' }],
    data: { version: 1, compatibleVersions: [] },
  };
  const source = {
    'manifest.json': JSON.stringify(manifest, null, 2) + '\n',
    'package.json': JSON.stringify({ name: slug, private: true, type: 'module', scripts: { build: `node ${JSON.stringify(cli)} build .`, validate: `node ${JSON.stringify(cli)} validate .`, dev: `node ${JSON.stringify(cli)} dev .`, test: 'node --test plugin.test.mjs', pack: `node ${JSON.stringify(cli)} pack .` } }, null, 2) + '\n',
    '.gitignore': 'dist/\n*.qplugin\n',
    'README.md': `# ${name || slug}\n\nQtools plugin v2. From this directory run \`npm test\`, \`npm run validate\`, \`npm run dev\`, then \`npm run pack\`. CLI paths point to the local Qtools checkout; install qtools-plugin and replace them with its executable when distributing source.\n\nThe dev preview uses mock storage and denies filesystem/network/native requests. Install the generated .qplugin in Qtools to test real permissions. Source lives in src/. No install/activation step executes native processes or writes user files.\n`,
    'src/index.html': '<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Qtools plugin</title><link rel="stylesheet" href="./plugin.css"></head><body><main><h1 id="title">Qtools plugin</h1><p id="status" role="status">Waiting for Qtools…</p><textarea id="editor" aria-label="Text"></textarea><button id="save">Save plugin preference</button></main><script src="./qtools-sdk.js"></script><script src="./plugin.js"></script></body></html>\n',
    'src/plugin.css': ':root{color-scheme:light dark;font-family:system-ui,sans-serif}body{margin:0;padding:20px}main{max-width:800px;margin:auto}textarea{display:block;box-sizing:border-box;width:100%;height:180px;margin:16px 0;padding:12px}button{padding:8px 16px}p{min-height:1.5em}\n',
    'src/plugin.js': `const qtools = QtoolsPlugin.createQtools({ protocol: 'qtools.plugin/2' });
const editor = document.querySelector('#editor');
const status = document.querySelector('#status');
qtools.on('host.activate', activation => { editor.value = activation.context?.kind === 'text' ? activation.context.text : activation.query; status.textContent = 'Ready'; });
qtools.on('host.themeChanged', theme => { document.documentElement.style.colorScheme = theme.theme; });
qtools.state.register({ version: 1, snapshot: () => ({ text: editor.value }), restore: saved => { editor.value = saved.text; } });
document.querySelector('#save').addEventListener('click', async () => { try { await qtools.storage.set('text', editor.value); status.textContent = 'Saved in this plugin namespace'; } catch (error) { status.textContent = error.code + ': ' + error.message; } });
`,
    'plugin.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
test('template contributes a text command and only the permissions it uses', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('./manifest.json', import.meta.url)));
  assert.equal(manifest.contributes.commands[0].id, 'main');
  assert.deepEqual(manifest.permissions.map(permission => permission.id), ['context.text', 'storage']);
});\n`,
  };
  await fs.mkdir(path.join(target, 'src'), { recursive: true });
  for (const [name, content] of Object.entries(source)) await fs.writeFile(path.join(target, name), content, { flag: 'wx' });
  await fs.copyFile(sdkRuntime, path.join(target, 'src', 'qtools-sdk.js'));
  return { root: target, manifest };
}
