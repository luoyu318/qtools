import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import semver from 'semver';
import { spawn } from 'node:child_process';

export const HOST_VERSION = '0.4.2';
export const NODE_VERSION = '24.13.0';
export const LIMITS = Object.freeze({ package: 256 * 1024 * 1024, unpacked: 1024 * 1024 * 1024, file: 256 * 1024 * 1024, files: 32768, manifest: 128 * 1024 });
export const V1_PERMISSIONS = Object.freeze(['context.text', 'clipboard.readText', 'storage', 'ui.notify', 'shell.openUrl']);
export const V2_PERMISSIONS = Object.freeze([...V1_PERMISSIONS, 'context.image', 'context.files.selected', 'context.paths.selected', 'clipboard.readImage', 'clipboard.writeText', 'clipboard.writeImage', 'ui.dialog', 'context.files.save', 'notifications.system', 'ui.resize', 'network.request', 'network.private', 'credentials.use', 'fs.read', 'fs.write', 'fs.delete', 'fs.watch', 'fs.network', 'process.execute', 'system.theme', 'system.paths', 'system.apps']);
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
const validatePatterns = (patterns, label) => {
  if (!Array.isArray(patterns) || !patterns.length || patterns.length > 8) fail(`${label} must contain 1–8 regular expressions.`);
  patterns.forEach(pattern => {
    if (typeof pattern !== 'string' || !pattern || Buffer.byteLength(pattern, 'utf8') > 256) fail(`${label} entries must contain 1–256 UTF-8 bytes.`);
    if (pattern.includes('(?') || /\\(?:[0-9]|k)/.test(pattern)) fail(`${label} cannot use special groups, look-around or backreferences.`);
    if (/\p{Surrogate}/u.test(pattern)) fail(`${label} cannot contain unpaired Unicode surrogates.`);
    for (let index = 0; index < pattern.length; index += 1) {
      if (pattern[index] !== '\\') continue;
      const escape = pattern[++index];
      if (escape === 'c') fail(`${label} cannot use JavaScript-only control escapes.`);
      if (escape === 'u' || escape === 'x') {
        const unicode = pattern.slice(index + 1).match(escape === 'u' ? /^(?:\{([0-9a-fA-F]+)\}|([0-9a-fA-F]{4}))/ : /^\{([0-9a-fA-F]+)\}/);
        if (unicode) {
          const codepoint = Number.parseInt(unicode[1] ?? unicode[2], 16);
          if (codepoint >= 0xd800 && codepoint <= 0xdfff) fail(`${label} Unicode escapes must reference Unicode scalar values.`);
        }
      }
    }
    const javascriptPattern = pattern
      .replace(/\\x\{([0-9a-fA-F]+)\}/g, '\\u{$1}')
      .replace(/\\A/g, '^')
      .replace(/\\z/g, '$(?![\\s\\S])');
    try { new RegExp(javascriptPattern, 'u'); } catch { fail(`Invalid ${label} regular expression: ${pattern}.`); }
  });
  unique(patterns, label);
};

export function packagePath(value) {
  if (typeof value !== 'string' || !value || value.length > 240 || !/^[A-Za-z0-9_@.+~!$&'(),;=\[\]{}% -]+(?:\/[A-Za-z0-9_@.+~!$&'(),;=\[\]{}% -]+)*$/.test(value) || value.startsWith('/') || value.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part) || reserved.test(part))) fail(`Unsafe package path: ${String(value)}.`);
  return value;
}

export function splitSourceManifest(source) {
  if (!object(source)) fail('manifest must be an object.');
  if (!Object.hasOwn(source, 'development')) return { manifest: source, development: undefined };
  const { development, ...manifest } = source;
  fields(development, ['entry'], 'development');
  text(development.entry, 2048, 'development.entry', 1);
  const entry = development.entry;
  if (/^https?:/i.test(entry)) {
    let url;
    try { url = new URL(entry); } catch { fail('development.entry must be a valid local HTTP URL.'); }
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      || url.username || url.password || url.hash) fail('development.entry must use a loopback HTTP URL without credentials or a fragment.');
  } else {
    packagePath(entry);
    if (!entry.toLowerCase().endsWith('.html')) fail('development.entry must reference an HTML file or a loopback HTTP URL.');
  }
  return { manifest, development: { entry } };
}

