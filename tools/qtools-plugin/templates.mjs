import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// Resolve the declared package rather than a checkout-relative sibling, so
// init also works when the CLI is installed from its npm tarball.
const sdkRuntime = createRequire(import.meta.url).resolve('@qtools/plugin-sdk/runtime.js');
const sdkMetadata = JSON.parse(await fs.readFile(path.join(path.dirname(sdkRuntime), 'package.json'), 'utf8'));
const cliMetadata = JSON.parse(await fs.readFile(new URL('./package.json', import.meta.url), 'utf8'));
export async function initProject(target, { id, name, manifestVersion, template = 'ui' } = {}) {
  if (!['ui', 'react', 'vue', 'node', 'hybrid'].includes(template)) throw new Error('template must be ui, react, vue, node or hybrid.');
  const framework = ['react', 'vue'].includes(template);
  manifestVersion ??= 3;
  if (template !== 'ui' && Number(manifestVersion) !== 3) throw new Error('Framework, Node and hybrid templates require manifest v3.');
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
    development: { entry: framework ? 'http://127.0.0.1:5173/' : 'src/index.html' },
  };
  const source = {
    'manifest.json': JSON.stringify(manifest, null, 2) + '\n',
    'package.json': JSON.stringify({ name: slug, private: true, type: 'module', scripts: { build: `node ${JSON.stringify(cli)} build .`, validate: `node ${JSON.stringify(cli)} validate .`, dev: `node ${JSON.stringify(cli)} dev .`, test: 'node --test plugin.test.mjs', pack: `node ${JSON.stringify(cli)} pack .` } }, null, 2) + '\n',
    '.gitignore': 'dist/\nnode_modules/\n.qtools/\n*.qplugin\n',
    'README.md': `# ${name || slug}\n\nQtools plugin v${manifestVersion}. Import this directory in Qtools Settings → Developer Center, then click Run to open its UI in the main launcher window. The static UI reads src/ directly. Saving source reloads the session and reactivates the current command and input, so activation handlers should account for repeated side effects. Development registration is kept after Qtools restarts. No npm install is needed for the static UI template.\n\nClick the project card to expand or collapse its settings directly beneath it, including command input, development entry, logs and packaging. The plugin header offers reload, developer tools and a separate-window button at the upper right. Window moves use qtools.state.register to preserve editor state. The production entry remains dist/index.html; development.entry only selects local source or a loopback development server and is omitted from release archives.\n\nAfter running in Qtools, CLI and AI agents can attach to the same session with \`qtools-plugin session status --project . --json\`. The CLI never starts another host. Run \`npm test\`, \`npm run build\`, \`npm run validate\` and \`npm run pack\` before distributing a release. The CLI's plain \`dev\` command is a browser preview with mock APIs; use the desktop developer center for real Qtools APIs.\n`,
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
  if (framework) {
    for (const filename of Object.keys(source)) if (filename.startsWith('src/')) delete source[filename];
    const projectPackage = JSON.parse(source['package.json']);
    projectPackage.scripts = {
      ...projectPackage.scripts, dev: 'vite --host 127.0.0.1', build: 'vite build',
    };
    projectPackage.qtools = { build: 'npm run build' };
    projectPackage.dependencies = template === 'react' ? { react: '^19.0.0', 'react-dom': '^19.0.0' } : { vue: '^3.5.0' };
    projectPackage.devDependencies = { vite: '^7.0.0', [template === 'react' ? '@vitejs/plugin-react' : '@vitejs/plugin-vue']: template === 'react' ? '^5.0.0' : '^6.0.0' };
    source['package.json'] = JSON.stringify(projectPackage, null, 2) + '\n';
    const extension = template === 'react' ? 'jsx' : 'js';
    source['index.html'] = `<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Qtools plugin</title></head><body><div id="app"></div><script src="./qtools-sdk.js"></script><script type="module" src="/src/main.${extension}"></script></body></html>\n`;
    source['vite.config.js'] = `import { defineConfig } from 'vite';\nimport ${template} from '@vitejs/plugin-${template}';\n\nexport default defineConfig({\n  base: './',\n  plugins: [${template}()],\n  server: { host: '127.0.0.1', port: 5173, strictPort: true, cors: true, hmr: { host: '127.0.0.1', port: 5173, clientPort: 5173 } },\n});\n`;
    source['src/qtools.js'] = `export const qtools = QtoolsPlugin.createQtools({ protocol: 'qtools.plugin/3' });\n`;
    source['src/style.css'] = ':root{font-family:system-ui,sans-serif;color-scheme:light dark}body{margin:0;padding:24px}main{max-width:800px;margin:auto}textarea{display:block;box-sizing:border-box;width:100%;height:180px;margin:16px 0;padding:12px}button{padding:8px 16px}p{min-height:1.5em}\n';
    if (template === 'react') {
      source['src/main.jsx'] = `import React from 'react';\nimport { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\nimport './style.css';\n\ncreateRoot(document.querySelector('#app')).render(<App />);\n`;
      source['src/App.jsx'] = `import { useEffect, useRef, useState } from 'react';
import { qtools } from './qtools.js';

export default function App() {
  const [text, setText] = useState('');
  const [status, setStatus] = useState('Waiting for Qtools…');
  const currentText = useRef(text);
  const activationApplied = useRef(false);
  currentText.current = text;
  useEffect(() => {
    const activate = activation => { activationApplied.current = true; setText(activation.context?.kind === 'text' ? activation.context.text : activation.query); setStatus('Ready'); };
    const off = qtools.on('host.activate', activate);
    if (qtools.activation && !activationApplied.current) activate(qtools.activation);
    const offTheme = qtools.on('host.themeChanged', theme => { document.documentElement.style.colorScheme = theme.theme; });
    const unregister = qtools.state.register({ version: 1, snapshot: () => ({ text: currentText.current }), restore: state => { setText(state.text || ''); } });
    return () => { off(); offTheme(); unregister(); };
  }, []);
  const save = async () => {
    try { await qtools.storage.set('text', text); setStatus('Saved in this plugin namespace'); }
    catch (error) { setStatus(error.message); }
  };
  return <main><h1>Qtools React plugin</h1><p role="status">{status}</p><textarea aria-label="Text" value={text} onChange={event => setText(event.target.value)} /><button onClick={save}>Save plugin preference</button></main>;
}
`;
    } else {
      source['src/main.js'] = `import { createApp } from 'vue';\nimport App from './App.vue';\nimport './style.css';\n\ncreateApp(App).mount('#app');\n`;
      source['src/App.vue'] = `<script setup>
import { ref, onMounted, onUnmounted } from 'vue';
import { qtools } from './qtools.js';

const text = ref('');
const status = ref('Waiting for Qtools…');
let cleanup = () => {};
onMounted(() => {
  const activate = activation => { text.value = activation.context?.kind === 'text' ? activation.context.text : activation.query; status.value = 'Ready'; };
  const off = qtools.on('host.activate', activate);
  if (qtools.activation) activate(qtools.activation);
  const offTheme = qtools.on('host.themeChanged', theme => { document.documentElement.style.colorScheme = theme.theme; });
  const unregister = qtools.state.register({ version: 1, snapshot: () => ({ text: text.value }), restore: state => { text.value = state.text || ''; } });
  cleanup = () => { off(); offTheme(); unregister(); };
});
onUnmounted(() => cleanup());
const save = async () => {
  try { await qtools.storage.set('text', text.value); status.value = 'Saved in this plugin namespace'; }
  catch (error) { status.value = error.message; }
};
</script>

<template>
  <main><h1>Qtools Vue plugin</h1><p role="status">{{ status }}</p><textarea v-model="text" aria-label="Text"></textarea><button @click="save">Save plugin preference</button></main>
</template>
`;
    }
    source['README.md'] = `# ${name || slug}\n\nQtools ${template === 'react' ? 'React' : 'Vue'} plugin. Run \`npm install\`, then \`npm run dev\`. Keep this terminal running, import this directory in Qtools Settings → Developer Center, then click Run to open its UI in the main launcher window. The host connects to development.entry and Vite updates the visible plugin after source edits, normally preserving the current session and editor state.\n\nThe default server uses http://127.0.0.1:5173/ with a fixed port. If the port changes, update both development.entry in manifest.json and server.port / server.hmr in vite.config.js. Use separate ports when developing several projects simultaneously.\n\nClick the project card to expand or collapse its settings and logs directly beneath it. The plugin header offers reload, developer tools and a separate-window button at the upper right. Window moves use qtools.state.register to preserve editor state. After running in Qtools, CLI and AI agents can attach to the same session with \`qtools-plugin session status --project . --json\`; the CLI never starts another host. Manifest changes or explicit reloads can reactivate the current command and input, so activation handlers should account for repeated side effects.\n\nRun \`npm test\`, \`npm run build\`, \`npm run validate\`, then \`npm run pack\` for a release. Packaging omits development settings and uses dist/index.html. Qtools supplies the Node runtime for host tools; install Node 20.19+ or 22.12+ for this Vite 7 project on your development machine.\n`;
  }
  if (['node', 'hybrid'].includes(template)) {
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
    projectPackage.dependencies = { '@qtools/plugin-sdk': `^${sdkMetadata.version}` };
    projectPackage.devDependencies = { 'qtools-plugin': `^${cliMetadata.version}` };
    projectPackage.scripts = { build: 'qtools-plugin build .', validate: 'qtools-plugin validate .', dev: 'qtools-plugin dev .', pack: 'qtools-plugin pack .' };
    source['package.json'] = JSON.stringify(projectPackage, null, 2) + '\n';
    source['README.md'] = `# ${name || slug}\n\nQtools ${template === 'node' ? 'Node backend' : 'UI and Node backend'} plugin. Install the production SDK and development CLI dependencies on your development machine first. When these packages have not been published to a registry, install the local SDK/CLI tarballs supplied with the Qtools source repository, then run \`npm install\`.\n\nImport this directory in Qtools Settings → Developer Center, then click Run. ${template === 'node' ? 'This template has no UI; inspect its backend lifecycle and output through the project logs. The developer center supplies a development command for starting this backend.' : 'The UI opens in the main launcher window and loads src/index.html directly. Its upper-right header provides reload, developer tools and a separate-window button. Window moves use qtools.state.register to preserve editor state.'} Click the project card to expand or collapse its settings, logs and packaging directly beneath it. Development registration is kept after Qtools restarts. Source, manifest or backend edits reload the development session and reactivate the current command and input; activation handlers should account for repeated side effects.\n\nAfter running in Qtools, CLI and AI agents can attach to the same session with \`qtools-plugin session status --project . --json\`; the CLI never starts another host. Run \`npm run build\`, \`npm run validate\` and \`npm run pack\` before distributing a release. Packaging includes installed production dependencies and omits development settings. Qtools does not install dependencies or run install scripts on the user machine. The CLI's plain \`dev\` command is a browser preview with mock APIs; use the desktop developer center for real Qtools and Node APIs.\n`;
    if (template === 'node') {
      delete manifest.entry;
      delete manifest.development;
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
  source['manifest.json'] = JSON.stringify(manifest, null, 2) + '\n';
  await fs.mkdir(path.join(target, 'src'), { recursive: true });
  for (const [name, content] of Object.entries(source)) { await fs.mkdir(path.dirname(path.join(target, name)), { recursive: true }); await fs.writeFile(path.join(target, name), content, { flag: 'wx' }); }
  if (template !== 'node') {
    const sdkDirectory = path.join(target, framework ? 'public' : 'src');
    await fs.mkdir(sdkDirectory, { recursive: true });
    await fs.copyFile(sdkRuntime, path.join(sdkDirectory, 'qtools-sdk.js'));
  }
  return { root: target, manifest };
}
