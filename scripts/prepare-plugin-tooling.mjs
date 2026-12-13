import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// Ship the same CLI used by plugin developers with its production dependencies.
// Workspace dependencies are links in node_modules; copying their package files
// materializes them so installed and portable hosts work outside this checkout.
const workspace = fileURLToPath(new URL('../', import.meta.url));
const vendor = path.join(workspace, 'src-tauri', 'vendor');
const destination = path.join(vendor, 'qtools-plugin');
const staging = path.join(vendor, `.qtools-plugin-${process.pid}`);
const source = path.join(workspace, 'tools', 'qtools-plugin');

async function removeGenerated(directory) {
  if (path.dirname(path.resolve(directory)) !== path.resolve(vendor)
      || !/^\.?qtools-plugin(?:-\d+)?$/.test(path.basename(directory))) {
    throw new Error(`Refusing to remove a directory outside generated plugin tooling: ${directory}`);
  }
  await fs.rm(directory, { recursive: true, force: true });
}

async function dependencyRoot(name, parent) {
  const require = createRequire(path.join(parent, 'package.json'));
  // Read the package directly: a dependency may expose only ESM import entries
  // and deliberately omit package.json from its public exports.
  for (const modules of require.resolve.paths(name) || []) {
    const directory = path.join(modules, name);
    const metadata = await fs.readFile(path.join(directory, 'package.json'), 'utf8')
      .then(JSON.parse).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
    if (metadata?.name === name) return await fs.realpath(directory);
  }
  throw new Error(`Cannot locate package ${name} used by ${parent}`);
}

async function copyPackage(from, to) {
  const metadata = JSON.parse(await fs.readFile(path.join(from, 'package.json'), 'utf8'));
  if (!Array.isArray(metadata.files)) throw new Error(`Package ${metadata.name} must declare its distributable files.`);
  await fs.mkdir(to, { recursive: true });
  const files = new Set(['package.json', ...metadata.files]);
  // npm always includes package documentation and license files as well.
  for (const entry of await fs.readdir(from)) {
    if (/^(?:readme|licen[sc]e|copying)(?:\..*)?$/i.test(entry)) files.add(entry);
  }
  for (const relative of files) {
    if (typeof relative !== 'string' || path.isAbsolute(relative)
        || relative.split(/[\\/]/).some(part => part === '..') || /[*?!]/.test(relative)) {
      throw new Error(`Unsupported package file in ${metadata.name}: ${relative}`);
    }
    // Published dependencies can retain stale optional entries in `files`;
    // npm ignores those while packing as well.
    if (!await fs.stat(path.join(from, relative)).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    })) continue;
    const target = path.join(to, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.cp(path.join(from, relative), target, { recursive: true, dereference: true });
  }
  for (const dependency of Object.keys(metadata.dependencies || {}).sort()) {
    await copyPackage(await dependencyRoot(dependency, from), path.join(to, 'node_modules', dependency));
  }
  return metadata;
}

await fs.mkdir(vendor, { recursive: true });
await removeGenerated(staging);
try {
  const metadata = await copyPackage(source, staging);
  await removeGenerated(destination);
  await fs.rename(staging, destination);
  console.log(`Qtools plugin CLI ${metadata.version} and production dependencies prepared.`);
} finally {
  await removeGenerated(staging);
}
