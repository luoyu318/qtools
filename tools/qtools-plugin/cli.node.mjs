import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { crc32, createZip, validateArchive, validateManifest, splitSourceManifest, pack, readProject, packagePath, V1_PERMISSIONS, V2_PERMISSIONS } from './lib.mjs';
import { initProject } from './templates.mjs';
import { createDevServer } from './dev.mjs';
import { createHostWatcher, startHost } from './host-dev.mjs';
import { decodePngScreenshot, findSessionDescriptor, projectKey, safeDescriptor, SessionClient } from './session-client.mjs';

const cli = fileURLToPath(new URL('./bin/qtools-plugin.mjs', import.meta.url));
const cliMetadata = JSON.parse(await fs.readFile(new URL('./package.json', import.meta.url), 'utf8'));
const temporary = async (testContext, beforeRemove = async () => {}) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qtools-plugin-cli-'));
  testContext.after(async () => { await beforeRemove(); await fs.rm(root, { recursive: true, force: true }); });
  return root;
};
async function execute(args, cwd) {
  const child = spawn(process.execPath, [cli, ...args], { cwd, windowsHide: true });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => resolve(code)); });
  return { code, stdout, stderr };
}

test('fresh template supports build, test, validate and deterministic packaging', async t => {
  const root = await temporary(t);
  const initialized = await execute(['init', root, '--id', 'dev.example.fresh', '--name', 'Fresh 示例']);
  assert.equal(initialized.code, 0, initialized.stderr);
  assert.equal((await execute(['test', root])).code, 0);
  assert.equal((await execute(['validate', root])).code, 0);
  const first = await pack(root, { output: path.join(root, 'one.qplugin') });
  const second = await pack(root, { output: path.join(root, 'two.qplugin') });
  assert.equal(first.packageHash, second.packageHash);
  assert.deepEqual(await fs.readFile(first.output), await fs.readFile(second.output));
  const archive = validateArchive(await fs.readFile(first.output));
  assert.equal(archive.manifest.id, 'dev.example.fresh');
  assert.ok(archive.files.some(file => file.path === 'dist/qtools-sdk.js'));
  assert.equal((await execute(['validate', first.output])).code, 0);
  // Keep the tests independent of an already generated dist folder.
  await fs.rm(path.join(root, 'dist'), { recursive: true });
  assert.equal((await execute(['pack', root, '--out', path.join(root, 'rebuilt.qplugin')])).code, 0);
  assert.equal((await execute(['init', root])).code, 1);
});

test('desktop development requires an active ordinary host and rejects the removed executable override', async t => {
  const root = await temporary(t);
  await assert.rejects(startHost(root), /Import this directory.*Developer Center and click Run/);
  const result = await execute(['dev', root, '--host', '--once'], root);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /No active Qtools developer session/);
  assert.equal(await fs.stat(path.join(root, '.qtools')).catch(() => null), null);
  const removed = await execute(['dev', root, '--host', '--host-path', 'unused.exe'], root);
  assert.equal(removed.code, 1);
  assert.match(removed.stderr, /Unknown option --host-path/);
});

test('independent-window declarations preserve optional host/custom selection and enforce dimension contracts', () => {
  const base = { manifestVersion: 3, id: 'dev.example.window-panel', name: 'Window panel', version: '1.0.0', engines: { qtools: '>=0.4.2, <1.0.0' }, entry: 'dist/index.html', contributes: { commands: [{ id: 'main', title: 'Window', keywords: ['window'] }] } };
  const files = new Set(['dist/index.html', 'backend/index.mjs']);
  const valid = [
    {}, { frame: 'host' }, { frame: 'host', minWidth: 520, minHeight: 380, width: 520, height: 380 },
    { frame: 'custom', width: 64, height: 64, minWidth: 64, minHeight: 64, maxWidth: 8192, maxHeight: 8192 },
    { frame: 'custom', width: 720, height: 600, minWidth: 300, minHeight: 200, maxWidth: 1600, maxHeight: 1200, resizable: true, maximizable: false, transparent: true, shadow: false, position: 'remember' },
    { frame: 'custom', minWidth: 1200, minHeight: 900, position: 'center' },
  ];
  assert.equal(validateManifest(structuredClone(base), files).window, undefined);
  for (const window of valid) {
    const manifest = { ...structuredClone(base), window };
    assert.deepEqual(validateManifest(manifest, files).window, window);
    const legacy = { ...manifest, manifestVersion: 2 };
    assert.deepEqual(validateManifest(legacy, files).window, window);
  }
  for (const window of [null, [], true, { unknown: true }, { frame: null }, { frame: 'native' }, { position: 'mouse' },
    { resizable: 'true' }, { maximizable: null }, { transparent: 1 }, { shadow: 'false' },
    { width: 0 }, { width: '720' }, { height: Infinity }, { maxHeight: NaN }, { minWidth: -1 },
    { frame: 'host', minWidth: 519 }, { frame: 'host', height: 379 }, { frame: 'custom', width: 63 }, { frame: 'custom', width: 8193 },
    { frame: 'custom', minWidth: 600, maxWidth: 500 }, { frame: 'custom', width: 400, minWidth: 500 },
    { frame: 'custom', height: 601, maxHeight: 600 }]) {
    assert.throws(() => validateManifest({ ...structuredClone(base), window }, files), /window/, JSON.stringify(window));
  }
  assert.throws(() => validateManifest({ ...base, manifestVersion: 1, window: {} }, files), /v2\/v3 UI/);
  assert.throws(() => validateManifest({ ...base, entry: undefined, backend: 'backend/index.mjs', window: {} }, files), /v2\/v3 UI/);
  assert.throws(() => validateManifest({ ...base, window: {} }, files, '0.4.1'), /requires Qtools/);
});

test('window and native-drop example packs with its declared minimum host and keeps source-only settings out', async t => {
  const root = await temporary(t);
  const example = fileURLToPath(new URL('../../plugins/window-drop-panel/', import.meta.url));
  const result = await pack(example, { output: path.join(root, 'window-drop-panel.qplugin'), hostVersion: '0.4.2' });
  const bytes = await fs.readFile(result.output);
  const archive = validateArchive(bytes, '0.4.2');
  assert.equal(archive.manifest.window.frame, 'custom');
  assert.equal(archive.manifest.window.transparent, true);
  assert.equal('development' in archive.manifest, false);
  assert.ok(archive.files.some(item => item.path === 'dist/qtools-sdk.js'));
  const script = archive.files.find(item => item.path === 'dist/plugin.js').data.toString();
  assert.match(script, /onFileDragDrop/);
  assert.match(script, /getBoundingClientRect/);
  assert.throws(() => validateArchive(bytes, '0.4.1'), /requires Qtools/);
});

