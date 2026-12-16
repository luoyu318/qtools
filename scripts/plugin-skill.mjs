// Maintain only the repository's distributable skill, never a user's installed skills.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';

const root = fileURLToPath(new URL('../', import.meta.url));
const skill = path.join(root, 'skills/qtools-plugin-dev');
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const host = await readJson(path.join(root, 'package.json'));
const packages = await Promise.all(['packages/plugin-sdk', 'tools/qtools-plugin'].map(async relative => ({
  relative, metadata: await readJson(path.join(root, relative, 'package.json')),
})));
const copies = [
  ['packages/plugin-sdk/index.d.ts', 'references/sdk-api.d.ts'],
  ['packages/plugin-sdk/node.d.ts', 'references/node-api.d.ts', text => text.replaceAll("'./index.js'", "'./sdk-api.js'")],
  ['docs/schemas/qtools-plugin-v2.schema.json', 'references/manifest-v2.schema.json'],
  ['docs/schemas/qtools-plugin-v3.schema.json', 'references/manifest-v3.schema.json'],
];
const normalize = text => text.replaceAll('\r\n', '\n');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const npmCli = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
const pack = (relative, destination) => JSON.parse(execFileSync(process.execPath,
  [npmCli, 'pack', '--json', '--ignore-scripts', '--pack-destination', destination],
  { cwd: path.join(root, relative), encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }))[0];

// npm tarballs are POSIX tar+gzip; inspect the actual archive bytes, not its prose manifest.
function unpackTar(bytes) {
  const tar = gunzipSync(bytes), files = new Map();
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const string = (start, length) => header.subarray(start, start + length).toString().replace(/\0.*$/s, '');
    const prefix = string(345, 155), name = (prefix ? prefix + '/' : '') + string(0, 100);
    const size = parseInt(string(124, 12).trim() || '0', 8);
    assert.ok(Number.isSafeInteger(size) && size >= 0, 'Invalid tar length');
    const type = string(156, 1);
    if (!type || type === '0') {
      assert.ok(name.startsWith('package/') && !files.has(name.slice(8)), 'Unexpected tar entry: ' + name);
      files.set(name.slice(8), tar.subarray(offset + 512, offset + 512 + size));
    } else assert.equal(type, '5', 'Unexpected tar entry type: ' + name);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

async function verifyArchive(file, relative, expectedName, expectedVersion, temp) {
  const actual = unpackTar(await fs.readFile(file));
  const metadata = JSON.parse(actual.get('package.json').toString());
  assert.equal(metadata.name, expectedName); assert.equal(metadata.version, expectedVersion);
  const fresh = pack(relative, temp);
  const expected = unpackTar(await fs.readFile(path.join(temp, fresh.filename)));
  assert.deepEqual([...actual.keys()].sort(), [...expected.keys()].sort(), 'Tarball file inventory differs from npm pack');
  for (const [name, bytes] of expected) {
    // Git checkout line endings can differ; executable semantics and package data must agree.
    if (/\.(?:md|[cm]?js|ts|json)$/i.test(name)) {
      assert.equal(normalize(actual.get(name).toString('utf8')), normalize(bytes.toString('utf8')), `Stale tarball ${name}`);
    } else assert.deepEqual(actual.get(name), bytes, `Stale binary in tarball ${name}`);
  }
  return [...actual.keys()].sort();
}

async function check() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'qtools-skill-check-'));
  const bundle = await readJson(path.join(skill, 'assets/tooling/bundle.json'));
  assert.equal(bundle.qtoolsVersion, host.version);
  const entry = await fs.readFile(path.join(skill, 'SKILL.md'), 'utf8');
  assert.ok(entry.includes(`qtools-version: "${host.version}"`));
  assert.ok(entry.includes(`sdk-version: "${packages[0].metadata.version}"`));
  assert.ok(entry.includes(`tooling-version: "${packages[1].metadata.version}"`));
  for (const [source, destination, transform = value => value] of copies) {
    const reference = normalize(await fs.readFile(path.join(skill, destination), 'utf8'));
    assert.equal(reference,
      normalize(transform(await fs.readFile(path.join(root, source), 'utf8'))), 'Stale reference ' + destination);
    if (destination.endsWith('.d.ts')) {
      for (const match of reference.matchAll(/\b(?:from\s+|import\(\s*)['"](\.[^'"]+)['"]/g)) {
        const target = path.resolve(path.dirname(path.join(skill, destination)), match[1].replace(/\.js$/, '.d.ts'));
        assert.ok(target.startsWith(skill + path.sep), 'Type reference escapes distributed skill: ' + match[1]);
        await fs.access(target);
      }
    }
  }
  async function walk(directory) {
    for (const item of await fs.readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, item.name);
      if (item.isDirectory()) await walk(file);
      else if (item.name.endsWith('.md')) {
        const text = await fs.readFile(file, 'utf8');
        for (const match of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
          const link = match[1].split('#')[0];
          if (!link || /^[a-z]+:/i.test(link)) continue;
          const target = path.resolve(path.dirname(file), link);
          assert.ok(target.startsWith(skill + path.sep), 'Link escapes distributed skill: ' + link);
          await fs.access(target);
        }
      }
    }
  }
  await walk(skill);
  assert.equal(bundle.packages.length, packages.length);
  assert.deepEqual((await fs.readdir(path.join(skill, 'assets/tooling'))).filter(name => name.endsWith('.tgz')).sort(),
    bundle.packages.map(item => item.file).sort(), 'Unexpected bundled tarballs');
  for (const { relative, metadata } of packages) {
    const record = bundle.packages.find(item => item.name === metadata.name);
    assert.ok(record); assert.equal(record.version, metadata.version);
    assert.equal(record.file, metadata.name.replace(/^@/, '').replaceAll('/', '-') + '-' + metadata.version + '.tgz');
    const file = path.join(skill, 'assets/tooling', record.file);
    const bytes = await fs.readFile(file);
    assert.equal(record.sha256, hash(bytes)); assert.equal(record.bytes, bytes.length);
    const inventory = await verifyArchive(file, relative, metadata.name, metadata.version, temp);
    assert.deepEqual(record.files, inventory);
  }
  console.log('PASS: skill versions, relative links, generated references, package inventories and source contents. Scratch: ' + temp);
}

