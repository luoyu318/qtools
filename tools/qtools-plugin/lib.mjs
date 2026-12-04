import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import semver from 'semver';

export const HOST_VERSION = '0.2.0';
export const LIMITS = Object.freeze({ package: 25 * 1024 * 1024, unpacked: 20 * 1024 * 1024, file: 4 * 1024 * 1024, files: 256, manifest: 128 * 1024 });
export const V1_PERMISSIONS = Object.freeze(['context.text', 'clipboard.readText', 'storage', 'ui.notify', 'shell.openUrl']);
export const V2_PERMISSIONS = Object.freeze([...V1_PERMISSIONS, 'context.image', 'context.files.selected', 'clipboard.readImage', 'clipboard.writeText', 'clipboard.writeImage', 'ui.resize', 'network.request', 'network.private', 'credentials.use', 'fs.read', 'fs.write', 'fs.delete', 'fs.watch', 'fs.network', 'process.execute']);
const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const fail = message => { throw new Error(message); };
const length = value => [...value].length;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fields = (value, allowed, label) => {
  if (!object(value)) fail(`${label} must be an object.`);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(`${label}: unknown field ${key}.`);
};
const text = (value, max, label, min = 0) => {
  if (typeof value !== 'string' || length(value.trim()) < min || length(value) > max) fail(`${label} must contain ${min}–${max} characters.`);
};
const unique = (values, label) => { if (new Set(values).size !== values.length) fail(`${label} contains duplicates.`); };

export function packagePath(value) {
  if (typeof value !== 'string' || !value || value.length > 240 || !/^[A-Za-z0-9._/-]+$/.test(value) || value.startsWith('/') || value.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part) || reserved.test(part))) fail(`Unsafe package path: ${String(value)}.`);
  return value;
}