test('source-only development entries are checked and omitted from release archives', async t => {
  const root = await temporary(t);
  await initProject(root, { id: 'dev.example.source-entry' });
  const manifestFile = path.join(root, 'manifest.json');
  const sourceText = await fs.readFile(manifestFile, 'utf8');
  const source = JSON.parse(sourceText);
  assert.equal(source.development.entry, 'src/index.html');

  const project = await readProject(root);
  assert.deepEqual(project.development, { entry: 'src/index.html' });
  assert.equal('development' in project.manifest, false);
  const releaseManifest = JSON.parse(project.files.find(file => file.path === 'manifest.json').data);
  assert.equal('development' in releaseManifest, false);
  const packaged = await pack(root);
  assert.equal('development' in validateArchive(await fs.readFile(packaged.output)).manifest, false);
  assert.equal(await fs.readFile(manifestFile, 'utf8'), sourceText);

  for (const entry of ['http://127.0.0.1:5173/', 'http://localhost:4173/editor', 'http://[::1]:5173/']) {
    assert.deepEqual(splitSourceManifest({ ...source, development: { entry } }).development, { entry });
  }
  for (const development of [null, {}, { entry: '../outside.html' }, { entry: 'src/main.js' },
    { entry: 'http://example.com/' }, { entry: 'https://127.0.0.1/' }, { entry: 'http://user@localhost/' },
    { entry: 'http://localhost/#secret' }, { entry: 'src/index.html', command: 'arbitrary' }]) {
    await fs.writeFile(manifestFile, JSON.stringify({ ...source, development }));
    await assert.rejects(readProject(root, { buildSource: false }));
  }
  const rawArchive = createZip(project.files.map(file => file.path === 'manifest.json' ? { ...file, data: Buffer.from(sourceText) } : file));
  assert.throws(() => validateArchive(rawArchive), /unknown field development/);
});

test('React and Vue templates initialize before dependency installation and separate development from release builds', async t => {
  for (const template of ['react', 'vue']) {
    await t.test(template, async child => {
      const root = await temporary(child);
      const initialized = await execute(['init', root, '--template', template, '--id', `dev.example.${template}-starter`]);
      assert.equal(initialized.code, 0, initialized.stderr);
      const source = JSON.parse(await fs.readFile(path.join(root, 'manifest.json'), 'utf8'));
      assert.equal(source.entry, 'dist/index.html');
      assert.equal(source.development.entry, 'http://127.0.0.1:5173/');
      assert.equal(await fs.stat(path.join(root, 'dist')).then(() => true).catch(() => false), false);
      assert.ok((await fs.readFile(path.join(root, 'public/qtools-sdk.js'), 'utf8')).includes('createQtools'));
      const metadata = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
      assert.equal(metadata.qtools.build, 'npm run build');
      assert.equal(metadata.scripts.dev, 'vite --host 127.0.0.1');
      assert.equal(metadata.scripts.build, 'vite build');
      assert.ok(metadata.devDependencies[`@vitejs/plugin-${template}`]);
      assert.ok(metadata.dependencies[template]);
      const app = await fs.readFile(path.join(root, template === 'react' ? 'src/App.jsx' : 'src/App.vue'), 'utf8');
      assert.match(app, /host\.activate/);
      assert.match(app, /qtools\.storage\.set/);
      assert.match(app, /qtools\.state\.register/);
      assert.equal((await execute(['test', root])).code, 0);
      assert.equal((await execute(['init', root, '--template', template])).code, 1);
    });
  }
});

test('custom plugin icons survive source builds and archive validation in both manifest versions', async t => {
  const icon = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');
  for (const manifestVersion of [1, 2]) {
    for (const location of ['dist/assets/icon.png', 'assets/icon.png']) {
      await t.test(`v${manifestVersion} ${location}`, async child => {
        const root = await temporary(child);
        await initProject(root, { id: `dev.example.icon-v${manifestVersion}`, manifestVersion: 2 });
        const manifestPath = path.join(root, 'manifest.json');
        const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
        manifest.manifestVersion = manifestVersion;
        manifest.icon = location;
        if (manifestVersion === 1) delete manifest.data;
        await fs.writeFile(manifestPath, JSON.stringify(manifest));
        const source = path.join(root, location.startsWith('dist/') ? 'src/assets/icon.png' : location);
        await fs.mkdir(path.dirname(source), { recursive: true });
        await fs.writeFile(source, icon);

        const first = await pack(root, { output: path.join(root, 'first.qplugin') });
        const archive = validateArchive(await fs.readFile(first.output));
        assert.equal(archive.manifest.icon, location);
        assert.equal(archive.manifest.manifestVersion, manifestVersion);
        assert.deepEqual(archive.files.find(file => file.path === location)?.data, icon);
        assert.ok(archive.files.every(file => !file.path.startsWith('src/')));
        assert.equal((await execute(['validate', first.output])).code, 0);
        const second = await pack(root, { output: path.join(root, 'second.qplugin') });
        assert.equal(first.packageHash, second.packageHash);
      });
    }
  }
});

test('plugin icons must reference an existing safe package resource', async t => {
  const root = await temporary(t);
  await initProject(root, { id: 'dev.example.icon-path' });
  const project = await readProject(root);
  const files = new Set(project.files.map(file => file.path));
  assert.throws(() => validateManifest({ ...project.manifest, icon: 'dist/missing.png' }, files), /icon file is missing/);
  for (const icon of ['https://example.com/icon.png', 'data:image/png;base64,AAAA', '../outside.png', 'C:/icon.png', 'dist\\icon.png']) {
    assert.throws(() => validateManifest({ ...project.manifest, icon }, files), /Unsafe package path/);
  }
});

test('package paths, duplicate names and corrupt ZIP contents are rejected', () => {
  for (const name of ['../outside', '/absolute', 'C:/Windows', 'dist\\x.js', 'dist//x.js', 'dist/NUL.txt', 'dist/a./x']) assert.throws(() => packagePath(name));
  assert.throws(() => createZip([{ path: 'dist/a', data: Buffer.from('a') }, { path: 'DIST/A', data: Buffer.from('b') }]), /Duplicate/);
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  const bytes = createZip([{ path: 'manifest.json', data: Buffer.from('{}') }]);
  bytes[38] ^= 1;
  assert.throws(() => validateArchive(bytes));
});

test('v1 rejects v2 permission and context declarations; manifest contract rejects unknown fields', async t => {
  const root = await temporary(t); await initProject(root, { manifestVersion: 2 });
  const project = await readProject(root); const files = new Set(project.files.map(file => file.path));
  const copy = () => structuredClone(project.manifest);
  const unknown = copy(); unknown.preload = 'native.js'; assert.throws(() => validateManifest(unknown, files), /unknown field/);
  const unsupported = copy(); unsupported.manifestVersion = 7; assert.throws(() => validateManifest(unsupported, files), /manifestVersion/);
  const permission = copy(); permission.manifestVersion = 1; permission.permissions.push({ id: 'network.request', reason: 'Fetch a user approved service' }); assert.throws(() => validateManifest(permission, files), /Unsupported v1 permission/);
  const missing = copy(); delete missing.data; missing.permissions = []; validateManifest(missing, files);
  const version = copy(); version.version = '1.0.0-01'; assert.throws(() => validateManifest(version, files), /SemVer/);
  const incompatible = copy(); incompatible.engines.qtools = '>=9.0.0'; assert.throws(() => validateManifest(incompatible, files), /requires/);
});

