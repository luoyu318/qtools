// Install the actual SDK/CLI tarballs outside the monorepo, then use the
// installed CLI and generated npm scripts. Checkout-relative imports cannot
// accidentally satisfy this acceptance.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { spawn, execFileSync } = require('node:child_process');
const workspace = path.resolve(__dirname, '..');
const readPackage = relative => JSON.parse(fs.readFileSync(path.join(workspace, relative), 'utf8'));
const sdkPackage = readPackage('packages/plugin-sdk/package.json');
const cliPackage = readPackage('tools/qtools-plugin/package.json');
const hostPackage = readPackage('package.json');
const evidence = path.join(workspace, 'test-artifacts', 'tooling-package-' + Date.now());
const delivery = path.join(workspace, 'releases', hostPackage.version, 'developer-tools');
const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'qtools-tooling-package-'));
fs.mkdirSync(evidence, { recursive: true }); fs.mkdirSync(delivery, { recursive: true });
const commands = [];
const projects = [];
const npmCommand = execFileSync('where.exe', ['npm.cmd'], { encoding: 'utf8' }).trim().split(/\r?\n/)[0];
const npmCli = path.join(path.dirname(npmCommand), 'node_modules/npm/bin/npm-cli.js');
const tarball = metadata => path.join(delivery, `${metadata.name.replace(/^@/, '').replaceAll('/', '-')}-${metadata.version}.tgz`);
const sdk = tarball(sdkPackage);
const cli = tarball(cliPackage);
const result = { passed: false, testedAt: new Date().toISOString(), isolated, packages: { sdk: sdkPackage.version, cli: cliPackage.version }, files: [], projects, commands };
const record = () => fs.writeFileSync(path.join(evidence, 'result.json'), JSON.stringify(result, null, 2));
async function run(args, cwd, node = false) {
  const command = (node ? 'node ' : 'npm ') + args.map(value => JSON.stringify(value)).join(' ');
  console.log('START: ' + command);
  const logPath = path.join(evidence, commands.length + '.log');
  const log = fs.createWriteStream(logPath);
  const started = Date.now();
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, node ? args : [npmCli, ...args], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
    child.once('error', reject); child.once('close', code => resolve(code ?? 1));
  });
  await new Promise(resolve => log.end(resolve));
  commands.push({ command, cwd, exitCode: code, durationMs: Date.now() - started, log: logPath });
  record();
  if (code !== 0) throw new Error('Package acceptance failed; see ' + evidence);
}
async function main() {
  record();
  await run(['pack', '--workspace', sdkPackage.name, '--pack-destination', delivery], workspace);
  await run(['pack', '--workspace', cliPackage.name, '--pack-destination', delivery], workspace);
  result.files = [sdk, cli].map(file => ({ path: file, bytes: fs.statSync(file).size, sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') }));
  fs.writeFileSync(path.join(isolated, 'package.json'), JSON.stringify({ name: 'isolated-tooling-acceptance', private: true }));
  await run(['install', '--ignore-scripts', '--no-audit', '--no-fund', sdk, cli], isolated);
  const installedCli = path.join(isolated, 'node_modules/qtools-plugin/bin/qtools-plugin.mjs');
  const { validateArchive } = await import(pathToFileURL(path.join(isolated, 'node_modules/qtools-plugin/lib.mjs')).href);
  for (const template of ['ui', 'node', 'hybrid']) {
    const sample = path.join(isolated, template);
    await run([installedCli, 'init', sample, '--template', template, '--id', `dev.example.distributed-${template}`], isolated, true);
    // Use the local release packages without promoting the CLI to a production
    // dependency. Backend archives must include the SDK and omit dev tooling.
    const packagePath = path.join(sample, 'package.json');
    const metadata = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
    const localPackage = file => 'file:' + path.relative(sample, file).replaceAll(path.sep, '/');
    const sdkDependencies = template === 'ui' ? 'devDependencies' : 'dependencies';
    metadata[sdkDependencies] = { ...metadata[sdkDependencies], [sdkPackage.name]: localPackage(sdk) };
    metadata.devDependencies = { ...metadata.devDependencies, [cliPackage.name]: localPackage(cli) };
    fs.writeFileSync(packagePath, JSON.stringify(metadata, null, 2) + '\n');
    await run(['install', '--ignore-scripts', '--no-audit', '--no-fund'], sample);
    await run(['run', 'build'], sample);
    await run(['run', 'validate'], sample);
    if (template === 'ui') await run(['test'], sample);
    if (template !== 'node') await run(['run', 'dev', '--', '--once'], sample);
    await run(['run', 'pack'], sample);
    const archives = fs.readdirSync(sample).filter(file => file.endsWith('.qplugin'));
    assert.equal(archives.length, 1, `${template} must produce one plugin archive`);
    const archivePath = path.join(sample, archives[0]);
    await run([installedCli, 'validate', archivePath], isolated, true);
    const archive = validateArchive(fs.readFileSync(archivePath));
    assert.equal(archive.manifest.manifestVersion, 3);
    assert.equal(Boolean(archive.manifest.entry), template !== 'node');
    assert.equal(Boolean(archive.manifest.backend), template !== 'ui');
    assert.equal(archive.files.some(file => file.path.startsWith('node_modules/qtools-plugin/')), false, 'CLI dev dependency must not ship');
    if (template !== 'ui') assert.ok(archive.files.some(file => file.path === 'node_modules/@qtools/plugin-sdk/node.cjs'), 'Node backend must ship its production SDK');
    projects.push({ template, path: sample, archive: archivePath, sha256: archive.packageHash, files: archive.files.length });
    record();
  }
  result.passed = true; record();
  console.log('PASS: SDK/CLI tarballs install outside the repository; UI, Node and hybrid templates build, validate and pack. Evidence: ' + evidence);
}
main().catch(error => { result.error = error.message; record(); console.error(error); process.exitCode = 1; });
