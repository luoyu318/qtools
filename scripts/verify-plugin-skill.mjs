// Forward-use acceptance using only the distributed skill, in an isolated TEMP workspace.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
const isolated = await fs.mkdtemp(path.join(os.tmpdir(), 'qtools-skill-use-'));
const skill = path.join(isolated, 'qtools-plugin-dev');
await fs.cp(path.join(root, 'skills/qtools-plugin-dev'), skill, { recursive: true });
const bundle = JSON.parse(await fs.readFile(path.join(skill, 'assets/tooling/bundle.json'), 'utf8'));
const hostVersion = bundle.qtoolsVersion;
const sdk = bundle.packages.find(item => item.name === '@qtools/plugin-sdk');
const cli = bundle.packages.find(item => item.name === 'qtools-plugin');
const tarball = item => path.join(skill, 'assets/tooling', item.file);
const npmCli = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
const result = { passed: false, isolated, hostVersion, commands: [], projects: [] };
const record = () => fs.writeFile(path.join(isolated, 'result.json'), JSON.stringify(result, null, 2) + '\n');
async function run(args, cwd = isolated, npm = false) {
  const actual = npm ? [npmCli, ...args] : args;
  const log = path.join(isolated, `command-${result.commands.length}.log`);
  const output = [];
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, actual, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', data => output.push(data)); child.stderr.on('data', data => output.push(data));
    child.once('error', reject); child.once('close', resolve);
  });
  await fs.writeFile(log, Buffer.concat(output));
  result.commands.push({ program: npm ? 'npm' : 'node', args, cwd, code, log }); await record();
  assert.equal(code, 0, 'Command failed: ' + log);
}
try {
  console.log('Isolated skill acceptance: ' + isolated);
  const tool = path.join(isolated, 'qtools-dev-tools');
  await run(['install', '--prefix', tool, '--ignore-scripts', '--no-audit', '--no-fund', tarball(sdk), tarball(cli)], isolated, true);
  const executable = path.join(tool, 'node_modules/qtools-plugin/bin/qtools-plugin.mjs');
  const { validateArchive } = await import(pathToFileURL(path.join(tool, 'node_modules/qtools-plugin/lib.mjs')));
  for (const template of ['ui', 'hybrid', 'node']) {
    const project = path.join(isolated, template), id = `dev.example.skill-${template}`;
    await run([executable, 'init', project, '--template', template, '--id', id]);
    await fs.mkdir(path.join(project, 'tooling'));
    for (const item of [sdk, cli]) await fs.copyFile(tarball(item), path.join(project, 'tooling', item.file));
    const packageFile = path.join(project, 'package.json');
    const metadata = JSON.parse(await fs.readFile(packageFile, 'utf8'));
    const dependencyField = template === 'ui' ? 'devDependencies' : 'dependencies';
    metadata[dependencyField] = { ...metadata[dependencyField], [sdk.name]: 'file:tooling/' + sdk.file };
    metadata.devDependencies = { ...metadata.devDependencies, [cli.name]: 'file:tooling/' + cli.file };
    Object.assign(metadata.scripts, { build: 'qtools-plugin build .', validate: `qtools-plugin validate . --host-version ${hostVersion}`,
      dev: 'qtools-plugin dev .', pack: `qtools-plugin pack . --host-version ${hostVersion}` });
    await fs.writeFile(packageFile, JSON.stringify(metadata, null, 2) + '\n');
    await run(['install', '--ignore-scripts', '--no-audit', '--no-fund'], project, true);
    await run(['run', 'build'], project, true);
    const before = template === 'node' ? null : await fs.readFile(path.join(project, 'dist/plugin.js'));
    await run(['run', 'validate'], project, true);
    if (before) assert.deepEqual(await fs.readFile(path.join(project, 'dist/plugin.js')), before, 'validate changed dist');
    // Exercise actual package exports and SDK transport under an explicit mock, never claim this is host acceptance.
    await fs.writeFile(path.join(project, 'sdk-probe.mjs'), `import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createQtools, SDK_VERSION} from '@qtools/plugin-sdk/browser';
import {qtools} from '@qtools/plugin-sdk/node';
const require=createRequire(import.meta.url);
assert.equal(require('@qtools/plugin-sdk/node').qtools,qtools);
assert.equal(typeof createQtools,'function');
assert.equal(SDK_VERSION,${JSON.stringify(sdk.version)});
const handlers=new Map(); const requests=[];
globalThis[Symbol.for('qtools.node')]={handle:(name,handler)=>{handlers.set(name,handler);return()=>handlers.delete(name)},
  request:async(method,params)=>{requests.push({method,params});return method==='context.selectPaths'?['C:/fixture']:null},
  onStop:()=>()=>{},onActivate:()=>()=>{},ready:async()=>null,runtime:{dataPath:'fixture'}};
qtools.backend.handle('count',({text})=>({characters:[...text].length}));
assert.deepEqual(await handlers.get('count')({text:'你好😀'}),{characters:3});
assert.deepEqual(await qtools.context.selectPaths({directory:true}),['C:/fixture']);
assert.equal(requests[0].method,'context.selectPaths');
delete globalThis[Symbol.for('qtools.node')];
console.log('PASS: browser, ESM/CJS Node exports and mock transport semantics');
`);
    await run(['sdk-probe.mjs'], project);
    if (template !== 'node') await run(['run', 'dev', '--', '--once'], project, true);
    await run(['run', 'pack'], project, true);
    const archiveFile = path.join(project, `${id}-0.1.0.qplugin`);
    const first = await fs.readFile(archiveFile), archive = validateArchive(first, hostVersion);
    await run([executable, 'validate', archiveFile, '--host-version', hostVersion]);
    await run(['run', 'pack'], project, true);
    assert.deepEqual(await fs.readFile(archiveFile), first, 'Repeated packaging changed bytes');
    assert.equal(archive.manifest.manifestVersion, 3);
    assert.equal(Boolean(archive.manifest.entry), template !== 'node');
    assert.equal(Boolean(archive.manifest.backend), template !== 'ui');
    assert.equal(archive.files.some(file => file.path.startsWith('node_modules/qtools-plugin/')), false);
    if (template !== 'ui') assert.ok(archive.files.some(file => file.path === 'node_modules/@qtools/plugin-sdk/node.cjs'));
    else assert.ok(archive.files.some(file => file.path === 'dist/qtools-sdk.js'));
    result.projects.push({ template, archive: archiveFile, sha256: crypto.createHash('sha256').update(first).digest('hex'), files: archive.files.length });
    await record();
  }
  // Relocate source without installed dependencies or build outputs, like a delivered source archive.
  const relocated = path.join(isolated, 'relocated-hybrid');
  await fs.cp(path.join(isolated, 'hybrid'), relocated, { recursive: true,
    filter: source => !['node_modules', 'dist'].includes(path.basename(source)) && !source.endsWith('.qplugin') });
  await run(['ci', '--ignore-scripts', '--no-audit', '--no-fund'], relocated, true);
  await run(['run', 'pack'], relocated, true);
  assert.deepEqual(await fs.readFile(path.join(relocated, 'dev.example.skill-hybrid-0.1.0.qplugin')),
    await fs.readFile(path.join(isolated, 'hybrid/dev.example.skill-hybrid-0.1.0.qplugin')), 'Relocated source did not reproduce its archive');
  result.relocatedSourceReproduced = true;
  result.passed = true; await record();
  console.log('PASS: distributed-only UI/hybrid/node build, validate, portable dependencies, exports, preview and reproducible archives. Evidence: ' + isolated);
} catch (error) { result.error = error.stack; await record(); throw error; }