test('path selection declarations survive v2 and v3 package validation and are rejected by v1', async t => {
  const declaration = { id: 'context.paths.selected', reason: 'Choose input files and processing directories' };
  for (const manifestVersion of [2, 3]) {
    await t.test(`v${manifestVersion}`, async child => {
      const root = await temporary(child);
      await initProject(root, { id: `dev.example.paths-v${manifestVersion}`, manifestVersion });
      const manifestPath = path.join(root, 'manifest.json');
      const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
      const declarations = manifestVersion === 2 ? 'permissions' : 'capabilities';
      manifest[declarations].push(declaration);
      await fs.writeFile(manifestPath, JSON.stringify(manifest));

      const packaged = await pack(root);
      const archive = validateArchive(await fs.readFile(packaged.output));
      assert.equal(archive.manifest.manifestVersion, manifestVersion);
      assert.deepEqual(archive.manifest[declarations].find(item => item.id === declaration.id), declaration);
      const validated = await execute(['validate', packaged.output]);
      assert.equal(validated.code, 0, validated.stderr);
    });
  }

  await t.test('v1 rejects the path selection permission', async child => {
    const root = await temporary(child);
    await initProject(root, { manifestVersion: 2 });
    const manifestPath = path.join(root, 'manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    manifest.manifestVersion = 1;
    manifest.permissions = [declaration];
    delete manifest.data;
    delete manifest.development;
    await fs.writeFile(manifestPath, JSON.stringify(manifest));

    const bytes = createZip([
      { path: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) },
      { path: 'dist/index.html', data: Buffer.from('<html></html>') },
    ]);
    assert.throws(() => validateArchive(bytes), /Unsupported v1 permission: context\.paths\.selected/);
    const archivePath = path.join(root, 'unsupported-v1.qplugin');
    await fs.writeFile(archivePath, bytes);
    const validated = await execute(['validate', archivePath]);
    assert.equal(validated.code, 1);
    assert.match(validated.stdout + validated.stderr, /Unsupported v1 permission: context\.paths\.selected/);
  });
});

test('source symlinks and missing local resources cannot enter packages', async t => {
  const root = await temporary(t); await initProject(root);
  await fs.appendFile(path.join(root, 'src/index.html'), '<script src="./missing.js"></script>');
  await assert.rejects(readProject(root), /Missing local resource/);
  await fs.writeFile(path.join(root, 'src/missing.js'), 'void 0;');
  await readProject(root);
  try {
    await fs.symlink(path.join(root, 'manifest.json'), path.join(root, 'src/linked.json'));
    await assert.rejects(readProject(root), /Symbolic links/);
  } catch (error) { if (!['EPERM', 'EACCES'].includes(error.code)) throw error; }
});

test('test command propagates actual plugin assertion failures', async t => {
  const root = await temporary(t); await initProject(root);
  await fs.writeFile(path.join(root, 'plugin.test.mjs'), 'import test from "node:test";import assert from "node:assert/strict";test("fails",()=>assert.equal(1,2));');
  const result = await execute(['test', root]);
  assert.equal(result.code, 1);
  assert.match(result.stdout + result.stderr, /fails/);
});

test('developer server binds loopback, denies arbitrary files and DNS-rebinding Host', async t => {
  const root = await temporary(t); await initProject(root);
  const server = await createDevServer(root, { watch: false }); t.after(() => server.close());
  assert.equal(server.address().address, '127.0.0.1');
  const status = await (await fetch(server.url + '/__dev/status')).json();
  assert.equal(status.protocol, 'qtools.plugin/3');
  const page = await fetch(server.url + '/plugin/dist/index.html');
  assert.equal(page.status, 200); assert.match(page.headers.get('content-security-policy'), /connect-src 'none'/);
  assert.match(await page.text(), /__dev\/state.js/);
  assert.equal((await fetch(server.url + '/plugin/manifest.json')).status, 404);
  assert.equal((await fetch(server.url + '/plugin/..%2Fmanifest.json')).status, 404);
  assert.equal((await fetch(server.url + '/__dev/state.js')).status, 200);
  assert.equal((await fetch(server.url + '/__dev/package.qplugin')).status, 200);
  const denied = await new Promise((resolve, reject) => {
    const request = http.get(server.url, { headers: { Host: 'attacker.invalid' } }, response => { response.resume(); resolve(response.statusCode); }); request.once('error', reject);
  });
  assert.equal(denied, 403);
});

test('developer server serves packaged images with browser MIME types and unchanged binary data', async t => {
  const root = await temporary(t); await initProject(root);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#526ee0"/></svg>');
  const png = await fs.readFile(new URL('../../src/assets/logo/png/32x32.png', import.meta.url));
  const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABD/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/EB//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/EB//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/EB//2Q==', 'base64');
  const resources = [
    ['icon.svg', 'image/svg+xml', svg],
    ['icon.png', 'image/png', png],
    ['photo.jpg', 'image/jpeg', jpeg],
    ['PHOTO.JPEG', 'image/jpeg', jpeg],
    ['upper.SVG', 'image/svg+xml', svg],
    ['opaque.bin', 'application/octet-stream', Buffer.from([0, 0xff, 0x80, 0x0d, 0x0a])],
  ];
  for (const [name, , bytes] of resources) await fs.writeFile(path.join(root, 'src', name), bytes);
  await fs.appendFile(path.join(root, 'src/index.html'), '<img src="./icon.svg"><img src="./icon.png"><img src="./photo.jpg">');
  const server = await createDevServer(root, { watch: false }); t.after(() => server.close());
  for (const [name, contentType, bytes] of resources) {
    const url = server.url + '/plugin/dist/' + name;
    const response = await fetch(url);
    assert.equal(response.status, 200, name);
    assert.equal(response.headers.get('content-type'), contentType, name);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff', name);
    assert.match(response.headers.get('content-security-policy'), /img-src data: http:\/\/127\.0\.0\.1:/, name);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes, name);
    const head = await fetch(url, { method: 'HEAD' });
    assert.equal(head.status, 200, name);
    assert.equal(head.headers.get('content-type'), contentType, name);
    assert.equal((await head.arrayBuffer()).byteLength, 0, name);
  }
  assert.equal((await fetch(server.url + '/plugin/dist/missing.svg')).status, 404);
  assert.equal((await fetch(server.url + '/plugin/dist/..%2F..%2Fmanifest.json')).status, 404);
});

test('developer server rebuilds edited source and serves the newly packed resources', async t => {
  const root = await temporary(t); await initProject(root);
  const server = await createDevServer(root); t.after(() => server.close());
  const before = await (await fetch(server.url + '/__dev/status')).json();
  await fs.appendFile(path.join(root, 'src/index.html'), '\n<!-- rebuilt-source-verification -->');
  const deadline = Date.now() + 5000;
  let after;
  do {
    after = await (await fetch(server.url + '/__dev/status')).json();
    if (after.version !== before.version) break;
    await new Promise(resolve => setTimeout(resolve, 30));
  } while (Date.now() < deadline);
  assert.notEqual(after.version, before.version, 'Source watcher must actually rebuild the project');
  assert.match(await (await fetch(server.url + '/plugin/dist/index.html')).text(), /rebuilt-source-verification/);
  const archive = validateArchive(Buffer.from(await (await fetch(server.url + '/__dev/package.qplugin')).arrayBuffer()));
  assert.match(archive.files.find(file => file.path === 'dist/index.html').data.toString(), /rebuilt-source-verification/);
});

test('versioned schemas expose the exact CLI permission sets', async () => {
  const v1 = JSON.parse(await fs.readFile(new URL('../../docs/schemas/qtools-plugin-v1.schema.json', import.meta.url)));
  const v2 = JSON.parse(await fs.readFile(new URL('../../docs/schemas/qtools-plugin-v2.schema.json', import.meta.url)));
  assert.deepEqual(v1.$defs.permission.properties.id.enum, V1_PERMISSIONS);
  assert.deepEqual(v2.$defs.permission.properties.id.enum, V2_PERMISSIONS);
  assert.equal(v1.$defs.acceptedContext.properties.image.const, false);
  assert.equal(v2.properties.manifestVersion.const, 2);
});

