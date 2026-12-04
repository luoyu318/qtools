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

test('package paths, duplicate names and corrupt ZIP contents are rejected', () => {
  for (const name of ['../outside', '/absolute', 'C:/Windows', 'dist\\x.js', 'dist//x.js', 'dist/NUL.txt', 'dist/a./x']) assert.throws(() => packagePath(name));
  assert.throws(() => createZip([{ path: 'dist/a', data: Buffer.from('a') }, { path: 'DIST/A', data: Buffer.from('b') }]), /Duplicate/);
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  const bytes = createZip([{ path: 'manifest.json', data: Buffer.from('{}') }]);
  bytes[38] ^= 1;
  assert.throws(() => validateArchive(bytes));
});

test('v1 rejects v2 permission and context declarations; manifest contract rejects unknown fields', async t => {
  const root = await temporary(t); await initProject(root);
  const project = await readProject(root); const files = new Set(project.files.map(file => file.path));
  const copy = () => structuredClone(project.manifest);
  const unknown = copy(); unknown.preload = 'native.js'; assert.throws(() => validateManifest(unknown, files), /unknown field/);
  const unsupported = copy(); unsupported.manifestVersion = 7; assert.throws(() => validateManifest(unsupported, files), /manifestVersion/);
  const permission = copy(); permission.manifestVersion = 1; permission.permissions.push({ id: 'network.request', reason: 'Fetch a user approved service' }); assert.throws(() => validateManifest(permission, files), /Unsupported v1 permission/);
  const missing = copy(); delete missing.data; missing.permissions = []; assert.throws(() => validateManifest(missing, files), /context.text/);
  const version = copy(); version.version = '1.0.0-01'; assert.throws(() => validateManifest(version, files), /SemVer/);
  const incompatible = copy(); incompatible.engines.qtools = '>=9.0.0'; assert.throws(() => validateManifest(incompatible, files), /requires/);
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
  assert.equal(status.protocol, 'qtools.plugin/2');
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
  const root = await temporary(t); await initProject(root, { id: 'dev.example.data' });
  const { manifest, files } = await readProject(root);
  const names = new Set(files.map(file => file.path));
  const validate = data => validateManifest({ ...manifest, data }, names);
  validate({ version: 2, compatibleVersions: [1] });
  for (const data of [null, {}, { version: 0 }, { version: 2147483648 }, { version: 2, compatibleVersions: [1, 1] }, { version: 2, compatibleVersions: [0] }]) assert.throws(() => validate(data));
  assert.throws(() => validateManifest({ ...manifest, manifestVersion: 1 }, names), /data requires/);
  assert.throws(() => validateManifest({ ...manifest, permissions: [] }, names), /data requires/);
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
    assert.equal(archive.manifest.manifestVersion, name === 'base64' ? 1 : 2);
  }
});