function validateWindow(manifest) {
  if (!Object.hasOwn(manifest, 'window')) return;
  if (manifest.manifestVersion === 1 || !manifest.entry) fail('window requires a v2/v3 UI entry.');
  const options = manifest.window;
  fields(options, ['frame', 'width', 'height', 'minWidth', 'minHeight', 'maxWidth', 'maxHeight', 'resizable', 'maximizable', 'transparent', 'shadow', 'position',
    ...(manifest.manifestVersion === 3 ? ['openMode', 'closeBehavior', 'backdrop', 'shape', 'opacity'] : [])], 'window');
  for (const [key, values] of Object.entries({openMode:['embedded','detached'],closeBehavior:['hideToTray','close'],backdrop:['none','mica','acrylic','blur']})) {
    if (options[key] !== undefined && !values.includes(options[key])) fail('Invalid window.' + key);
  }
  if (options.opacity !== undefined && (!Number.isFinite(options.opacity) || options.opacity < 0 || options.opacity > 1)) fail('Invalid window.opacity');
  if (options.closeBehavior === 'hideToTray' && !manifest.tray) fail('window.closeBehavior requires tray');
  if (options.shape !== undefined) {
    const s = options.shape;
    if (options.frame !== 'custom' || !['rect','ellipse','roundedRect','polygon'].includes(s?.type)
      || (s.unit !== undefined && !['px','ratio'].includes(s.unit))) fail('Invalid window.shape');
    const valid = n => Number.isFinite(n) && n >= 0 && (s.unit === 'ratio' ? n <= 1 : n < 100000);
    if (s.type === 'roundedRect' && !valid(s.radius)) fail('Invalid window.shape radius');
    if (s.type === 'polygon' && (!Array.isArray(s.points) || s.points.length < 3 || s.points.length > 512 ||
      s.points.some(p => !valid(p?.x) || !valid(p?.y)))) fail('Invalid window.shape points');
  }
  if (options.frame !== undefined && !['host', 'custom'].includes(options.frame)) fail('window.frame must be host or custom.');
  if (options.position !== undefined && !['center', 'remember'].includes(options.position)) fail('window.position must be center or remember.');
  for (const field of ['resizable', 'maximizable', 'transparent', 'shadow']) {
    if (options[field] !== undefined && typeof options[field] !== 'boolean') fail(`window.${field} must be boolean.`);
  }
  for (const field of ['width', 'height', 'minWidth', 'minHeight', 'maxWidth', 'maxHeight']) {
    if (options[field] !== undefined && (typeof options[field] !== 'number' || !Number.isFinite(options[field]) || options[field] < 64 || options[field] > 8192)) fail(`window.${field} must be a finite number from 64 to 8192.`);
  }
  const custom = options.frame === 'custom';
  for (const [size, minimum, maximum, hostMinimum] of [['width', 'minWidth', 'maxWidth', 520], ['height', 'minHeight', 'maxHeight', 380]]) {
    const lower = options[minimum] ?? (custom ? 64 : hostMinimum);
    const upper = options[maximum] ?? 8192;
    if (!custom && lower < hostMinimum) fail(`window.${minimum} must be at least ${hostMinimum} with the host frame.`);
    if (lower > upper) fail(`window.${minimum} must not exceed window.${maximum}.`);
    if (options[size] !== undefined && (options[size] < lower || options[size] > upper)) fail(`window.${size} must be within its minimum and maximum.`);
  }
}

