// Install the actual SDK/CLI tarballs outside the monorepo, then use the
// installed CLI and generated npm scripts. Checkout-relative imports cannot
// accidentally satisfy this acceptance.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const workspace = path.resolve(__dirname, '..');
const evidence = path.join(workspace, 'test-artifacts', 'tooling-package-' + Date.now());
const delivery = path.join(workspace, 'releases', '0.2.0', 'developer-tools');
const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'qtools-tooling-package-'));
fs.mkdirSync(evidence, { recursive: true }); fs.mkdirSync(delivery, { recursive: true });
const commands = [];
const npmCommand = execFileSync('where.exe', ['npm.cmd'], { encoding: 'utf8' }).trim().split(/\r?\n/)[0];
const npmCli = path.join(path.dirname(npmCommand), 'node_modules/npm/bin/npm-cli.js');
async function run(args, cwd, node = false) {
  const command = (node ? 'node ' : 'npm ') + args.map(value => JSON.stringify(value)).join(' ');
  console.log('START: ' + command);
  const log = fs.createWriteStream(path.join(evidence, commands.length + '.log'));
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, node ? args : [npmCli, ...args], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
    child.once('error', reject); child.once('exit', resolve);
  });
  log.end(); commands.push({ command, exitCode: code });
  if (code !== 0) throw new Error('Package acceptance failed; see ' + evidence);
}
async function main() {
  await run(['pack', '--workspace', '@qtools/plugin-sdk', '--pack-destination', delivery], workspace);
  await run(['pack', '--workspace', 'qtools-plugin', '--pack-destination', delivery], workspace);
  const sdk = path.join(delivery, 'qtools-plugin-sdk-0.2.0.tgz');
  const cli = path.join(delivery, 'qtools-plugin-0.2.0.tgz');
  fs.writeFileSync(path.join(isolated, 'package.json'), JSON.stringify({ name: 'isolated-tooling-acceptance', private: true }));
  await run(['install', '--ignore-scripts', '--no-audit', '--no-fund', sdk, cli], isolated);
  const installedCli = path.join(isolated, 'node_modules/qtools-plugin/bin/qtools-plugin.mjs');
  await run([installedCli, 'init', 'sample', '--id', 'dev.example.distributed'], isolated, true);
  const sample = path.join(isolated, 'sample');
  await run(['test'], sample); await run(['run', 'validate'], sample); await run(['run', 'dev', '--', '--once'], sample); await run(['run', 'pack'], sample);
  const files = [sdk, cli].map(file => ({ path: file, bytes: fs.statSync(file).size, sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') }));
  const result = { passed: true, testedAt: new Date().toISOString(), isolated, files, commands };
  fs.writeFileSync(path.join(evidence, 'result.json'), JSON.stringify(result, null, 2));
  console.log('PASS: SDK/CLI tarballs install outside the repository; generated project tests, validates, previews and packs. Evidence: ' + evidence);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