test('context matching declarations validate directory batches and bounded patterns in v2 and v3', () => {
  const base = { id: 'dev.example.context', name: 'Context', version: '1.0.0', engines: { qtools: '>=0.4.2' }, entry: 'dist/index.html', contributes: { commands: [{ id: 'main', title: 'Process', keywords: ['process'] }] } };
  const files = new Set(['dist/index.html']);
  const withAccepts = (manifestVersion, accepts) => ({ ...structuredClone(base), manifestVersion, contributes: { commands: [{ ...base.contributes.commands[0], accepts }] } });
  const valid = [
    { directory: true, multiple: true, maxItems: 64, fileExtensions: ['*'] },
    { directory: false, multiple: false, maxItems: 1, fileExtensions: ['.jpg', '.tar.gz'], image: true },
    { textMimeTypes: ['text/*'], patterns: ['^https?://', '^\\d{10,13}$'] },
    { patterns: [' ', '\\Ahello\\z', '\\x{4e2d}', 'é'.repeat(128)] },
    { patterns: ['😀', '\\u{1f600}', '\\\\cA', '\\\\uD800'] },
  ];
  const invalid = [
    { textMimeTypes: null }, { fileExtensions: null }, { directory: null }, { directory: 1 }, { multiple: null }, { multiple: 'true' },
    { maxItems: null }, { maxItems: 0 }, { maxItems: 65, multiple: true }, { maxItems: 1.5 }, { maxItems: '1' },
    { maxItems: 2 }, { maxItems: 2, multiple: false }, { maxItems: 2, multiple: null },
    { patterns: null }, { patterns: [] }, { patterns: [''] }, { patterns: ['['] }, { patterns: ['(?=a)'] },
    { patterns: ['(a)\\1'] }, { patterns: ['\\0'] }, { patterns: ['\\q'] }, { patterns: ['same', 'same'] },
    { patterns: ['\\cA'] }, { patterns: ['\\uD800'] }, { patterns: ['\\u{dfff}'] }, { patterns: ['\\x{d800}'] }, { patterns: ['\ud800'] },
    { patterns: ['é'.repeat(129)] }, { patterns: Array.from({ length: 9 }, (_, index) => String(index)) },
    { fileExtensions: ['*', '*'] }, { fileExtensions: ['.*'] }, { fileExtensions: ['txt'] }, { pattern: '^https://' },
  ];
  for (const manifestVersion of [2, 3]) {
    for (const accepts of valid) assert.deepEqual(validateManifest(withAccepts(manifestVersion, accepts), files).contributes.commands[0].accepts, accepts);
    for (const accepts of invalid) assert.throws(() => validateManifest(withAccepts(manifestVersion, accepts), files), undefined, `v${manifestVersion} ${JSON.stringify(accepts)}`);
  }
  for (const accepts of [{ directory: false }, { multiple: false }, { maxItems: 1 }, { patterns: ['text'] }, { fileExtensions: ['*'] }]) {
    assert.throws(() => validateManifest(withAccepts(1, accepts), files));
  }
});

test('action and background commands require v3 and a packaged Node backend', () => {
  const base = { manifestVersion: 3, id: 'dev.example.commands', name: 'Commands', version: '1.0.0', engines: { qtools: '>=0.4.2' }, entry: 'dist/index.html', backend: 'backend/index.cjs', contributes: { commands: [{ id: 'main', title: 'Command', keywords: ['command'] }] } };
  const files = new Set(['dist/index.html', 'backend/index.cjs']);
  for (const mode of ['view', 'action', 'background']) {
    const manifest = structuredClone(base);
    manifest.contributes.commands[0].mode = mode;
    assert.equal(validateManifest(manifest, files).contributes.commands[0].mode, mode);
    if (mode !== 'view') assert.throws(() => validateManifest({ ...manifest, backend: undefined }, files), /require a Node backend/);
  }
  for (const mode of [null, false, 'task', '']) {
    const manifest = structuredClone(base);
    manifest.contributes.commands[0].mode = mode;
    assert.throws(() => validateManifest(manifest, files), /mode/);
  }
  const legacy = structuredClone(base);
  legacy.manifestVersion = 2;
  delete legacy.backend;
  legacy.contributes.commands[0].mode = 'view';
  assert.throws(() => validateManifest(legacy, files), /unknown field mode/);
});

test('dynamic search declarations require a persistent v3 backend and validate provider boundaries', () => {
  const base = { manifestVersion: 3, id: 'dev.example.search', name: 'Search', version: '1.0.0', engines: { qtools: '>=0.4.2' }, backend: 'backend/index.cjs', lifecycle: 'persistent', contributes: { commands: [], searchProviders: [{ id: 'calculator', title: 'Calculator', keywords: ['calc'], patterns: ['^[0-9]+[+*][0-9]+$'] }] } };
  const files = new Set(['dist/index.html', 'backend/index.cjs']);
  const withProviders = searchProviders => ({ ...structuredClone(base), contributes: { commands: [], searchProviders } });
  assert.deepEqual(validateManifest(structuredClone(base), files).contributes.searchProviders, base.contributes.searchProviders);
  for (const provider of [
    { id: 'keyword', title: 'Keyword', keywords: ['fy'] },
    { id: 'pattern', title: 'Pattern', patterns: ['^https?://', ' '] },
    { id: 'maximum', title: 'a'.repeat(64), keywords: Array.from({ length: 8 }, (_, index) => `keyword${index}`), patterns: Array.from({ length: 8 }, (_, index) => `^${index}`) },
  ]) validateManifest(withProviders([provider]), files);
  validateManifest(withProviders(Array.from({ length: 8 }, (_, index) => ({ id: `provider-${index}`, title: 'Provider', keywords: ['calc'] }))), files);
  for (const searchProviders of [null, {}, Array.from({ length: 9 }, (_, index) => ({ id: `provider-${index}`, title: 'Provider', keywords: ['calc'] })),
    [base.contributes.searchProviders[0], base.contributes.searchProviders[0]],
  ]) assert.throws(() => validateManifest(withProviders(searchProviders), files));
  for (const provider of [
    null, {}, { id: 'Invalid', title: 'Search', keywords: ['calc'] }, { id: 'search', title: ' ', keywords: ['calc'] },
    { id: 'search', title: 'Search' }, { id: 'search', title: 'Search', keywords: [], patterns: [] },
    { id: 'search', title: 'Search', keywords: null, patterns: ['^calc'] }, { id: 'search', title: 'Search', keywords: ['calc'], patterns: null },
    { id: 'search', title: 'Search', keywords: ['has space'] }, { id: 'search', title: 'Search', keywords: ['duplicate', 'duplicate'] },
    { id: 'search', title: 'Search', patterns: ['(?=a)'] }, { id: 'search', title: 'Search', patterns: ['(a)\\1'] },
    { id: 'search', title: 'Search', patterns: ['\\0'] }, { id: 'search', title: 'Search', patterns: ['['] },
    { id: 'search', title: 'Search', patterns: ['\\cA'] }, { id: 'search', title: 'Search', patterns: ['\\uD800'] },
    { id: 'search', title: 'Search', patterns: ['é'.repeat(129)] }, { id: 'search', title: 'Search', keywords: ['calc'], method: 'shell.open' },
  ]) assert.throws(() => validateManifest(withProviders([provider]), files), undefined, JSON.stringify(provider));
  for (const lifecycle of [undefined, 'on-demand']) assert.throws(() => validateManifest({ ...structuredClone(base), lifecycle }, files), /persistent v3 Node backend/);
  assert.throws(() => validateManifest({ ...structuredClone(base), backend: undefined, entry: 'dist/index.html' }, files), /persistent lifecycle requires a backend/);
  const legacy = { ...structuredClone(base), manifestVersion: 2, entry: 'dist/index.html' };
  delete legacy.backend;
  delete legacy.lifecycle;
  legacy.contributes.commands = [{ id: 'main', title: 'Main', keywords: ['main'] }];
  assert.throws(() => validateManifest(legacy, files), /unknown field searchProviders/);
  const snakeCase = structuredClone(base);
  snakeCase.contributes.search_providers = snakeCase.contributes.searchProviders;
  delete snakeCase.contributes.searchProviders;
  assert.throws(() => validateManifest(snakeCase, files), /unknown field search_providers/);
});

