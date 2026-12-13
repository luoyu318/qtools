import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pack } from './lib.mjs';
import { SessionClient, safeDescriptor, findSessionDescriptor } from './session-client.mjs';

const IGNORED = new Set(['.git', '.qtools', 'node_modules', 'dist']);
async function fingerprintTree(root) {
  const hash = crypto.createHash('sha256');
  async function visit(directory, relative = '') {
    let entries = await fs.readdir(directory, { withFileTypes: true });
    entries = entries.filter(entry => !IGNORED.has(entry.name) && !entry.name.endsWith('.qplugin')).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) { hash.update(`d:${childRelative}\0`); await visit(full, childRelative); }
      else if (entry.isFile()) { hash.update(`f:${childRelative}\0`); hash.update(await fs.readFile(full)); }
    }
  }
  await visit(root); return hash.digest('hex');
}

function buildId() { return `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`; }
function stderr(log, message) { (log || console.error)(`[qtools-plugin] ${message}`); }
function projectIdentity(result) {
  return {
    ...(typeof result.pluginId === 'string' ? { pluginId: result.pluginId } : {}),
    ...(typeof result.sourcePluginId === 'string' ? { sourcePluginId: result.sourcePluginId } : {}),
  };
}

export async function startHost(root) {
  root = path.resolve(root);
  const descriptor = await findSessionDescriptor({ projectRoot: root });
  if (!descriptor) throw new Error('No active Qtools developer session. Import this directory in the running Qtools Developer Center and click Run first.');
  const client = await SessionClient.fromDescriptor(descriptor);
  await client.connect();
  return { descriptor, client };
}

export async function createHostWatcher(root, { watch = true, json = false, onResult = () => {}, log = console.error, connection, packProject = pack, watchIntervalMs = 650 } = {}) {
  root = path.resolve(root);
  const host = connection || await startHost(root);
  const sourceMode = host.descriptor.capabilities?.includes('load-source') === true;
  let generation = 0;
  let currentFingerprint = '';
  let failedFingerprint = '';
  let buildingFingerprint = '';
  let building = false;
  let pending = false;
  let closed = false;
  let interval = null;
  let unsubscribeClose;
  let checking = false;
  let closing;
  let resolveClosed;
  const closedPromise = new Promise(resolve => { resolveClosed = resolve; });
  const close = ({ stopHost = false } = {}) => {
    if (closed) return closing || Promise.resolve();
    closed = true;
    if (interval) clearInterval(interval);
    unsubscribeClose?.();
    closing = (async () => {
      try { if (stopHost) await host.client.request('stop', {}); }
      finally {
        try { await host.client.close(); }
        finally { resolveClosed(); }
      }
    })();
    return closing;
  };
  unsubscribeClose = host.client.onClose?.(() => {
    stderr(log, 'Developer host session closed; stopping source watcher.');
    void close().catch(error => stderr(log, `Unable to close developer session: ${error.message}`));
  });
  const emit = value => onResult(value);
  const buildAndLoad = async () => {
    if (closed) return;
    if (building) { pending = true; return; }
    building = true;
    try {
      if (sourceMode) {
        const result = await host.client.request('load-source', { projectRoot: root });
        if (closed) return;
        generation = Number(result.generation || generation + 1);
        emit({ type: 'host', event: 'project.loaded', generation, state: result.state || 'project.loaded', descriptor: safeDescriptor(host.descriptor), ...projectIdentity(result), manifest: result.manifest, capabilities: result.capabilities });
        stderr(log, `project.loaded generation=${generation} source=${root}`);
        return;
      }
      const nextGeneration = generation + 1;
      const sourceFingerprint = await fingerprintTree(root);
      if (closed) return;
      buildingFingerprint = sourceFingerprint;
      const output = path.join(root, '.qtools', 'dev', 'artifacts', `${String(nextGeneration).padStart(8, '0')}-${crypto.randomBytes(4).toString('hex')}.qplugin`);
      await fs.mkdir(path.dirname(output), { recursive: true });
      const packaged = await packProject(root, { output, buildSource: true, onBuildOutput: chunk => stderr(log, chunk.replace(/\s+$/, '')) });
      if (closed) return;
      const result = await host.client.request('load', { packagePath: packaged.output, packageHash: packaged.packageHash, buildId: buildId() });
      if (closed) return;
      generation = Number(result.generation || nextGeneration);
      currentFingerprint = sourceFingerprint;
      failedFingerprint = '';
      emit({ type: 'host', event: 'project.loaded', generation, state: 'project.loaded', descriptor: safeDescriptor(host.descriptor), ...projectIdentity(result), manifest: result.manifest, capabilities: result.capabilities });
      stderr(log, `project.loaded generation=${generation}`);
    } catch (error) {
      if (closed) return;
      // A developer may already have saved a fix while this attempt was
      // failing. Only suppress retries for the source this build observed.
      failedFingerprint = buildingFingerprint || await fingerprintTree(root).catch(() => '');
      emit({ type: 'build.failed', event: 'build.failed', code: error.code || 'BUILD_FAILED', message: error.message, generation });
      stderr(log, `build failed: ${error.message}`);
      await host.client.request('log', { source: 'build', level: 'error', message: error.message }).catch(() => {});
    } finally {
      building = false; buildingFingerprint = '';
      if (pending) { pending = false; void buildAndLoad(); }
    }
  };
  await buildAndLoad();
  interval = watch && !closed ? setInterval(async () => {
    if (closed || checking) return;
    checking = true;
    try {
      if (sourceMode) {
        const result = await host.client.request('status');
        if (closed || Number(result.generation) === generation) return;
        generation = Number(result.generation || generation);
        emit({ type: 'host', event: 'project.loaded', generation, state: result.state || 'project.loaded', descriptor: safeDescriptor(host.descriptor), ...projectIdentity(result), manifest: result.manifest, capabilities: result.capabilities });
        return;
      }
      const next = await fingerprintTree(root);
      // Restoring exactly the last successful source after a build error must
      // rebuild as well, so diagnostics clear and the working view reopens.
      if ((next !== currentFingerprint || failedFingerprint) && next !== failedFingerprint) {
        if (building) { if (next !== buildingFingerprint) pending = true; }
        else await buildAndLoad();
      }
    } catch (error) { if (!closed) { emit({ type: 'build.failed', event: 'build.failed', code: error.code || 'BUILD_FAILED', message: error.message, generation }); stderr(log, `watch failed: ${error.message}`); } }
    finally { checking = false; }
  }, watchIntervalMs) : null;
  return { ...host, generation: () => generation, close, closed: closedPromise, build: buildAndLoad };
}

export async function runHostDev(root, options = {}) {
  const watch = options.watch !== false && !options.once;
  const watcher = await createHostWatcher(root, { ...options, watch });
  if (!watch) { await watcher.close(); return watcher; }
  const stop = () => { void watcher.close({ stopHost: true }).catch(error => stderr(options.log, `Unable to close developer session: ${error.message}`)); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try { await watcher.closed; return watcher; }
  finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
}
