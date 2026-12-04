// Verify the exact proposed Git inventory without the working tree's node_modules,
// dist, Rust target, or any ignored files. No staging/commit is necessary.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawn } = require('node:child_process');
const workspace = path.resolve(__dirname, '..');
const stamp = Date.now();
const snapshot = path.join(workspace, '.test-data', 'clean-source-' + stamp);
const evidence = path.join(workspace, 'test-artifacts', 'clean-source-' + stamp);
const inventory = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: workspace }).toString().split('\0').filter(Boolean);
const files = [...new Set(inventory)].filter(relative => fs.existsSync(path.join(workspace, relative))).sort();
fs.mkdirSync(snapshot, { recursive: true }); fs.mkdirSync(evidence, { recursive: true });
const manifest = files.map(relative => {
  const source = path.join(workspace, relative); const target = path.resolve(snapshot, relative);
  if (!target.startsWith(snapshot + path.sep)) throw new Error('Source path escaped snapshot: ' + relative);
  if (!fs.lstatSync(source).isFile()) throw new Error('Only ordinary source files can enter the snapshot: ' + relative);
  fs.mkdirSync(path.dirname(target), { recursive: true }); fs.copyFileSync(source, target);
  return { path: relative, sha256: crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex') };
});
fs.writeFileSync(path.join(evidence, 'source-manifest.json'), JSON.stringify(manifest, null, 2));
const commands = [['ci', '--no-audit', '--no-fund'], ['test', '--', '--reporter=dot'], ['run', 'plugin:test'], ['run', 'plugin:examples'], ['run', 'build']];
async function main() {
  const results = [];
  for (const [index, args] of commands.entries()) {
    const command = 'npm ' + args.join(' '); console.log('START: ' + command);
    const log = fs.createWriteStream(path.join(evidence, index + '.log'));
    const started = Date.now();
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', command], { cwd: snapshot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
      child.on('error', reject); child.on('exit', resolve);
    });
    log.end(); results.push({ command, exitCode, durationMs: Date.now() - started });
    fs.writeFileSync(path.join(evidence, 'result.json'), JSON.stringify({ passed: results.length === commands.length && results.every(result => result.exitCode === 0), snapshot, files: files.length, results }, null, 2));
    if (exitCode !== 0) throw new Error('Fresh source verification failed: ' + command + '; see ' + evidence);
    console.log('PASS: ' + command);
  }
  console.log('Clean-source evidence: ' + evidence);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