test('command modes and dynamic search providers survive deterministic package roundtrips', async t => {
  const root = await temporary(t);
  await fs.mkdir(path.join(root, 'backend'));
  const manifest = { manifestVersion: 3, id: 'dev.example.search-package', name: 'Search package', version: '1.0.0', engines: { qtools: '>=0.4.2' }, backend: 'backend/index.cjs', lifecycle: 'persistent', contributes: {
    commands: [{ id: 'clean', title: 'Clean text', keywords: ['clean'], mode: 'action', accepts: { patterns: ['^.+$'], multiple: false, maxItems: 1 } }, { id: 'sync', title: 'Synchronize', keywords: ['sync'], mode: 'background' }],
    searchProviders: [{ id: 'calculator', title: 'Calculator', patterns: ['^[0-9]+[+*][0-9]+$'] }],
  } };
  await fs.writeFile(path.join(root, 'manifest.json'), JSON.stringify(manifest));
  await fs.writeFile(path.join(root, 'backend/index.cjs'), 'module.exports = {};');
  const first = await pack(root, { output: path.join(root, 'first.qplugin') });
  const second = await pack(root, { output: path.join(root, 'second.qplugin') });
  assert.equal(first.packageHash, second.packageHash);
  const archive = validateArchive(await fs.readFile(first.output));
  assert.deepEqual(archive.manifest, manifest);
  const checked = await execute(['validate', first.output]);
  assert.equal(checked.code, 0, checked.stderr);
});

test('generated schemas expose expanded context, command modes and persistent search requirements', async () => {
  const schemas = await Promise.all([1, 2, 3].map(async version => JSON.parse(await fs.readFile(new URL(`../../docs/schemas/qtools-plugin-v${version}.schema.json`, import.meta.url)))));
  const [v1, v2, v3] = schemas;
  for (const property of ['directory', 'multiple', 'maxItems', 'patterns']) {
    assert.equal(Object.hasOwn(v1.$defs.acceptedContext.properties, property), false);
    assert.ok(Object.hasOwn(v2.$defs.acceptedContext.properties, property));
    assert.deepEqual(v2.$defs.acceptedContext.properties[property], v3.$defs.acceptedContext.properties[property]);
  }
  assert.equal(v2.$defs.acceptedContext.properties.maxItems.maximum, 64);
  assert.deepEqual(v2.$defs.acceptedContext.allOf[0].then, { required: ['multiple'], properties: { multiple: { const: true } } });
  assert.ok(new RegExp(v2.$defs.acceptedContext.properties.fileExtensions.items.pattern).test('*'));
  assert.equal(Object.hasOwn(v2.$defs.command.properties, 'mode'), false);
  assert.deepEqual(v3.$defs.command.properties.mode.enum, ['view', 'action', 'background']);
  assert.equal(Object.hasOwn(v2.properties.contributes.properties, 'searchProviders'), false);
  assert.equal(v3.properties.contributes.properties.searchProviders.maxItems, 8);
  assert.equal(v3.$defs.searchProvider.additionalProperties, false);
  const contextPattern = v2.$defs.acceptedContext.properties.patterns.items;
  assert.deepEqual(v3.$defs.searchProvider.properties.patterns.items, contextPattern);
  assert.match(contextPattern.description, /256 UTF-8 bytes/);
  assert.match(contextPattern.description, /Rust host remains authoritative/);
  const patternPreflight = new RegExp(contextPattern.pattern, 'u');
  for (const pattern of [' ', '^https?://', '\\Ahello\\z', '\\x{4e2d}', '😀']) assert.ok(patternPreflight.test(pattern));
  for (const pattern of ['', '(?=a)', '(a)\\1', '\\0', '\\k<name>']) assert.equal(patternPreflight.test(pattern), false);
  assert.deepEqual(v3.$defs.searchProvider.required, ['id', 'title']);
  assert.deepEqual(v3.$defs.searchProvider.anyOf.map(rule => rule.required[0]), ['keywords', 'patterns']);
  const searchRequirement = v3.allOf.find(rule => rule.if?.properties?.contributes?.required?.includes('searchProviders'));
  assert.deepEqual(searchRequirement.then.required, ['backend', 'lifecycle']);
  assert.equal(searchRequirement.then.properties.lifecycle.const, 'persistent');
});

test('storage data versions are explicit v2 contracts and reject invalid compatibility lists', async t => {
  const root = await temporary(t); await initProject(root, { id: 'dev.example.data', manifestVersion: 2 });
  const { manifest, files } = await readProject(root);
  const names = new Set(files.map(file => file.path));
  const validate = data => validateManifest({ ...manifest, data }, names);
  validate({ version: 2, compatibleVersions: [1] });
  for (const data of [null, {}, { version: 0 }, { version: 2147483648 }, { version: 2, compatibleVersions: [1, 1] }, { version: 2, compatibleVersions: [0] }]) assert.throws(() => validate(data));
  assert.throws(() => validateManifest({ ...manifest, manifestVersion: 1 }, names), /data requires/);
  validateManifest({ ...manifest, permissions: [] }, names);
});

test('all examples package from tracked source without a preexisting dist', async t => {
  const root = await temporary(t);
  for (const name of ['base64', 'preferences', 'network', 'file-batch', 'sync', 'native-tool']) {
    const target = path.join(root, name); await fs.mkdir(target);
    const original = new URL(`../../plugins/${name}/`, import.meta.url);
    await fs.copyFile(new URL('manifest.json', original), path.join(target, 'manifest.json'));
    await fs.cp(new URL('src/', original), path.join(target, 'src'), { recursive: true });
    const packaged = await pack(target);
    const archive = validateArchive(await fs.readFile(packaged.output));
    assert.ok(archive.files.some(file => file.path === 'dist/plugin.js'));
    assert.equal(archive.manifest.manifestVersion, name === 'base64' ? 1 : 3);
  }
});

test('validate is read-only and custom builds run exactly once for pack', async t => {
  const root = await temporary(t); await initProject(root);
  await fs.writeFile(path.join(root, 'src/plugin.js'), 'source-version');
  await readProject(root);
  await fs.writeFile(path.join(root, 'dist/plugin.js'), 'custom-output');
  const checked = await execute(['validate', root]);
  assert.equal(checked.code, 0, checked.stderr);
  assert.equal(await fs.readFile(path.join(root, 'dist/plugin.js'), 'utf8'), 'custom-output');
  const metadata = JSON.parse(await fs.readFile(path.join(root, 'package.json')));
  metadata.qtools = { build: 'node build.cjs' };
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify(metadata));
  await fs.writeFile(path.join(root, 'build.cjs'), 'const fs=require("node:fs");fs.appendFileSync("build-count.txt","x");fs.writeFileSync("dist/plugin.js","compiled");');
  await pack(root);
  assert.equal(await fs.readFile(path.join(root, 'build-count.txt'), 'utf8'), 'x');
  assert.equal(await fs.readFile(path.join(root, 'dist/plugin.js'), 'utf8'), 'compiled');
});

