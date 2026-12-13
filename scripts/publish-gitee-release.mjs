// Official API schema: https://gitee.com/api/v5/doc_json
// Only these two files are release assets. Metadata stays local or in release notes.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import semver from 'semver';

const root = path.resolve(import.meta.dirname, '..');
const directory = path.resolve(process.argv[2] || '');
const token = process.env.GITEE_ACCESS_TOKEN;
if (!token || !process.argv[2]) throw new Error('Set GITEE_ACCESS_TOKEN and pass the prepared release directory.');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const readJson = async file => JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
const { version } = await readJson(path.join(root, 'package.json'));
if (semver.prerelease(version)) throw new Error('Stable publishing cannot use a prerelease version.');
execFileSync(process.execPath, ['scripts/versioning.mjs', 'check'], { cwd: root, stdio: 'inherit', windowsHide: true });
const info = await readJson(path.join(directory, 'build-info.json'));
const tag = `v${version}`;
const commit = git('rev-parse', 'HEAD');
if (git('status', '--porcelain') || info.sourceCommit !== commit || info.version !== version) throw new Error('Build must match a clean committed source tree.');
if (git('rev-parse', `${tag}^{commit}`) !== commit) throw new Error('Local tag does not match the build commit.');
const remote = git('ls-remote', 'origin', `refs/tags/${tag}^{}`);
if (!remote.startsWith(commit + '\t')) throw new Error('Remote annotated tag does not match build commit.');
const names = [`Qtools_${version}_x64-setup.exe`, `Qtools-${version}-portable-win-x64.zip`];
if (info.packages.length !== 2 || names.some(name => !info.packages.some(file => file.name === name))) throw new Error('Expected exactly installer and portable package metadata.');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const manifestFile = path.join(directory, 'stable.json');
const manifestBytes = await fs.readFile(manifestFile);
const manifest = JSON.parse(manifestBytes.toString('utf8').replace(/^\uFEFF/, ''));
if (manifest.version !== version || manifest.qtools?.schemaVersion !== 1 || manifest.qtools?.channel !== 'stable' || !Number.isSafeInteger(manifest.qtools?.sequence) || manifest.qtools.sequence < 1) {
  throw new Error('stable.json has invalid version, schema, channel, or sequence.');
}
const files = [];
for (const name of names) {
  const bytes = await fs.readFile(path.join(directory, name));
  const expected = info.packages.find(file => file.name === name);
  if (bytes.length !== expected.bytes || sha256(bytes) !== expected.sha256) throw new Error(`Local package changed: ${name}`);
  const target = name.endsWith('.zip') ? 'windows-x86_64-portable' : 'windows-x86_64-nsis';
  const platform = manifest.platforms?.[target];
  const expectedUrl = `https://gitee.com/luoyu318/qtools/releases/download/v${version}/${encodeURIComponent(name)}`;
  if (!platform || platform.url !== expectedUrl || platform.bytes !== bytes.length || platform.sha256?.toLowerCase() !== sha256(bytes) || !platform.signature?.trim()) {
    throw new Error(`stable.json metadata does not match ${name}.`);
  }
  files.push({ ...expected, bytes });
}
const apiRoot = 'https://gitee.com/api/v5/repos/luoyu318/qtools';
async function request(endpoint, method = 'GET', body) {
  const form = body instanceof FormData;
  const response = await fetch(apiRoot + endpoint, {
    method, headers: { Authorization: `Bearer ${token}`, ...(!form && body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? (form ? body : JSON.stringify(body)) : undefined,
    signal: AbortSignal.timeout(180000),
  });
  if (!response.ok) throw new Error(`Gitee ${method} ${endpoint}: HTTP ${response.status}; read remote state before retrying.`);
  return response.json();
}
async function requestAllowMissing(endpoint) {
  const response = await fetch(apiRoot + endpoint, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(180000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Gitee GET ${endpoint}: HTTP ${response.status}; read remote state before retrying.`);
  return response.json();
}
const branch = 'updates';
const updateBranchEndpoint = `/branches/${encodeURIComponent(branch)}`;
let updateBranch = await requestAllowMissing(updateBranchEndpoint);
if (!updateBranch) {
  try {
    const form = new FormData();
    form.set('refs', commit);
    form.set('branch_name', branch);
    await request('/branches', 'POST', form);
  } catch (error) {
    // Another publisher may have created the branch between the read and
    // create calls. Continue only if the branch is now readable.
    updateBranch = await requestAllowMissing(updateBranchEndpoint);
    if (!updateBranch) throw error;
  }
  updateBranch = await requestAllowMissing(updateBranchEndpoint);
  if (!updateBranch || updateBranch.name !== branch) {
    throw new Error('Could not verify the Gitee updates branch after creation.');
  }
}
let notes = await fs.readFile(path.join(root, `docs/releases/${tag}.md`), 'utf8');
notes += `\n\n来源提交：\`${commit}\`\n\n| 文件 | 字节 | SHA256 |\n| --- | ---: | --- |\n`;
for (const file of files) notes += `| ${file.name} | ${file.bytes.length} | \`${file.sha256}\` |\n`;
notes += '\n构建使用锁定的 npm/Cargo 依赖和经过 SHA256 校验的 Node.js 24.13.0 win-x64 运行时。发布前完成前端、SDK/CLI、Rust、真实原生路径选择、便携隔离与生产启动验收；安装包解包验证生产资源与启动，未执行系统注册安装/卸载。\n';
const existing = await request('/releases?per_page=100');
let release = existing.find(item => item.tag_name === tag);
if (release && release.target_commitish !== commit) throw new Error('Existing release targets another commit; refusing to modify it.');
if (!release) {
  release = await request('/releases', 'POST', { tag_name: tag, target_commitish: commit, name: `Qtools ${tag} · Windows x64`, body: notes, prerelease: true });
}
await fs.writeFile(path.join(directory, 'release-state.json'), JSON.stringify({ id: release.id, tag, commit }, null, 2));
let assets = await request(`/releases/${release.id}/attach_files?per_page=100`);
if (assets.some(asset => !names.includes(asset.name))) throw new Error('Unexpected assets already exist; refusing to alter release.');
for (const file of files) {
  const asset = assets.find(item => item.name === file.name);
  if (asset) {
    if (asset.size !== file.bytes.length) throw new Error(`Existing asset size mismatch: ${file.name}`);
    continue;
  }
  if (!release.prerelease) throw new Error('Refusing to upload missing assets to an existing final release.');
  const form = new FormData();
  form.set('file', new Blob([file.bytes]), file.name);
  const uploaded = await request(`/releases/${release.id}/attach_files`, 'POST', form);
  console.log(`Uploaded ${uploaded.name}: ${uploaded.size} bytes`);
}
assets = await request(`/releases/${release.id}/attach_files?per_page=100`);
if (assets.length !== 2 || names.some(name => assets.filter(item => item.name === name).length !== 1)) throw new Error('Remote must contain exactly the two expected assets.');
for (const asset of assets) {
  const expected = files.find(item => item.name === asset.name);
  const url = new URL(asset.browser_download_url);
  if (url.protocol !== 'https:' || url.hostname !== 'gitee.com') throw new Error('Unexpected download origin.');
  const response = await fetch(url, { signal: AbortSignal.timeout(180000) });
  if (!response.ok) throw new Error(`Public download failed: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  await fs.mkdir(path.join(directory, 'download-verification'), { recursive: true });
  await fs.writeFile(path.join(directory, 'download-verification', asset.name), bytes);
  if (bytes.length !== expected.bytes.length || asset.size !== bytes.length || sha256(bytes) !== expected.sha256) throw new Error(`Remote hash mismatch: ${asset.name}`);
  console.log(`Verified public download SHA256: ${asset.name}`);
}
if (release.prerelease) release = await request(`/releases/${release.id}`, 'PATCH', { tag_name: tag, name: `Qtools ${tag} · Windows x64`, body: notes, prerelease: false });
release = await request(`/releases/tags/${tag}`);
if (release.prerelease || release.draft || release.target_commitish !== commit) throw new Error('Final release state mismatch.');
const manifestEndpoint = '/contents/stable.json';
const previousManifest = await requestAllowMissing(`${manifestEndpoint}?ref=${encodeURIComponent(branch)}`);
let previousSequence = 0;
if (previousManifest) {
  let previous;
  try {
    previous = JSON.parse(Buffer.from(previousManifest.content || '', 'base64').toString('utf8'));
  } catch {
    throw new Error('The existing Gitee stable manifest is unreadable; refusing to replace it.');
  }
  previousSequence = previous.qtools?.sequence || 0;
  const existingBytes = Buffer.from(previousManifest.content || '', 'base64');
  if (existingBytes.equals(manifestBytes)) {
    console.log('Gitee stable manifest already matches this release.');
  } else {
    if (!Number.isSafeInteger(previousSequence) || manifest.qtools.sequence <= previousSequence) {
      throw new Error(`QTOOLS_UPDATE_SEQUENCE must exceed the published sequence ${previousSequence}.`);
    }
    await request(manifestEndpoint, 'PUT', {
      branch,
      message: `Publish Qtools ${version} update manifest`,
      content: manifestBytes.toString('base64'),
      sha: previousManifest.sha,
    });
  }
} else {
  if (manifest.qtools.sequence <= previousSequence) throw new Error('The initial update sequence must be positive.');
  await request(manifestEndpoint, 'POST', {
    branch,
    message: `Publish Qtools ${version} update manifest`,
    content: manifestBytes.toString('base64'),
  });
}
const publishedManifest = await requestAllowMissing(`${manifestEndpoint}?ref=${encodeURIComponent(branch)}`);
if (!publishedManifest || !Buffer.from(publishedManifest.content || '', 'base64').equals(manifestBytes)) {
  throw new Error('Published stable.json could not be read back from the updates branch.');
}
const receipt = { releaseId: release.id, version, tag, commit, prerelease: release.prerelease, draft: release.draft ?? 'not exposed by Gitee API', url: `https://gitee.com/luoyu318/qtools/releases/tag/${tag}`, updateManifest: `https://gitee.com/luoyu318/qtools/raw/${branch}/stable.json`, updateSequence: manifest.qtools.sequence, verifiedAt: new Date().toISOString(), attachments: assets };
await fs.writeFile(path.join(directory, 'release-receipt.json'), JSON.stringify(receipt, null, 2));
console.log(JSON.stringify(receipt, null, 2));