export function validateManifest(manifest, fileNames, hostVersion = HOST_VERSION) {
  const v3 = manifest?.manifestVersion === 3;
  fields(manifest, ['manifestVersion', 'id', 'version', 'name', 'description', 'publisher', 'engines', 'entry', 'icon', 'contributes', 'permissions', 'data', 'window', ...(v3 ? ['backend', 'lifecycle', 'capabilities', 'resources', 'tray'] : [])], 'manifest');
  if (![1, 2, 3].includes(manifest.manifestVersion)) fail('manifestVersion must be 1, 2 or 3.');
  if (typeof manifest.id !== 'string' || manifest.id.length < 5 || manifest.id.length > 128 || !/^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/.test(manifest.id) || reserved.test(manifest.id)) fail('Plugin id must be a lower-case reverse-domain id.');
  if (typeof manifest.version !== 'string' || !semver.valid(manifest.version, { loose: false }) || manifest.version.startsWith('v') || manifest.version.length > 64) fail('version must be strict SemVer.');
  text(manifest.name, 64, 'name', 1);
  if (manifest.description !== undefined) text(manifest.description, 240, 'description');
  if (manifest.publisher !== undefined) text(manifest.publisher, 80, 'publisher');
  fields(manifest.engines, v3 ? ['qtools', 'node'] : ['qtools'], 'engines');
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
  if (!v3 || manifest.entry) {
    packagePath(manifest.entry);
    if (!manifest.entry.toLowerCase().endsWith('.html') || !fileNames.has(manifest.entry)) fail('entry must reference an existing package HTML file.');
  }
  if (v3) {
    if (manifest.entry !== undefined && typeof manifest.entry !== 'string') fail('entry must be a string.');
    if (manifest.backend !== undefined) {
      packagePath(manifest.backend);
      if (!/\.(?:mjs|cjs|js)$/.test(manifest.backend) || !fileNames.has(manifest.backend)) fail('backend must reference an existing .mjs, .cjs or .js package file.');
    }
    if (!manifest.entry && !manifest.backend) fail('Declare a UI entry or a Node backend.');
    if (manifest.lifecycle !== undefined && !['on-demand', 'persistent'].includes(manifest.lifecycle)) fail('lifecycle must be on-demand or persistent.');
    if (manifest.lifecycle === 'persistent' && !manifest.backend) fail('persistent lifecycle requires a backend.');
    if (manifest.engines.node !== undefined) {
      text(manifest.engines.node, 128, 'engines.node', 1);
      const nodeRequirement = manifest.engines.node.split(',').map(term => term.trim()).join(' ');
      if (!semver.validRange(nodeRequirement) || !semver.satisfies(NODE_VERSION, nodeRequirement)) fail('engines.node must support the bundled Node 24 runtime.');
    }
    if (manifest.resources !== undefined) {
      if (!Array.isArray(manifest.resources) || manifest.resources.length > 64) fail('resources must contain up to 64 package paths.');
      unique(manifest.resources, 'resources');
      for (const resource of manifest.resources) packagePath(resource);
    }
    const capabilities = manifest.capabilities ?? [];
    if (!Array.isArray(capabilities) || capabilities.length > 128) fail('Declare up to 128 capabilities.');
    unique(capabilities.map(capability => capability?.id), 'capabilities');
    for (const capability of capabilities) {
      fields(capability, ['id', 'reason'], 'capability');
      if (typeof capability.id !== 'string' || !/^[a-zA-Z][a-zA-Z0-9._-]{0,95}$/.test(capability.id)) fail('Invalid capability id.');
      text(capability.reason, 200, `capability ${capability.id} reason`, 1);
    }
  }
  validateWindow(manifest);
  if (manifest.icon !== undefined && !fileNames.has(packagePath(manifest.icon))) fail('icon file is missing.');
  fields(manifest.contributes, ['commands', ...(v3 ? ['searchProviders'] : [])], 'contributes');
  const commands = manifest.contributes.commands;
  if (!Array.isArray(commands) || (!v3 && !commands.length) || commands.length > 32) fail(v3 ? 'Declare 0–32 commands.' : 'Declare 1–32 commands.');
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
    if (manifest.manifestVersion === 1) fail('data requires manifest v2 or v3.');
    fields(manifest.data, ['version', 'compatibleVersions'], 'data');
    const validVersion = version => Number.isInteger(version) && version > 0 && version <= 2147483647;
    if (!validVersion(manifest.data.version)) fail('data.version must be a positive 32-bit integer.');
    const compatible = manifest.data.compatibleVersions ?? [];
    if (!Array.isArray(compatible) || compatible.length > 32 || !compatible.every(validVersion)) fail('data.compatibleVersions must contain up to 32 positive 32-bit integers.');
    unique(compatible, 'data.compatibleVersions');
  }
  if (manifest.tray !== undefined) {
    const t = manifest.tray;
    fields(t, ['icon','tooltip','click','doubleClick','menu'], 'tray');
    if (t.icon !== undefined && !fileNames.has(packagePath(t.icon))) fail('Missing tray icon');
    if (t.tooltip !== undefined) text(t.tooltip, 128, 'tray tooltip', 1);
    if (t.menu !== undefined && (!Array.isArray(t.menu) || t.menu.length > 64)) fail('Invalid tray menu');
    const ids = new Set();
    const items = (t.menu ?? []).flatMap(item => {
      if (item?.type !== 'submenu') return [item];
      if (!Array.isArray(item.items) || !item.items.length || item.items.some(i => i?.type === 'submenu')) fail('Invalid tray submenu');
      return [item, ...item.items];
    });
    if (items.length > 64) fail('Too many tray menu items');
    for (const item of items) {
      if (item?.type === 'separator') continue;
      text(item?.id,64,'tray item id',1); text(item.label,128,'tray label',1);
      if (ids.has(item.id)) fail('Duplicate tray item id');
      ids.add(item.id);
    }
    for (const a of [t.click,t.doubleClick,...items.filter(i => i?.type !== 'submenu')]) {
      if (a === undefined || a?.type === 'separator' || a?.type === 'event') continue;
      if (!['show','command'].includes(a?.type) || !commands.some(c => c.id === a.commandId && (a.type !== 'show' || (c.mode ?? 'view') === 'view'))) fail('Invalid tray command');
    }
  }
  unique(commands.map(command => command?.id), 'commands');
  for (const command of commands) {
    fields(command, ['id', 'title', 'description', 'keywords', 'accepts', ...(v3 ? ['mode', 'openMode', 'internal'] : [])], 'command');
    if (command.internal !== undefined && (typeof command.internal !== 'boolean' || (command.internal && (command.openMode !== 'detached' || (command.mode ?? 'view') !== 'view' || command.accepts !== undefined)))) fail('Internal windows require detached view without accepts');
    if (command.openMode !== undefined && (!['embedded','detached'].includes(command.openMode) || (command.mode ?? 'view') !== 'view')) fail('Invalid command openMode');
    if (command.mode !== undefined) {
      if (!['view', 'action', 'background'].includes(command.mode)) fail('Invalid command mode.');
      if (command.mode !== 'view' && !manifest.backend) fail('Action and background commands require a Node backend.');
    }
    if (typeof command.id !== 'string' || command.id.length > 48 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(command.id)) fail('Invalid command id.');
    text(command.title, 64, 'command title', 1);
    if (command.description !== undefined) text(command.description, 160, 'command description');
    if (!Array.isArray(command.keywords) || !command.keywords.length || command.keywords.length > 24) fail('Declare 1–24 keywords.');
    command.keywords.forEach(keyword => text(keyword, 48, 'keyword', 1));
    if (command.accepts !== undefined) {
      fields(command.accepts, ['textMimeTypes', 'fileExtensions', 'image', ...(manifest.manifestVersion >= 2 ? ['directory', 'multiple', 'maxItems', 'patterns'] : [])], 'accepts');
      const accepts = command.accepts;
      const mimes = accepts.textMimeTypes === undefined ? [] : accepts.textMimeTypes;
      const extensions = accepts.fileExtensions === undefined ? [] : accepts.fileExtensions;
      if (!Array.isArray(mimes) || mimes.length > 16 || mimes.some(mime => typeof mime !== 'string' || mime.length > 96 || !/^[a-zA-Z0-9!#$&^_.+-]+\/(?:[a-zA-Z0-9!#$&^_.+-]+|\*)$/.test(mime))) fail('Invalid accepted text MIME types.');
      if (!Array.isArray(extensions) || extensions.length > 24 || extensions.some(extension => typeof extension !== 'string' || extension.length > 16 || !(extension === '*' && manifest.manifestVersion >= 2) && !/^\.[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(extension))) fail('Invalid accepted file extensions.');
      unique(mimes, 'textMimeTypes'); unique(extensions, 'fileExtensions');
      if (accepts.image !== undefined && typeof accepts.image !== 'boolean') fail('accepts.image must be boolean.');
      if (manifest.manifestVersion === 1 && (accepts.image || extensions.length || ['directory', 'multiple', 'maxItems', 'patterns'].some(field => Object.hasOwn(accepts, field)))) fail('v1 supports text context only.');
      if (accepts.directory !== undefined && typeof accepts.directory !== 'boolean') fail('accepts.directory must be boolean.');
      if (accepts.multiple !== undefined && typeof accepts.multiple !== 'boolean') fail('accepts.multiple must be boolean.');
      if (accepts.maxItems !== undefined && (!Number.isInteger(accepts.maxItems) || accepts.maxItems < 1 || accepts.maxItems > 64 || accepts.maxItems > 1 && accepts.multiple !== true)) {
        fail('accepts.maxItems must be 1–64; values above 1 require multiple: true.');
      }
      if (accepts.patterns !== undefined) validatePatterns(accepts.patterns, 'accepts.patterns');
    }
  }
  const searchProviders = manifest.contributes.searchProviders === undefined ? [] : manifest.contributes.searchProviders;
  if (!Array.isArray(searchProviders) || searchProviders.length > 8) fail('Declare up to 8 dynamic search providers.');
  if (searchProviders.length && (!v3 || !manifest.backend || manifest.lifecycle !== 'persistent')) {
    fail('Dynamic search providers require a persistent v3 Node backend.');
  }
  unique(searchProviders.map(provider => provider?.id), 'searchProviders');
  for (const provider of searchProviders) {
    fields(provider, ['id', 'title', 'keywords', 'patterns'], 'searchProvider');
    if (typeof provider.id !== 'string' || provider.id.length > 48 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(provider.id)) fail('Invalid search provider id.');
    text(provider.title, 64, 'search provider title', 1);
    const keywords = provider.keywords === undefined ? [] : provider.keywords;
    const patterns = provider.patterns === undefined ? [] : provider.patterns;
    if (!Array.isArray(keywords) || keywords.length > 8 || !Array.isArray(patterns) || patterns.length > 8 || (!keywords.length && !patterns.length)) {
      fail('Declare 1–8 search provider keywords or patterns.');
    }
    keywords.forEach(keyword => {
      text(keyword, 32, 'search provider keyword', 1);
      if (/\s/.test(keyword)) fail('Search provider keywords cannot contain whitespace.');
    });
    unique(keywords, `search provider ${provider.id} keywords`);
    if (patterns.length) validatePatterns(patterns, `search provider ${provider.id} patterns`);
  }
  return manifest;
}

async function walk(directory, prefix = '', { dependency = false } = {}) {
  const result = [];
  for (const item of (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    if (dependency && ['node_modules', '.git'].includes(item.name)) continue;
    const relative = prefix ? `${prefix}/${item.name}` : item.name;
    const fullPath = path.join(directory, item.name);
    const metadata = await fs.lstat(fullPath);
    if (item.isSymbolicLink() || metadata.isSymbolicLink()) fail(`Symbolic links are not allowed: ${relative}.`);
    packagePath(relative);
    if (item.isDirectory()) result.push(...await walk(fullPath, relative, { dependency }));
    else if (item.isFile()) {
      if (metadata.size > LIMITS.file) fail(`Package file exceeds 256 MiB: ${relative}.`);
      result.push({ path: relative, data: await fs.readFile(fullPath) });
    } else fail(`Unsupported filesystem item: ${relative}.`);
  }
  return result;
}

async function productionDependencies(root) {
  const packageFile = path.join(root, 'package.json');
  const project = JSON.parse(await fs.readFile(packageFile, 'utf8').catch(error => { if (error.code === 'ENOENT') return '{}'; throw error; }));
  const files = [];
  const included = new Set();
  const resolveDependency = async (from, name) => {
    if (!/^(?:@[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9._-]+$/.test(name)) fail(`Invalid dependency name: ${name}.`);
    let directory = from;
    while (true) {
      const candidate = path.join(directory, 'node_modules', ...name.split('/'));
      if (await fs.stat(path.join(candidate, 'package.json')).then(item => item.isFile()).catch(() => false)) return fs.realpath(candidate);
      const parent = path.dirname(directory);
      if (directory === parent) return null;
      directory = parent;
    }
  };
  const add = async (from, name, destination, optional, ancestors = new Set()) => {
    const source = await resolveDependency(from, name);
    if (!source) { if (optional) return; fail(`Production dependency ${name} is missing. Run npm ci on the build machine before packing.`); }
    if (ancestors.has(source)) return;
    const key = `${source}\0${destination}`;
    if (included.has(key)) return;
    included.add(key);
    const metadata = JSON.parse(await fs.readFile(path.join(source, 'package.json'), 'utf8'));
    // A workspace package link is materialized as ordinary archive files. Links
    // inside packages remain rejected, so installations need no symlink support.
    files.push(...await walk(source, destination, { dependency: true }));
    const nextAncestors = new Set([...ancestors, source]);
    const optionalNames = new Set(Object.keys(metadata.optionalDependencies ?? {}));
    for (const dependency of Object.keys({ ...metadata.dependencies, ...metadata.optionalDependencies }).sort()) {
      await add(source, dependency, `${destination}/node_modules/${dependency}`, optionalNames.has(dependency), nextAncestors);
    }
  };
  const optionalNames = new Set(Object.keys(project.optionalDependencies ?? {}));
  for (const name of Object.keys({ ...project.dependencies, ...project.optionalDependencies }).sort()) await add(root, name, `node_modules/${name}`, optionalNames.has(name));
  return files;
}

export async function build(root, { onOutput } = {}) {
  const projectPackage = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8').catch(error => { if (error.code === 'ENOENT') return '{}'; throw error; }));
  // An explicit build command owns its output. Do not replace a framework build
  // with the legacy static-file copier or recursively invoke this CLI.
  const command = projectPackage.qtools?.build;
  if (command !== undefined) {
    if (typeof command !== 'string' || !command.trim()) fail('package.json qtools.build must be a command string.');
    const child = spawn(command, { cwd: root, stdio: onOutput ? ['ignore', 'pipe', 'pipe'] : 'inherit', shell: true, windowsHide: true });
    if (onOutput) for (const stream of [child.stdout, child.stderr]) stream?.on('data', chunk => onOutput(chunk.toString()));
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', value => resolve(value)); });
    if (code !== 0) fail(`Plugin build failed with exit code ${code}.`);
    return true;
  }
  // Framework projects opt out of the legacy copier simply by owning a build
  // script. They can point qtools.build at that script to run it automatically.
  if (projectPackage.scripts?.build && !/qtools-plugin(?:\.mjs)?["']?\s+build|bin[\\/]qtools-plugin\.mjs["']?\s+build/.test(projectPackage.scripts.build)) return false;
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

export async function readProject(root, { hostVersion = HOST_VERSION, buildSource = true, onBuildOutput } = {}) {
  root = path.resolve(root);
  for (const relative of ['manifest.json', 'README.md']) {
    const metadata = await fs.lstat(path.join(root, relative)).catch(error => { if (error.code === 'ENOENT' && relative === 'README.md') return null; throw error; });
    if (metadata?.isSymbolicLink() || metadata && !metadata.isFile()) fail(`${relative} must be a real file, not a symbolic link.`);
  }
  const sourceManifestData = await fs.readFile(path.join(root, 'manifest.json'));
  if (sourceManifestData.length > LIMITS.manifest) fail('manifest.json exceeds 128 KiB.');
  let sourceManifest;
  try { sourceManifest = JSON.parse(sourceManifestData.toString('utf8')); } catch { fail('manifest.json is not valid UTF-8 JSON.'); }
  const { manifest, development } = splitSourceManifest(sourceManifest);
  if (buildSource) await build(root, { onOutput: onBuildOutput });
  const manifestData = development ? Buffer.from(JSON.stringify(manifest, null, 2) + '\n') : sourceManifestData;
  const files = [{ path: 'manifest.json', data: manifestData }];
  const readme = await fs.readFile(path.join(root, 'README.md')).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (readme) files.push({ path: 'README.md', data: readme });
  const addPath = async relative => {
    packagePath(relative);
    let fullPath = root;
    for (const part of relative.split('/')) {
      fullPath = path.join(fullPath, part);
      if ((await fs.lstat(fullPath)).isSymbolicLink()) fail(`Symbolic links are not allowed: ${relative}.`);
    }
    const metadata = await fs.lstat(fullPath);
    if (metadata.isDirectory()) files.push(...await walk(fullPath, relative));
    else if (metadata.isFile()) files.push({ path: relative, data: await fs.readFile(fullPath) });
    else fail(`Unsupported package resource: ${relative}.`);
  };
  const includes = new Set();
  if (await fs.stat(path.join(root, 'dist')).then(item => item.isDirectory()).catch(() => false)) includes.add('dist');
  if (manifest.manifestVersion === 3) {
    if (manifest.backend) includes.add(manifest.backend.split('/')[0]);
    for (const resource of manifest.resources ?? []) includes.add(resource);
    for (const filename of ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'LICENSE', 'NOTICE']) {
      if (await fs.stat(path.join(root, filename)).then(item => item.isFile()).catch(() => false)) includes.add(filename);
    }
  }
  for (const relative of includes) if (![...includes].some(other => other !== relative && relative.startsWith(`${other}/`))) await addPath(relative);
  if (manifest.manifestVersion === 3 && manifest.backend) files.push(...await productionDependencies(root));
  if (manifest.icon && !manifest.icon.startsWith('dist/')) {
    packagePath(manifest.icon);
    let current = root;
    for (const component of manifest.icon.split('/')) { current = path.join(current, component); if ((await fs.lstat(current)).isSymbolicLink()) fail('Icon path cannot contain symbolic links.'); }
    if (!files.some(file => file.path === manifest.icon)) files.push({ path: manifest.icon, data: await fs.readFile(current) });
  }
  validateFiles(files);
  validateManifest(manifest, new Set(files.map(file => file.path)), hostVersion);
  // Validate local static references; remote scripts/styles bypass reproducible
  // packaging and are blocked by the host, so report them during development.
  for (const file of files.filter(file => /\.html$/i.test(file.path) && !file.path.startsWith('node_modules/'))) {
    const html = file.data.toString('utf8');
    for (const match of html.matchAll(/(?:src|href)\s*=\s*["']([^"']+)["']/gi)) {
      const reference = match[1];
      if (/^(?:https?:|\/\/|javascript:|file:)/i.test(reference)) fail(`External or unsafe reference in ${file.path}: ${reference}.`);
      if (/^(?:data:|#)/i.test(reference)) continue;
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file.path), reference.split(/[?#]/)[0]));
      if (!files.some(item => item.path === resolved)) fail(`Missing local resource ${resolved} referenced by ${file.path}.`);
    }
  }
  return { root, manifest, development, files: files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0), unpackedBytes: files.reduce((sum, file) => sum + file.data.length, 0) };
}

function validateFiles(files) {
  if (!files.length || files.length > LIMITS.files) fail('Package must contain 1–32768 files.');
  const seen = new Set(); let total = 0;
  for (const file of files) {
    packagePath(file.path);
    const folded = file.path.toLowerCase();
    if (seen.has(folded)) fail(`Duplicate/case-conflicting package path: ${file.path}.`);
    seen.add(folded);
    if (file.data.length > LIMITS.file) fail(`Package file exceeds 256 MiB: ${file.path}.`);
    total += file.data.length;
    if (total > LIMITS.unpacked) fail('Unpacked package exceeds 1 GiB.');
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
  if (result.length > LIMITS.package) fail('Compressed package exceeds 256 MiB.');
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
    total += size; if (total > LIMITS.unpacked) fail('Unpacked package exceeds 1 GiB.');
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
  const project = await readProject(root, { ...options, buildSource: options.buildSource ?? true }); const archive = createZip(project.files);
  validateArchive(archive, options.hostVersion || HOST_VERSION);
  const output = path.resolve(options.output || path.join(root, `${project.manifest.id}-${project.manifest.version}.qplugin`));
  if (!output.endsWith('.qplugin')) fail('Output file must use .qplugin extension.');
  const temp = `${output}.tmp-${crypto.randomBytes(8).toString('hex')}`;
  await fs.mkdir(path.dirname(output), { recursive: true });
  try { await fs.writeFile(temp, archive, { flag: 'wx' }); await fs.rename(temp, output); }
  finally { await fs.rm(temp, { force: true }); }
  return { ...project, output, bytes: archive.length, packageHash: crypto.createHash('sha256').update(archive).digest('hex') };
}