test('v3 backend packages include scoped production dependencies and resources without dev dependencies', async t => {
  const root = await temporary(t);
  await fs.mkdir(path.join(root, 'backend'), { recursive: true });
  await fs.mkdir(path.join(root, 'bin'), { recursive: true });
  await fs.mkdir(path.join(root, 'node_modules/@example/production'), { recursive: true });
  await fs.mkdir(path.join(root, 'node_modules/dev-only'), { recursive: true });
  const manifest = { manifestVersion: 3, id: 'dev.example.backend', name: 'Backend', version: '1.0.0', engines: { qtools: '>=0.4.0', node: '>=24.0.0, <25.0.0' }, backend: 'backend/index.cjs', lifecycle: 'persistent', resources: ['bin'], contributes: { commands: [] }, capabilities: [] };
  await fs.writeFile(path.join(root, 'manifest.json'), JSON.stringify(manifest));
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ private: true, dependencies: { '@example/production': '1.0.0' }, devDependencies: { 'dev-only': '1.0.0' } }));
  await fs.writeFile(path.join(root, 'backend/index.cjs'), 'module.exports = require("@example/production");');
  await fs.writeFile(path.join(root, 'bin/helper.exe'), Buffer.from([1, 2, 3]));
  await fs.writeFile(path.join(root, 'node_modules/@example/production/package.json'), JSON.stringify({ name: '@example/production', version: '1.0.0', main: 'index.cjs' }));
  await fs.writeFile(path.join(root, 'node_modules/@example/production/index.cjs'), 'module.exports = 42;');
  await fs.writeFile(path.join(root, 'node_modules/dev-only/package.json'), JSON.stringify({ name: 'dev-only', version: '1.0.0' }));
  const result = await pack(root);
  const archive = validateArchive(await fs.readFile(result.output));
  assert.ok(archive.files.some(file => file.path === 'backend/index.cjs'));
  assert.ok(archive.files.some(file => file.path === 'node_modules/@example/production/index.cjs'));
  assert.ok(archive.files.some(file => file.path === 'bin/helper.exe'));
  assert.equal(archive.files.some(file => file.path.includes('dev-only')), false);
  assert.equal(archive.manifest.capabilities.length, 0);
  assert.equal((await execute(['validate', result.output])).code, 0);
});