export function validateManifest(manifest, fileNames, hostVersion = HOST_VERSION) {
  fields(manifest, ['manifestVersion', 'id', 'version', 'name', 'description', 'publisher', 'engines', 'entry', 'icon', 'contributes', 'permissions', 'data'], 'manifest');
  if (![1, 2].includes(manifest.manifestVersion)) fail('manifestVersion must be 1 or 2.');
  if (typeof manifest.id !== 'string' || manifest.id.length < 5 || manifest.id.length > 128 || !/^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/.test(manifest.id) || reserved.test(manifest.id)) fail('Plugin id must be a lower-case reverse-domain id.');
  if (typeof manifest.version !== 'string' || !semver.valid(manifest.version, { loose: false }) || manifest.version.startsWith('v') || manifest.version.length > 64) fail('version must be strict SemVer.');
  text(manifest.name, 64, 'name', 1);
  if (manifest.description !== undefined) text(manifest.description, 240, 'description');
  if (manifest.publisher !== undefined) text(manifest.publisher, 80, 'publisher');
  fields(manifest.engines, ['qtools'], 'engines');
  text(manifest.engines.qtools, 128, 'engines.qtools', 1);
  // Rust semver accepts comma-separated comparisons and caret/tilde requirements.
  // Restrict unsupported npm-only OR, hyphen, and x ranges rather than accepting
  // a package locally that the host would reject on install.
  const range = manifest.engines.qtools;
  const comparisons = range.split(',').map(term => term.trim());
  if (comparisons.some(term => !/^(?:(?:>=|<=|>|<|=|\^|~)\s*)?(?:\*|(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*|\*)){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/.test(term))) fail('engines.qtools must use Rust-compatible comma-separated SemVer comparators.');
  const nodeRange = comparisons.map(term => /^\d/.test(term) ? `^${term}` : term).join(' ');
  if (!semver.validRange(nodeRange)) fail('engines.qtools is not a valid SemVer requirement.');
  if (!semver.satisfies(hostVersion, nodeRange)) fail(`Plugin requires Qtools ${range}; validation host is ${hostVersion}.`);
  packagePath(manifest.entry);
  if (!manifest.entry.toLowerCase().endsWith('.html') || !fileNames.has(manifest.entry)) fail('entry must reference an existing package HTML file.');
  if (manifest.icon !== undefined && !fileNames.has(packagePath(manifest.icon))) fail('icon file is missing.');
  fields(manifest.contributes, ['commands'], 'contributes');
  const commands = manifest.contributes.commands;
  if (!Array.isArray(commands) || !commands.length || commands.length > 32) fail('Declare 1–32 commands.');
  const permissions = manifest.permissions ?? [];
  if (!Array.isArray(permissions) || permissions.length > (manifest.manifestVersion === 1 ? 16 : 32)) fail('Too many permissions.');
  unique(permissions.map(permission => permission?.id), 'permissions');
  const allowed = manifest.manifestVersion === 1 ? V1_PERMISSIONS : V2_PERMISSIONS;
  for (const permission of permissions) {
    fields(permission, ['id', 'reason'], 'permission');
    if (!allowed.includes(permission.id)) fail(`Unsupported v${manifest.manifestVersion} permission: ${permission.id}.`);
    text(permission.reason, 200, `permission ${permission.id} reason`, 8);
  }
  const declares = id => permissions.some(permission => permission.id === id);
  if (manifest.data !== undefined) {
    if (manifest.manifestVersion !== 2 || !declares('storage')) fail('data requires manifest v2 and storage permission.');
    fields(manifest.data, ['version', 'compatibleVersions'], 'data');
    const validVersion = version => Number.isInteger(version) && version > 0 && version <= 2147483647;
    if (!validVersion(manifest.data.version)) fail('data.version must be a positive 32-bit integer.');
    const compatible = manifest.data.compatibleVersions ?? [];
    if (!Array.isArray(compatible) || compatible.length > 32 || !compatible.every(validVersion)) fail('data.compatibleVersions must contain up to 32 positive 32-bit integers.');
    unique(compatible, 'data.compatibleVersions');
  }
  unique(commands.map(command => command?.id), 'commands');
  for (const command of commands) {
    fields(command, ['id', 'title', 'description', 'keywords', 'accepts'], 'command');
    if (typeof command.id !== 'string' || command.id.length > 48 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(command.id)) fail('Invalid command id.');
    text(command.title, 64, 'command title', 1);
    if (command.description !== undefined) text(command.description, 160, 'command description');
    if (!Array.isArray(command.keywords) || !command.keywords.length || command.keywords.length > 24) fail('Declare 1–24 keywords.');
    command.keywords.forEach(keyword => text(keyword, 48, 'keyword', 1));
    if (command.accepts !== undefined) {
      fields(command.accepts, ['textMimeTypes', 'fileExtensions', 'image'], 'accepts');
      const accepts = command.accepts;
      const mimes = accepts.textMimeTypes ?? [];
      const extensions = accepts.fileExtensions ?? [];
      if (!Array.isArray(mimes) || mimes.length > 16 || mimes.some(mime => typeof mime !== 'string' || mime.length > 96 || !/^[a-zA-Z0-9!#$&^_.+-]+\/(?:[a-zA-Z0-9!#$&^_.+-]+|\*)$/.test(mime))) fail('Invalid accepted text MIME types.');
      if (!Array.isArray(extensions) || extensions.length > 24 || extensions.some(extension => typeof extension !== 'string' || extension.length > 16 || !/^\.[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(extension))) fail('Invalid accepted file extensions.');
      unique(mimes, 'textMimeTypes'); unique(extensions, 'fileExtensions');
      if (accepts.image !== undefined && typeof accepts.image !== 'boolean') fail('accepts.image must be boolean.');
      if (mimes.length && !declares('context.text')) fail('Accepted text requires context.text.');
      if (manifest.manifestVersion === 1 && (accepts.image || extensions.length)) fail('v1 supports text context only.');
      if (accepts.image && !declares('context.image')) fail('Accepted image requires context.image.');
      if (extensions.length && !declares('context.files.selected')) fail('Accepted files require context.files.selected.');
    }
  }
  return manifest;
}

async function walk(directory, prefix = '') {
  const result = [];
  for (const item of (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const relative = prefix ? `${prefix}/${item.name}` : item.name;
    const fullPath = path.join(directory, item.name);
    const metadata = await fs.lstat(fullPath);
    if (item.isSymbolicLink() || metadata.isSymbolicLink()) fail(`Symbolic links are not allowed: ${relative}.`);
    packagePath(relative);
    if (item.isDirectory()) result.push(...await walk(fullPath, relative));
    else if (item.isFile()) {
      if (metadata.size > LIMITS.file) fail(`Package file exceeds 4 MiB: ${relative}.`);
      result.push({ path: relative, data: await fs.readFile(fullPath) });
    } else fail(`Unsupported filesystem item: ${relative}.`);
  }
  return result;
}

export async function build(root) {
  const source = path.join(root, 'src');
  try { const sourceMetadata = await fs.lstat(source); if (sourceMetadata.isSymbolicLink() || !sourceMetadata.isDirectory()) fail('src must be a real directory, not a symbolic link.'); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  const files = await walk(source);
  const output = path.join(root, 'dist');
  // Only this generated dist directory is replaced. Resolve containment before
  // deletion; never recurse through a symlink provided by a plugin project.
  const resolvedRoot = await fs.realpath(root);
  const metadata = await fs.lstat(output).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (metadata?.isSymbolicLink()) fail('Generated dist cannot be a symlink.');
  if (path.dirname(path.resolve(output)) !== path.resolve(root)) fail('Invalid generated output directory.');
  if (metadata && path.dirname(await fs.realpath(output)) !== resolvedRoot) fail('Generated output is outside the project.');
  if (metadata) await fs.rm(output, { recursive: true });
  await fs.mkdir(output, { recursive: true });
  for (const file of files) { const destination = path.join(output, ...file.path.split('/')); await fs.mkdir(path.dirname(destination), { recursive: true }); await fs.writeFile(destination, file.data); }
  return true;
}

export async function readProject(root, { hostVersion = HOST_VERSION, buildSource = true } = {}) {
  root = path.resolve(root);
  if (buildSource) await build(root);
  for (const relative of ['manifest.json', 'README.md']) {
    const metadata = await fs.lstat(path.join(root, relative)).catch(error => { if (error.code === 'ENOENT' && relative === 'README.md') return null; throw error; });
    if (metadata?.isSymbolicLink() || metadata && !metadata.isFile()) fail(`${relative} must be a real file, not a symbolic link.`);
  }
  const manifestData = await fs.readFile(path.join(root, 'manifest.json'));
  if (manifestData.length > LIMITS.manifest) fail('manifest.json exceeds 128 KiB.');
  let manifest;
  try { manifest = JSON.parse(manifestData.toString('utf8')); } catch { fail('manifest.json is not valid UTF-8 JSON.'); }
  const files = [{ path: 'manifest.json', data: manifestData }];
  const readme = await fs.readFile(path.join(root, 'README.md')).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (readme) files.push({ path: 'README.md', data: readme });
  const dist = await walk(path.join(root, 'dist'), 'dist');
  files.push(...dist);
  if (manifest.icon && !manifest.icon.startsWith('dist/')) {
    packagePath(manifest.icon);
    let current = root;
    for (const component of manifest.icon.split('/')) { current = path.join(current, component); if ((await fs.lstat(current)).isSymbolicLink()) fail('Icon path cannot contain symbolic links.'); }
    files.push({ path: manifest.icon, data: await fs.readFile(current) });
  }
  validateFiles(files);
  validateManifest(manifest, new Set(files.map(file => file.path)), hostVersion);
  // Validate local static references; remote scripts/styles bypass reproducible
  // packaging and are blocked by the host, so report them during development.
  for (const file of files.filter(file => /\.html$/i.test(file.path))) {
    const html = file.data.toString('utf8');
    for (const match of html.matchAll(/(?:src|href)\s*=\s*["']([^"']+)["']/gi)) {
      const reference = match[1];
      if (/^(?:https?:|\/\/|javascript:|file:)/i.test(reference)) fail(`External or unsafe reference in ${file.path}: ${reference}.`);
      if (/^(?:data:|#)/i.test(reference)) continue;
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file.path), reference.split(/[?#]/)[0]));
      if (!files.some(item => item.path === resolved)) fail(`Missing local resource ${resolved} referenced by ${file.path}.`);
    }
  }
  return { root, manifest, files: files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0), unpackedBytes: files.reduce((sum, file) => sum + file.data.length, 0) };
}

function validateFiles(files) {
  if (!files.length || files.length > LIMITS.files) fail('Package must contain 1–256 files.');
  const seen = new Set(); let total = 0;
  for (const file of files) {
    packagePath(file.path);
    const folded = file.path.toLowerCase();
    if (seen.has(folded)) fail(`Duplicate/case-conflicting package path: ${file.path}.`);
    seen.add(folded);
    if (file.data.length > LIMITS.file) fail(`Package file exceeds 4 MiB: ${file.path}.`);
    total += file.data.length;
    if (total > LIMITS.unpacked) fail('Unpacked package exceeds 20 MiB.');
  }
}

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let i = 0; i < 8; i++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
export function crc32(bytes) { let value = 0xffffffff; for (const byte of bytes) value = crcTable[(value ^ byte) & 255] ^ (value >>> 8); return (value ^ 0xffffffff) >>> 0; }

export function createZip(files) {
  validateFiles(files);
  const local = []; const central = []; let offset = 0; let centralSize = 0;
  for (const file of [...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
    const name = Buffer.from(file.path); const compressed = deflateRawSync(file.data, { level: 9 }); const crc = crc32(file.data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x0800, 6); header.writeUInt16LE(8, 8); header.writeUInt16LE(33, 12);
    header.writeUInt32LE(crc, 14); header.writeUInt32LE(compressed.length, 18); header.writeUInt32LE(file.data.length, 22); header.writeUInt16LE(name.length, 26);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0); directory.writeUInt16LE(20, 4); directory.writeUInt16LE(20, 6); directory.writeUInt16LE(0x0800, 8); directory.writeUInt16LE(8, 10); directory.writeUInt16LE(33, 14);
    directory.writeUInt32LE(crc, 16); directory.writeUInt32LE(compressed.length, 20); directory.writeUInt32LE(file.data.length, 24); directory.writeUInt16LE(name.length, 28); directory.writeUInt32LE(offset, 42);
    local.push(header, name, compressed); central.push(directory, name); centralSize += directory.length + name.length;
    offset += header.length + name.length + compressed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16);
  const result = Buffer.concat([...local, ...central, end]);
  if (result.length > LIMITS.package) fail('Compressed package exceeds 25 MiB.');
  return result;
}

export function validateArchive(bytes, hostVersion = HOST_VERSION) {
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
  if (bytes.length < 22 || bytes.length > LIMITS.package) fail('Invalid package size.');
  let end = -1;
  for (let index = bytes.length - 22; index >= Math.max(0, bytes.length - 65557); index--) if (bytes.readUInt32LE(index) === 0x06054b50 && index + 22 + bytes.readUInt16LE(index + 20) === bytes.length) { end = index; break; }
  if (end < 0) fail('ZIP end directory is missing.');
  const count = bytes.readUInt16LE(end + 10); const directorySize = bytes.readUInt32LE(end + 12); const directoryOffset = bytes.readUInt32LE(end + 16);
  if (bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6) || count !== bytes.readUInt16LE(end + 8) || count > LIMITS.files || !count || directoryOffset + directorySize !== end) fail('Unsupported ZIP layout.');
  let cursor = directoryOffset; const files = []; let total = 0; const seenEntries = new Set();
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > end || bytes.readUInt32LE(cursor) !== 0x02014b50) fail('Invalid ZIP central directory.');
    const flags = bytes.readUInt16LE(cursor + 8); const method = bytes.readUInt16LE(cursor + 10); const crc = bytes.readUInt32LE(cursor + 16); const packedSize = bytes.readUInt32LE(cursor + 20); const size = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28); const extraLength = bytes.readUInt16LE(cursor + 30); const commentLength = bytes.readUInt16LE(cursor + 32); const external = bytes.readUInt32LE(cursor + 38); const localOffset = bytes.readUInt32LE(cursor + 42);
    if (flags & 1 || ![0, 8].includes(method) || size > LIMITS.file || ((external >>> 16) & 0xf000) === 0xa000 || cursor + 46 + nameLength + extraLength + commentLength > end) fail('Unsupported or oversized ZIP entry.');
    total += size; if (total > LIMITS.unpacked) fail('Unpacked package exceeds 20 MiB.');
    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLength); const name = new TextDecoder('utf8', { fatal: true }).decode(nameBytes);
    cursor += 46 + nameLength + extraLength + commentLength;
    const trimmed = name.endsWith('/') ? name.slice(0, -1) : name; packagePath(trimmed);
    if (seenEntries.has(trimmed.toLowerCase())) fail(`Duplicate/case-conflicting ZIP path: ${name}.`);
    seenEntries.add(trimmed.toLowerCase());
    if (localOffset + 30 > directoryOffset || bytes.readUInt32LE(localOffset) !== 0x04034b50) fail('Invalid ZIP local entry.');
    const localNameLength = bytes.readUInt16LE(localOffset + 26); const localExtraLength = bytes.readUInt16LE(localOffset + 28); const start = localOffset + 30 + localNameLength + localExtraLength;
    if (!bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength).equals(nameBytes) || start + packedSize > directoryOffset) fail('ZIP local/central entry mismatch.');
    if (name.endsWith('/')) { if (size) fail('ZIP directory contains data.'); continue; }
    const compressed = bytes.subarray(start, start + packedSize);
    const data = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: Math.max(size, 1) });
    if (data.length !== size || crc32(data) !== crc) fail(`ZIP integrity mismatch: ${name}.`);
    files.push({ path: name, data });
  }
  if (cursor !== end) fail('Invalid ZIP directory length.');
  validateFiles(files);
  const manifestFile = files.find(file => file.path === 'manifest.json');
  if (!manifestFile || manifestFile.data.length > LIMITS.manifest) fail('Missing or oversized manifest.json.');
  const manifest = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(manifestFile.data));
  validateManifest(manifest, new Set(files.map(file => file.path)), hostVersion);
  return { manifest, files, unpackedBytes: total, packageHash: crypto.createHash('sha256').update(bytes).digest('hex') };
}

export async function pack(root, options = {}) {
  const project = await readProject(root, options); const archive = createZip(project.files);
  validateArchive(archive, options.hostVersion || HOST_VERSION);
  const output = path.resolve(options.output || path.join(root, `${project.manifest.id}-${project.manifest.version}.qplugin`));
  if (!output.endsWith('.qplugin')) fail('Output file must use .qplugin extension.');
  const temp = `${output}.tmp-${crypto.randomBytes(8).toString('hex')}`;
  await fs.mkdir(path.dirname(output), { recursive: true });
  try { await fs.writeFile(temp, archive, { flag: 'wx' }); await fs.rename(temp, output); }
  finally { await fs.rm(temp, { force: true }); }
  return { ...project, output, bytes: archive.length, packageHash: crypto.createHash('sha256').update(archive).digest('hex') };
}
