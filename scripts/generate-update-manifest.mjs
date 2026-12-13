#!/usr/bin/env node
// Generate the public, static Gitee update manifest. The private signing key
// is read only by the Tauri CLI from the environment or an external path.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import semver from 'semver';

const root = path.resolve(import.meta.dirname, '..');
const releaseDir = path.resolve(process.argv[2] || '');
if (!process.argv[2]) throw new Error('Pass the prepared release directory.');
const packageJson = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
const version = packageJson.version;
if (semver.prerelease(version)) throw new Error('Stable update manifests cannot be generated from a prerelease version.');
execFileSync(process.execPath, ['scripts/versioning.mjs', 'check'], { cwd: root, stdio: 'inherit', windowsHide: true });
const infoText = await fs.readFile(path.join(releaseDir, 'build-info.json'), 'utf8');
const info = JSON.parse(infoText.replace(/^\uFEFF/, ''));
if (info.version !== version) throw new Error(`build-info version ${info.version} does not match ${version}.`);

const names = {
  nsis: `Qtools_${version}_x64-setup.exe`,
  portable: `Qtools-${version}-portable-win-x64.zip`,
};
const privateKeyPath = process.env.TAURI_SIGNING_PRIVATE_KEY_PATH;
if (!privateKeyPath && !process.env.TAURI_SIGNING_PRIVATE_KEY) {
  throw new Error('Set TAURI_SIGNING_PRIVATE_KEY_PATH or TAURI_SIGNING_PRIVATE_KEY outside the repository.');
}
const sign = async file => {
  const args = ['signer', 'sign', '--app-version', version];
  if (privateKeyPath) args.push('--private-key-path', privateKeyPath);
  args.push(file);
  const env = { ...process.env };
  const cli = process.platform === 'win32' ? 'node_modules/@tauri-apps/cli/tauri.js' : 'node_modules/@tauri-apps/cli/tauri.js';
  execFileSync(process.execPath, [path.join(root, cli), ...args], { cwd: root, env, stdio: ['ignore', 'ignore', 'inherit'] });
  return (await fs.readFile(`${file}.sig`, 'utf8')).trim();
};
const sha256 = async file => createHash('sha256').update(await fs.readFile(file)).digest('hex');
const assets = {};
for (const [target, name] of Object.entries(names)) {
  const file = path.join(releaseDir, name);
  const stat = await fs.stat(file);
  const digest = await sha256(file);
  const recorded = info.packages.find(item => item.name === name);
  if (!recorded || recorded.bytes !== stat.size || recorded.sha256?.toLowerCase() !== digest) {
    throw new Error(`build-info package metadata does not match ${name}.`);
  }
  const signature = await sign(file);
  if (!signature) throw new Error(`No signature returned for ${name}.`);
  assets[target === 'nsis' ? 'windows-x86_64-nsis' : 'windows-x86_64-portable'] = {
    url: `https://gitee.com/luoyu318/qtools/releases/download/v${version}/${encodeURIComponent(name)}`,
    signature,
    bytes: stat.size,
    sha256: digest,
  };
}
const sequence = Number(process.env.QTOOLS_UPDATE_SEQUENCE || 1);
if (!Number.isSafeInteger(sequence) || sequence < 1) {
  throw new Error('QTOOLS_UPDATE_SEQUENCE must be a positive safe integer.');
}
const manifest = {
  version,
  notes: process.env.QTOOLS_UPDATE_NOTES || `Qtools ${version}`,
  pub_date: new Date().toISOString(),
  qtools: { schemaVersion: 1, channel: 'stable', sequence },
  platforms: assets,
};
const output = path.join(releaseDir, 'stable.json');
await fs.writeFile(output, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ output, version, targets: Object.keys(assets) }, null, 2));