test('Node and hybrid templates select v3 and production SDK dependency', async t => {
  for (const template of ['node', 'hybrid']) {
    const root = await temporary(t);
    const initialized = await execute(['init', root, '--template', template]);
    assert.equal(initialized.code, 0, initialized.stderr);
    const manifest = JSON.parse(await fs.readFile(path.join(root, 'manifest.json')));
    assert.equal(manifest.manifestVersion, 3);
    assert.equal(manifest.backend, 'backend/index.mjs');
    assert.equal(Boolean(manifest.entry), template === 'hybrid');
    const metadata = JSON.parse(await fs.readFile(path.join(root, 'package.json')));
    assert.equal(metadata.dependencies['@qtools/plugin-sdk'], `^${cliMetadata.dependencies['@qtools/plugin-sdk']}`);
    const backend = await fs.readFile(path.join(root, 'backend/index.mjs'), 'utf8');
    assert.match(backend, /createWriteStream/);
    assert.match(backend, /spawn\(process.execPath/);
  }
});

test('UI templates negotiate the protocol for their selected manifest version', async t => {
  for (const manifestVersion of [2, 3]) {
    const root = await temporary(t);
    await initProject(root, { manifestVersion });
    const script = await fs.readFile(path.join(root, 'src/plugin.js'), 'utf8');
    assert.match(script, new RegExp(`protocol: 'qtools\\.plugin/${manifestVersion}'`));
  }
});

test('session client reads only its protected Qtools profile token and authenticates each request', async t => {
  const root = await temporary(t);
  const previousLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = path.join(root, 'local');
  t.after(() => { if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = previousLocalAppData; });
  const projectRoot = path.join(root, 'project');
  await fs.mkdir(projectRoot, { recursive: true });
  const profileRoot = path.join(process.env.LOCALAPPDATA, 'Qtools', 'developer', 'projects', projectKey(projectRoot));
  await fs.mkdir(profileRoot, { recursive: true });
  const token = 'test-session-secret';
  const tokenPath = path.join(profileRoot, 'token.txt');
  await fs.writeFile(tokenPath, token);
  const sessionId = 'dev-0123456789abcdef01234567';
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\qtools-dev-${sessionId}` : path.join(profileRoot, 'session.sock');
  const received = [];
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket); socket.once('close', () => sockets.delete(socket));
    socket.setEncoding('utf8'); let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk;
      for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
        const request = JSON.parse(buffer.slice(0, index)); buffer = buffer.slice(index + 1); received.push(request);
        const response = JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { state: 'project.loaded', generation: 7 } }) + '\n';
        socket.write(response.slice(0, 12)); setTimeout(() => { socket.end(response.slice(12)); }, 2);
      }
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(pipe, resolve); });
  t.after(() => { for (const socket of sockets) socket.destroy(); return new Promise(resolve => server.close(resolve)); });
  const descriptor = { protocolVersion: 1, sessionId, pid: process.pid, processStartTime: Date.now(), projectRoot, profileRoot, tokenPath, pipe };
  const descriptorFile = path.join(descriptor.projectRoot, '.qtools', 'dev', 'session.json');
  await fs.mkdir(path.dirname(descriptorFile), { recursive: true });
  await fs.writeFile(descriptorFile, JSON.stringify(descriptor));
  assert.equal((await findSessionDescriptor({ projectRoot: descriptor.projectRoot })).sessionId, descriptor.sessionId);
  const client = await SessionClient.fromDescriptor(descriptor);
  await client.connect();
  assert.deepEqual(await client.request('status'), { state: 'project.loaded', generation: 7 });
  assert.equal(received[0].auth, token);
  assert.equal(received[0].method, 'status');
  assert.equal(JSON.stringify(safeDescriptor(descriptor)).includes(token), false);
  assert.equal(JSON.stringify(safeDescriptor(descriptor)).includes('tokenPath'), false);
  await client.close();
});

test('session descriptor cannot direct token reads outside the current user Qtools profile', async t => {
  const root = await temporary(t);
  const previousLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = path.join(root, 'local');
  t.after(() => { if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = previousLocalAppData; });
  await fs.mkdir(path.join(process.env.LOCALAPPDATA, 'Qtools', 'developer', 'projects'), { recursive: true });
  const profileRoot = path.join(root, 'untrusted', 'profile');
  await fs.mkdir(profileRoot, { recursive: true });
  await fs.writeFile(path.join(profileRoot, 'token.txt'), 'secret');
  const descriptor = { sessionId: 'dev-0123456789abcdef01234567', projectRoot: path.join(root, 'project'), profileRoot, tokenPath: path.join(profileRoot, 'token.txt'), pipe: process.platform === 'win32' ? '\\\\.\\pipe\\qtools-dev-dev-0123456789abcdef01234567' : path.join(root, 'pipe') };
  await assert.rejects(SessionClient.fromDescriptor(descriptor), /outside the Qtools developer/);
});

test('same-ID source projects discover only their own runtime session and preserve both identities', async t => {
  const root = await temporary(t);
  const sourcePluginId = 'dev.example.same-source';
  const descriptors = await Promise.all(['first', 'second'].map(async (directory, index) => {
    const projectRoot = path.join(root, directory);
    await fs.mkdir(projectRoot, { recursive: true });
    const sessionId = `dev-${String(index + 1).repeat(24)}`;
    const profileRoot = path.join(root, 'profiles', projectKey(projectRoot));
    const descriptor = {
      protocolVersion: 1, sessionId, pid: process.pid, processStartTime: Date.now(),
      projectRoot, profileRoot, tokenPath: path.join(profileRoot, 'token.txt'),
      pipe: process.platform === 'win32' ? `\\\\.\\pipe\\qtools-dev-${sessionId}` : path.join(profileRoot, 'session.sock'),
      pluginId: `dev.qtools.local.${projectKey(projectRoot)}`, sourcePluginId,
    };
    const descriptorFile = path.join(projectRoot, '.qtools', 'dev', 'session.json');
    await fs.mkdir(path.dirname(descriptorFile), { recursive: true });
    await fs.writeFile(descriptorFile, JSON.stringify(descriptor));
    return { descriptor, descriptorFile };
  }));
  for (const { descriptor } of descriptors) {
    const discovered = await findSessionDescriptor({ projectRoot: descriptor.projectRoot });
    assert.equal(discovered.sessionId, descriptor.sessionId);
    assert.equal(discovered.pluginId, descriptor.pluginId);
    assert.equal(discovered.sourcePluginId, sourcePluginId);
    assert.equal(safeDescriptor(discovered).pluginId, descriptor.pluginId);
    assert.equal(safeDescriptor(discovered).sourcePluginId, sourcePluginId);
  }
  await fs.writeFile(descriptors[1].descriptorFile, JSON.stringify(descriptors[0].descriptor));
  assert.equal(await findSessionDescriptor({ projectRoot: descriptors[1].descriptor.projectRoot }), null);
  assert.equal((await findSessionDescriptor({ projectRoot: descriptors[0].descriptor.projectRoot })).sessionId, descriptors[0].descriptor.sessionId);
});

test('PNG screenshot payloads are validated before writing and preserve their bytes', async () => {
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3]);
  assert.deepEqual(decodePngScreenshot({ mimeType: 'image/png', data: png.toString('base64') }), png);
  assert.throws(() => decodePngScreenshot({ mimeType: 'image/jpeg', data: png.toString('base64') }), /invalid or oversized PNG/);
  assert.throws(() => decodePngScreenshot({ mimeType: 'image/png', data: Buffer.from('not png').toString('base64') }), /invalid or oversized PNG/);
});

test('session screenshot writes the host PNG to --out and reports only the saved path', async t => {
  const root = await temporary(t);
  const previousLocalAppData = process.env.LOCALAPPDATA;
  const localAppData = path.join(root, 'local');
  const projectRoot = path.join(root, 'project');
  const sessionId = 'dev-0123456789abcdef01234567';
  const profileRoot = path.join(localAppData, 'Qtools', 'developer', 'projects', projectKey(projectRoot));
  const tokenPath = path.join(profileRoot, 'token.txt');
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\qtools-dev-${sessionId}` : path.join(profileRoot, 'session.sock');
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7]);
  process.env.LOCALAPPDATA = localAppData;
  t.after(() => { if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = previousLocalAppData; });
  await fs.mkdir(profileRoot, { recursive: true });
  await fs.mkdir(projectRoot, { recursive: true });
  await fs.writeFile(tokenPath, 'screenshot-test-token');
  const server = net.createServer(socket => {
    socket.setEncoding('utf8'); let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk;
      for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
        const request = JSON.parse(buffer.slice(0, index)); buffer = buffer.slice(index + 1);
        const result = request.method === 'status'
          ? { generation: 4, activeView: { viewId: 'view-4' }, state: 'ready', viewReady: true, runtimeReady: true, manifest: { entry: 'dist/index.html' } }
          : { mimeType: 'image/png', data: png.toString('base64') };
        socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`);
      }
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(pipe, resolve); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const descriptor = { protocolVersion: 1, sessionId, pid: process.pid, processStartTime: Date.now(), projectRoot, profileRoot, tokenPath, pipe };
  const descriptorFile = path.join(projectRoot, '.qtools', 'dev', 'session.json');
  await fs.mkdir(path.dirname(descriptorFile), { recursive: true });
  await fs.writeFile(descriptorFile, JSON.stringify(descriptor));
  const output = path.join(root, 'artifacts', 'view.png');
  const child = spawn(process.execPath, [cli, 'session', 'screenshot', '--project', projectRoot, '--out', output, '--json'], { cwd: root, windowsHide: true, env: { ...process.env, LOCALAPPDATA: localAppData } });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  assert.equal(code, 0, stderr);
  assert.deepEqual(await fs.readFile(output), png);
  const result = JSON.parse(stdout);
  assert.equal(result.path, output);
  assert.equal(result.bytes, png.length);
  assert.equal('data' in result, false);
});

test('real-host watcher commits immutable generations, preserves last success on build error and never replays commands', async t => {
  let watcher;
  const root = await temporary(t, () => watcher?.close()); await initProject(root);
  const events = []; const calls = [];
  let generation = 0;
  const connection = {
    descriptor: { protocolVersion: 1, sessionId: 'watcher-test', projectRoot: root, profileRoot: path.join(root, '.profile'), pipe: 'pipe' },
    client: { async request(method, params) { calls.push({ method, params }); if (method === 'load') return { generation: ++generation, manifest: { id: 'dev.example.test' } }; if (method === 'stop') return { stopped: true }; return { generation }; }, async close() {} },
  };
  watcher = await createHostWatcher(root, { connection, watchIntervalMs: 35, onResult: event => events.push(event), log() {} });
  const waitFor = async predicate => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) { const found = events.find(predicate); if (found) return found; await new Promise(resolve => setTimeout(resolve, 20)); }
    assert.fail(`Timed out waiting for host watcher event: ${JSON.stringify(events)}`);
  };
  assert.equal(watcher.generation(), 1);
  assert.equal(events[0].state, 'project.loaded');
  assert.equal('pluginId' in events[0], false);
  assert.equal('sourcePluginId' in events[0], false);
  const validManifest = await fs.readFile(path.join(root, 'manifest.json'), 'utf8');
  await fs.writeFile(path.join(root, 'manifest.json'), '{broken');
  const failed = await waitFor(event => event.event === 'build.failed');
  assert.equal(failed.generation, 1);
  assert.equal(watcher.generation(), 1);
  assert.equal(calls.filter(call => call.method === 'load').length, 1);
  const diagnostic = calls.find(call => call.method === 'log');
  assert.equal(diagnostic?.params.source, 'build');
  assert.equal(diagnostic?.params.level, 'error');
  assert.equal(diagnostic?.params.message, failed.message);
  await fs.writeFile(path.join(root, 'manifest.json'), validManifest);
  await waitFor(event => event.event === 'project.loaded' && event.generation === 2);
  assert.deepEqual(calls.map(call => call.method), ['load', 'log', 'load']);
  assert.ok(calls.every(call => call.method !== 'run'));
  const firstPackage = calls[0].params.packagePath; const secondPackage = calls[2].params.packagePath;
  assert.notEqual(firstPackage, secondPackage);
  assert.ok((await fs.stat(firstPackage)).size > 0);
  assert.ok((await fs.stat(secondPackage)).size > 0);
});

test('source-capable desktop sessions mount once and observe host reloads without packaging or duplicating the watcher', async t => {
  let watcher;
  const root = await temporary(t, () => watcher?.close());
  await initProject(root, { id: 'dev.example.source' });
  const sourceManifest = await fs.readFile(path.join(root, 'manifest.json'), 'utf8');
  const identity = { pluginId: `dev.qtools.local.${projectKey(root)}`, sourcePluginId: 'dev.example.source' };
  const calls = []; const events = [];
  let generation = 3;
  const connection = {
    descriptor: { projectRoot: root, capabilities: ['load-source', 'status'], sessionId: 'source-session', ...identity },
    client: {
      async request(method, params) { calls.push({ method, params }); return { generation, state: 'ready', ...identity, manifest: { id: identity.pluginId } }; },
      async close() {},
    },
  };
  watcher = await createHostWatcher(root, {
    connection, watchIntervalMs: 25, onResult: event => events.push(event), log() {},
    async packProject() { assert.fail('Source sessions must not package a release.'); },
  });
  assert.deepEqual(calls[0], { method: 'load-source', params: { projectRoot: root } });
  assert.equal(watcher.generation(), 3);
  await fs.appendFile(path.join(root, 'src/plugin.js'), '\n// Source refresh is owned by the desktop host.\n');
  generation = 4;
  const deadline = Date.now() + 2_000;
  while (watcher.generation() < generation && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(watcher.generation(), 4);
  assert.equal(calls.filter(call => call.method === 'load-source').length, 1);
  assert.ok(calls.every(call => ['load-source', 'status'].includes(call.method)));
  assert.equal(await fs.stat(path.join(root, '.qtools/dev/artifacts')).then(() => true).catch(() => false), false);
  assert.deepEqual(events.map(event => event.generation), [3, 4]);
  assert.ok(events.every(event => event.pluginId === identity.pluginId && event.sourcePluginId === identity.sourcePluginId));
  assert.ok(events.every(event => event.manifest.id === identity.pluginId));
  assert.equal(await fs.readFile(path.join(root, 'manifest.json'), 'utf8'), sourceManifest);
});

test('host watcher retries source fixed while the first failed build is still running', async t => {
  let watcher;
  const root = await temporary(t, () => watcher?.close()); await initProject(root);
  const manifestPath = path.join(root, 'manifest.json');
  const validManifest = await fs.readFile(manifestPath, 'utf8');
  await fs.writeFile(manifestPath, '{broken');
  const events = []; const calls = [];
  let attempts = 0; let generation = 0;
  let markFirstBuildStarted; let releaseFirstBuild;
  const firstBuildStarted = new Promise(resolve => { markFirstBuildStarted = resolve; });
  const firstBuildReleased = new Promise(resolve => { releaseFirstBuild = resolve; });
  const connection = {
    descriptor: { protocolVersion: 1, sessionId: 'watcher-build-race', projectRoot: root, pipe: 'pipe' },
    client: {
      async request(method, params) {
        calls.push({ method, params });
        return method === 'load' ? { generation: ++generation, manifest: { id: 'dev.example.test' } } : {};
      },
      async close() {},
    },
  };
  const startingWatcher = createHostWatcher(root, {
    connection, watchIntervalMs: 20, onResult: event => events.push(event), log() {},
    async packProject(projectRoot, options) {
      if (++attempts === 1) {
        assert.equal(await fs.readFile(manifestPath, 'utf8'), '{broken');
        markFirstBuildStarted();
        await firstBuildReleased;
        throw new Error('The first build failed for the broken source it had already read.');
      }
      return pack(projectRoot, options);
    },
  });
  // The source watcher interval starts only after this initial build returns,
  // so it cannot have queued a rebuild before the corrected source is saved.
  await firstBuildStarted;
  await fs.writeFile(manifestPath, validManifest);
  releaseFirstBuild();
  watcher = await startingWatcher;
  assert.equal(events[0].event, 'build.failed');
  assert.equal(events[0].generation, 0);
  const deadline = Date.now() + 2_000;
  while (watcher.generation() < 1 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(watcher.generation(), 1, 'The corrected source must retry without another file edit.');
  assert.equal(attempts, 2);
  assert.deepEqual(events.map(event => event.event), ['build.failed', 'project.loaded']);
  assert.deepEqual(calls.map(call => call.method), ['log', 'load']);
});

test('host watcher stops rebuilding when its real session connection closes', async t => {
  let watcher;
  const root = await temporary(t, () => watcher?.close()); await initProject(root);
  const calls = []; const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket); socket.once('close', () => sockets.delete(socket));
    socket.setEncoding('utf8'); let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk;
      for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
        const request = JSON.parse(buffer.slice(0, index)); buffer = buffer.slice(index + 1);
        calls.push(request);
        socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { generation: 1, manifest: { id: 'dev.example.test' } } })}\n`);
      }
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { for (const socket of sockets) socket.destroy(); return new Promise(resolve => server.close(resolve)); });
  const descriptor = { projectRoot: root, pipe: `tcp://127.0.0.1:${server.address().port}` };
  const client = new SessionClient(descriptor, 'watcher-disconnect-test');
  await client.connect();
  let closedEvents = 0; let removedEvents = 0;
  client.onClose(() => { closedEvents++; });
  const unsubscribe = client.onClose(() => { removedEvents++; });
  unsubscribe();
  watcher = await createHostWatcher(root, { connection: { descriptor, client }, watchIntervalMs: 20, log() {} });
  assert.equal(watcher.generation(), 1);
  assert.equal(calls.length, 1);

  for (const socket of sockets) socket.end();
  let timeout;
  try {
    await Promise.race([
      watcher.closed,
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Watcher did not close with its host connection.')), 2_000); }),
    ]);
  } finally { clearTimeout(timeout); }
  assert.equal(closedEvents, 1);
  assert.equal(removedEvents, 0);

  await fs.appendFile(path.join(root, 'src/plugin.js'), '\n// Changed after the host was closed.');
  await watcher.build();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(watcher.generation(), 1);
  assert.deepEqual(calls.map(request => request.method), ['load']);
});

