import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { crc32, createZip, validateArchive, validateManifest, pack, readProject, packagePath, V1_PERMISSIONS, V2_PERMISSIONS } from './lib.mjs';
import { initProject } from './templates.mjs';
import { createDevServer } from './dev.mjs';

const cli = fileURLToPath(new URL('./bin/qtools-plugin.mjs', import.meta.url));
const temporary = async testContext => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qtools-plugin-cli-'));
  testContext.after(() => fs.rm(root, { recursive: true, force: true }));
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
    assert.equal(metadata.dependencies['@qtools/plugin-sdk'], '^0.4.0');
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