async function sync() {
  execFileSync(process.execPath, ['tools/qtools-plugin/generate-schema.mjs'], { cwd: root, stdio: 'inherit', windowsHide: true });
  for (const [source, destination, transform = value => value] of copies) {
    await fs.writeFile(path.join(skill, destination), normalize(transform(await fs.readFile(path.join(root, source), 'utf8'))));
  }
  const destination = path.join(skill, 'assets/tooling');
  const previous = await readJson(path.join(destination, 'bundle.json')).catch(error => {
    if (error.code === 'ENOENT') return { packages: [] };
    throw error;
  });
  const records = [];
  for (const { relative, metadata } of packages) {
    const result = pack(relative, destination), bytes = await fs.readFile(path.join(destination, result.filename));
    records.push({ name: metadata.name, version: metadata.version, file: result.filename,
      bytes: bytes.length, sha256: hash(bytes), files: [...unpackTar(bytes).keys()].sort() });
  }
  for (const old of previous.packages) {
    if (records.some(item => item.file === old.file)) continue;
    const expected = old.name.replace(/^@/, '').replaceAll('/', '-') + '-' + old.version + '.tgz';
    assert.ok(packages.some(item => item.metadata.name === old.name)
      && old.file === expected && path.basename(old.file) === old.file, 'Invalid previous tooling archive');
    await fs.rm(path.join(destination, old.file), { force: true });
  }
  await fs.writeFile(path.join(destination, 'bundle.json'), JSON.stringify({ qtoolsVersion: host.version, packages: records }, null, 2) + '\n');
  await check();
}

const command = process.argv[2];
if (command === 'sync') await sync();
else if (command === 'check') await check();
else throw new Error('Usage: node scripts/plugin-skill.mjs sync|check');