test('v3 desktop declarations validate launch, tray references and shapes', () => {
  const base = { manifestVersion:3, id:'dev.example.desktop', name:'Desktop', version:'1.0.0', engines:{qtools:'>=0.8.3'}, entry:'dist/index.html',
    contributes:{ commands:[{id:'main',title:'Open',keywords:['open'],openMode:'detached'}] },
    window:{frame:'custom',openMode:'embedded',shape:{type:'ellipse'},opacity:0.75,closeBehavior:'hideToTray',backdrop:'blur'},
    tray:{icon:'logo.png',click:{type:'show',commandId:'main'},menu:[{type:'event',id:'pause',label:'Pause'}]} };
  const files = new Set(['dist/index.html','logo.png']);
  assert.equal(validateManifest(structuredClone(base),files,'0.8.3').window.opacity,0.75);
  for (const patch of [{opacity:1.1},{opacity:-1},{opacity:null},{frame:'host'},{openMode:'other'},{backdrop:'glass'},{shape:{type:'polygon',points:[]}}]) {
    assert.throws(() => validateManifest({...base,window:{...base.window,...patch}},files,'0.8.3'),/window/);
  }
  for (const tray of [undefined,{icon:'../x.png'},{click:{type:'show',commandId:'missing'}},{menu:[...base.tray.menu,...base.tray.menu]}]) {
    assert.throws(() => validateManifest({...base,tray},files,'0.8.3'));
  }
});

 test('internal child view declarations roundtrip and reject invalid modes', async t => {
   const root = await temporary(t);
   assert.equal((await execute(['init', root, '--id', 'dev.example.internal', '--name', 'Internal'])).code, 0);
   const file = path.join(root, 'manifest.json');
   const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
   manifest.contributes.commands.push({id:'compact',title:'Compact',keywords:['compact'],openMode:'detached',internal:true});
   await fs.writeFile(file, JSON.stringify(manifest));
   assert.equal((await execute(['validate',root,'--host-version','0.9.2'])).code, 0);
   manifest.contributes.commands[1].openMode = 'embedded';
   await fs.writeFile(file, JSON.stringify(manifest));
   assert.notEqual((await execute(['validate',root,'--host-version','0.9.2'])).code, 0);
 });
