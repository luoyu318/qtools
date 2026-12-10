import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// Resolve the declared package rather than a checkout-relative sibling, so
// init also works when the CLI is installed from its npm tarball.
const sdkRuntime = createRequire(import.meta.url).resolve('@qtools/plugin-sdk/runtime.js');
export async function initProject(target, { id, name, manifestVersion, template = 'ui' } = {}) {
  if (!['ui', 'node', 'hybrid'].includes(template)) throw new Error('template must be ui, node or hybrid.');
  manifestVersion ??= 3;
  if (template !== 'ui' && Number(manifestVersion) !== 3) throw new Error('Node and hybrid templates require manifest v3.');
  target = path.resolve(target);
  const slug = path.basename(target).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'my-plugin';
  id ||= `dev.example.${slug}`;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/.test(id)) throw new Error('Use a lower-case reverse-domain --id.');
  const entries = await fs.readdir(target).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  if (entries.length) throw new Error('init requires a new or empty directory.');
  const cli = fileURLToPath(new URL('./bin/qtools-plugin.mjs', import.meta.url));
  if (![2, 3].includes(Number(manifestVersion))) throw new Error('manifest-version must be 2 or 3.');
  const manifest = {
    manifestVersion: Number(manifestVersion), id, version: '0.1.0', name: name || slug, description: 'A Qtools plugin created with qtools-plugin init.', publisher: 'Local developer',
    engines: Number(manifestVersion) === 3 ? { qtools: '>=0.4.0, <1.0.0', node: '>=24.0.0, <25.0.0' } : { qtools: '>=0.2.0, <1.0.0' }, entry: 'dist/index.html', ...(Number(manifestVersion) === 3 ? { lifecycle: 'on-demand' } : {}),
    contributes: { commands: [{ id: 'main', title: name || slug, keywords: [slug], accepts: { textMimeTypes: ['text/plain'] } }] },
    ...(Number(manifestVersion) === 3
      ? { capabilities: [{ id: 'context.text', reason: 'Read only the text explicitly passed to this plugin command' }, { id: 'storage', reason: 'Save this plugin own editor content between activations' }] }
      : { permissions: [{ id: 'context.text', reason: 'Read only the text explicitly passed to this plugin command' }, { id: 'storage', reason: 'Save this plugin own editor content between activations' }] }),
    data: { version: 1, compatibleVersions: [] },
  };
  const source = {
    'manifest.json': JSON.stringify(manifest, null, 2) + '\n',
    'package.json': JSON.stringify({ name: slug, private: true, type: 'module', scripts: { build: `node ${JSON.stringify(cli)} build .`, validate: `node ${JSON.stringify(cli)} validate .`, dev: `node ${JSON.stringify(cli)} dev .`, test: 'node --test plugin.test.mjs', pack: `node ${JSON.stringify(cli)} pack .` } }, null, 2) + '\n',
    '.gitignore': 'dist/\n*.qplugin\n',
    'README.md': `# ${name || slug}\n\nQtools plugin v${manifestVersion}. From this directory run \`npm test\`, \`npm run validate\`, \`npm run dev\`, then \`npm run pack\`. A v3 package may include a Node backend and production npm dependencies; Qtools supplies its tested Node runtime on the end user's machine.\n\nThe dev preview uses mock storage and does not represent direct Node fs/network/process behavior. Install the generated package in Qtools for real host integration. Source lives in src/.\n`,
    'src/index.html': '<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Qtools plugin</title><link rel="stylesheet" href="./plugin.css"></head><body><main><h1 id="title">Qtools plugin</h1><p id="status" role="status">Waiting for Qtools…</p><textarea id="editor" aria-label="Text"></textarea><button id="save">Save plugin preference</button></main><script src="./qtools-sdk.js"></script><script src="./plugin.js"></script></body></html>\n',
    'src/plugin.css': ':root{color-scheme:light dark;font-family:system-ui,sans-serif}body{margin:0;padding:20px}main{max-width:800px;margin:auto}textarea{display:block;box-sizing:border-box;width:100%;height:180px;margin:16px 0;padding:12px}button{padding:8px 16px}p{min-height:1.5em}\n',
    'src/plugin.js': `const qtools = QtoolsPlugin.createQtools({ protocol: 'qtools.plugin/${manifestVersion}' });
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
test('template contributes a text command and declares the capabilities it uses', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('./manifest.json', import.meta.url)));
  assert.equal(manifest.contributes.commands[0].id, 'main');
  const declared = manifest.capabilities ?? manifest.permissions;
  assert.deepEqual(declared.map(capability => capability.id), ['context.text', 'storage']);
});\n`,
  };
  if (template !== 'ui') {
    manifest.backend = 'backend/index.mjs';
    manifest.capabilities.push({ id: 'node.runtime', reason: 'Use Node files, streams and child processes in the local plugin backend' });
    source['backend/index.mjs'] = `import { qtools } from '@qtools/plugin-sdk/node';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { once } from 'node:events';
import path from 'node:path';
import { spawn } from 'node:child_process';

qtools.backend.handle('echo', params => ({ ...params, nodeVersion: process.version }));
qtools.backend.handle('export', async ({ name = 'export.bin', mebibytes = 8 } = {}) => {
  if (!/^[a-zA-Z0-9._-]+$/.test(name) || !Number.isInteger(mebibytes) || mebibytes < 0 || mebibytes > 512) throw new Error('Invalid export options');
  await mkdir(qtools.runtime.dataPath, { recursive: true });
  const output = path.join(qtools.runtime.dataPath, name);
  const stream = createWriteStream(output);
  try {
    const chunk = Buffer.alloc(1024 * 1024, 0x51);
    for (let index = 0; index < mebibytes; index++) if (!stream.write(chunk)) await once(stream, 'drain');
    stream.end(); await once(stream, 'finish');
  } catch (error) { stream.destroy(); throw error; }
  return { path: output, bytes: mebibytes * 1024 * 1024 };
});
qtools.backend.handle('child', async () => {
  const child = spawn(process.execPath, ['-e', 'process.stdout.write("child-ready")'], { windowsHide: true });
  let stdout = ''; child.stdout.on('data', chunk => { stdout += chunk; });
  const [code] = await once(child, 'exit');
  return { code, stdout };
});
qtools.lifecycle.onStop(() => { console.log('Plugin backend stopped'); });
`;
    const projectPackage = JSON.parse(source['package.json']);
    projectPackage.dependencies = { '@qtools/plugin-sdk': '^0.4.0' };
    projectPackage.devDependencies = { 'qtools-plugin': '^0.4.0' };
    projectPackage.scripts = { build: 'qtools-plugin build .', validate: 'qtools-plugin validate .', dev: 'qtools-plugin dev .', pack: 'qtools-plugin pack .' };
    source['package.json'] = JSON.stringify(projectPackage, null, 2) + '\n';
    source['README.md'] += '\nPrepare production dependencies on the build machine with npm ci (or install local SDK/CLI tarballs), then build and pack. Qtools does not run install scripts on the user machine. Install the package in Qtools for backend lifecycle and desktop API checks.\n';
    if (template === 'node') {
      delete manifest.entry;
      manifest.contributes.commands = [];
      manifest.lifecycle = 'persistent';
      for (const filename of Object.keys(source)) if (filename.startsWith('src/')) delete source[filename];
      delete source['plugin.test.mjs'];
    } else {
      source['src/plugin.js'] = `const qtools = QtoolsPlugin.createQtools({ protocol: 'qtools.plugin/3' });
const status = document.querySelector('#status');
qtools.on('host.activate', async activation => {
  try { const result = await qtools.backend.invoke('echo', { text: activation.query }); status.textContent = JSON.stringify(result); }
  catch (error) { status.textContent = error.code + ': ' + error.message; }
});
document.querySelector('#save').addEventListener('click', async () => {
  try { status.textContent = JSON.stringify(await qtools.backend.invoke('export', { mebibytes: 8 })); }
  catch (error) { status.textContent = error.code + ': ' + error.message; }
});
`;
      delete source['plugin.test.mjs'];
    }
    source['manifest.json'] = JSON.stringify(manifest, null, 2) + '\n';
  }
  await fs.mkdir(path.join(target, 'src'), { recursive: true });
  for (const [name, content] of Object.entries(source)) { await fs.mkdir(path.dirname(path.join(target, name)), { recursive: true }); await fs.writeFile(path.join(target, name), content, { flag: 'wx' }); }
  if (template !== 'node') await fs.copyFile(sdkRuntime, path.join(target, 'src', 'qtools-sdk.js'));
  return { root: target, manifest };
}
