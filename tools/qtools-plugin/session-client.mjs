import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';

const POLL_MS = 100;
const DESCRIPTOR_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_FRAME_BYTES = 48 * 1024 * 1024;
const MAX_REQUEST_FRAME_BYTES = 1024 * 1024;

function developerRoot() {
  const base = process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || path.join(process.env.HOME || process.cwd(), '.local', 'state');
  return path.join(base, 'Qtools', 'developer');
}

async function readJson(file) { return JSON.parse(await fs.readFile(file, 'utf8')); }
export function sessionDescriptorPath(projectRoot) { return path.join(path.resolve(projectRoot), '.qtools', 'dev', 'session.json'); }
function processExists(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

export async function findSessionDescriptor({ projectRoot, sessionId } = {}) {
  const candidates = [];
  const expectedRoot = projectRoot ? await canonicalPath(projectRoot) : null;
  if (projectRoot) candidates.push(sessionDescriptorPath(projectRoot));
  if (sessionId) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) throw new Error('Invalid developer session ID.');
    candidates.push(path.join(developerRoot(), 'sessions', `${sessionId}.json`));
  }
  for (const candidate of candidates) {
    try {
      const metadata = await fs.lstat(candidate);
      if (metadata.isSymbolicLink() || !metadata.isFile()) continue;
      const descriptor = await readJson(candidate);
      if (!descriptor || descriptor.protocolVersion !== 1 || typeof descriptor.pipe !== 'string' || !/^dev-[a-f0-9]{24}$/i.test(descriptor.sessionId || '') || !Number.isSafeInteger(descriptor.pid) || descriptor.pid < 1 || !Number.isSafeInteger(descriptor.processStartTime) || descriptor.processStartTime < 1 || !descriptor.projectRoot || !path.isAbsolute(descriptor.projectRoot)) continue;
      if (sessionId && descriptor.sessionId !== sessionId) continue;
      if (projectRoot && !samePath(await canonicalPath(descriptor.projectRoot || ''), expectedRoot)) continue;
      if (process.platform === 'win32' && descriptor.pipe.toLowerCase() !== `\\\\.\\pipe\\qtools-dev-${descriptor.sessionId}`.toLowerCase()) continue;
      if (process.platform !== 'win32' && !path.isAbsolute(descriptor.pipe)) continue;
      if (!processExists(descriptor.pid)) {
        const metadata = await fs.lstat(candidate).catch(() => null);
        if (metadata?.isFile() && !metadata.isSymbolicLink()) await fs.unlink(candidate).catch(() => {});
        continue;
      }
      return { ...descriptor, descriptorPath: candidate };
    } catch (error) {
      // The host publishes this descriptor during startup; a partially written
      // or briefly inaccessible file is retried by the discovery loop.
      if (error instanceof SyntaxError || ['ENOENT', 'EACCES', 'EPERM', 'EINVAL'].includes(error.code)) continue;
      throw error;
    }
  }
  return null;
}

async function canonicalPath(value) {
  if (!value || !path.isAbsolute(value)) throw new Error('Developer project path must be absolute.');
  return path.resolve(await fs.realpath(value));
}
function samePath(left, right) {
  const a = path.resolve(left); const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export async function waitForSessionDescriptor(options = {}) {
  const timeout = options.timeoutMs ?? DESCRIPTOR_TIMEOUT_MS;
  const started = Date.now();
  while (Date.now() - started <= timeout) {
    const descriptor = await findSessionDescriptor(options);
    if (descriptor) return descriptor;
    await new Promise(resolve => setTimeout(resolve, POLL_MS));
  }
  throw new Error(`Developer host session was not discovered within ${timeout} ms.`);
}

function redactedDescriptor(descriptor) {
  const copy = { ...descriptor };
  delete copy.token; delete copy.tokenValue; delete copy.tokenPath; delete copy.descriptorPath;
  return copy;
}

export class SessionClient {
  constructor(descriptor, token) { this.descriptor = descriptor; this.token = token; this.socket = null; this.buffer = ''; this.nextId = 1; this.pending = new Map(); this.events = new Set(); this.closeListeners = new Set(); }
  static async fromDescriptor(descriptor) {
    const trustedProjectsRoot = path.resolve(developerRoot(), 'projects');
    const profileRoot = descriptor.profileRoot;
    if (!profileRoot || !path.isAbsolute(profileRoot)) throw new Error('Developer session descriptor has no absolute profile path.');
    const actualTrustedRoot = await fs.realpath(trustedProjectsRoot);
    const actualProfile = await fs.realpath(profileRoot);
    const relativeProfile = path.relative(actualTrustedRoot, actualProfile);
    if (!relativeProfile || relativeProfile === '..' || relativeProfile.startsWith(`..${path.sep}`) || path.isAbsolute(relativeProfile) || relativeProfile.includes(path.sep)) throw new Error('Developer session profile is outside the Qtools developer project profiles.');
    if (path.basename(path.resolve(profileRoot)) !== projectKey(descriptor.projectRoot || '')) throw new Error('Developer session profile does not match its project path.');
    const tokenPath = descriptor.tokenPath;
    if (!tokenPath || !path.isAbsolute(tokenPath)) throw new Error('Developer session descriptor has no absolute token path.');
    if (!samePath(path.resolve(tokenPath), path.resolve(profileRoot, 'token.txt'))) throw new Error('Developer session token path does not match its profile.');
    const relativeToken = path.relative(path.resolve(profileRoot), path.resolve(tokenPath));
    if (!relativeToken || relativeToken === '..' || relativeToken.startsWith(`..${path.sep}`) || path.isAbsolute(relativeToken)) throw new Error('Developer session token path is outside its profile.');
    const [profileMetadata, tokenMetadata, actualToken] = await Promise.all([
      fs.lstat(profileRoot), fs.lstat(tokenPath), fs.realpath(tokenPath),
    ]);
    if (profileMetadata.isSymbolicLink() || !profileMetadata.isDirectory() || tokenMetadata.isSymbolicLink() || !tokenMetadata.isFile()) throw new Error('Developer session profile or token is not a regular local file.');
    if (!samePath(actualProfile, profileRoot) || !samePath(actualToken, tokenPath)) throw new Error('Developer session profile contains a redirected token path.');
    if (!/^dev-[a-f0-9]{24}$/i.test(descriptor.sessionId || '')) throw new Error('Developer session ID is invalid.');
    if (process.platform === 'win32' && descriptor.pipe.toLowerCase() !== `\\\\.\\pipe\\qtools-dev-${descriptor.sessionId}`.toLowerCase()) throw new Error('Developer session endpoint is not bound to its Qtools session ID.');
    if (process.platform !== 'win32' && !samePath(descriptor.pipe, path.join(profileRoot, 'session.sock'))) throw new Error('Developer session endpoint is not bound to its Qtools profile.');
    const token = (await fs.readFile(tokenPath, 'utf8')).trim();
    if (!token || token.length > 512) throw new Error('Developer session token is missing or invalid.');
    return new SessionClient(descriptor, token);
  }
  onEvent(listener) { this.events.add(listener); return () => this.events.delete(listener); }
  onClose(listener) { this.closeListeners.add(listener); return () => this.closeListeners.delete(listener); }
  async connect() {
    if (this.socket) return this;
    const socket = this.socket = await new Promise((resolve, reject) => {
      const target = this.descriptor.pipe.startsWith('tcp://')
        ? (() => { const url = new URL(this.descriptor.pipe); return { host: url.hostname, port: Number(url.port) }; })()
        : { path: this.descriptor.pipe };
      const connection = net.createConnection(target);
      const fail = error => { connection.destroy(); reject(error); };
      connection.once('error', fail);
      connection.once('connect', () => { connection.removeListener('error', fail); resolve(connection); });
      connection.on('data', chunk => this.#onData(chunk));
      connection.on('error', error => {
        for (const pending of this.pending.values()) pending.reject(error);
        this.pending.clear();
      });
      connection.on('close', () => {
        this.socket = null; this.buffer = '';
        for (const pending of this.pending.values()) pending.reject(new Error('Developer host session closed.'));
        this.pending.clear();
        for (const listener of this.closeListeners) listener();
      });
    });
    socket.setEncoding('utf8');
    return this;
  }
  #onData(chunk) {
    this.buffer += chunk;
    if (Buffer.byteLength(this.buffer) > MAX_RESPONSE_FRAME_BYTES && !this.buffer.includes('\n')) { this.socket?.destroy(new Error('Developer session response frame exceeds 48 MiB.')); return; }
    while (true) {
      const index = this.buffer.indexOf('\n'); if (index < 0) return;
      const line = this.buffer.slice(0, index); this.buffer = this.buffer.slice(index + 1); if (!line.trim()) continue;
      if (Buffer.byteLength(line) > MAX_RESPONSE_FRAME_BYTES) { this.socket?.destroy(new Error('Developer session response frame exceeds 48 MiB.')); return; }
      let message; try { message = JSON.parse(line); } catch { continue; }
      if (message.id !== undefined && this.pending.has(message.id)) {
        const pending = this.pending.get(message.id); this.pending.delete(message.id);
        if (message.error) pending.reject(Object.assign(new Error(message.error.message || 'Developer host request failed.'), { code: message.error.code, details: message.error }));
        else pending.resolve(message.result ?? message);
      } else if (message.event || message.method) for (const listener of this.events) listener(message);
    }
  }
  async request(method, params = {}, { timeoutMs = 30_000 } = {}) {
    await this.connect(); const id = this.nextId++; const payload = { jsonrpc: '2.0', id, method, params, auth: this.token };
    const frame = `${JSON.stringify(payload)}\n`;
    if (Buffer.byteLength(frame) > MAX_REQUEST_FRAME_BYTES) throw new Error('Developer session request exceeds 1 MiB.');
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(Object.assign(new Error(`Developer host request timed out: ${method}`), { code: 'SESSION_TIMEOUT' })); }, timeoutMs);
      this.pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
      this.socket.write(frame);
    });
  }
  async close() {
    const socket = this.socket; this.socket = null;
    if (socket && !socket.destroyed) await new Promise(resolve => {
      const timer = setTimeout(() => { socket.destroy(); resolve(); }, 500);
      socket.once('close', () => { clearTimeout(timer); resolve(); });
      socket.end();
    });
    this.token = '';
  }
}

export function safeDescriptor(descriptor) { return redactedDescriptor(descriptor); }
export function descriptorTokenPath(descriptor) { return descriptor.tokenPath; }
export function descriptorRoot(descriptor) { return descriptor.projectRoot; }
export function decodePngScreenshot(result) {
  if (!result || result.mimeType !== 'image/png' || typeof result.data !== 'string' || !result.data || result.data.length > 45 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(result.data) || result.data.length % 4 === 1) {
    throw new Error('Host returned an invalid or oversized PNG screenshot.');
  }
  const bytes = Buffer.from(result.data, 'base64');
  if (bytes.length > 32 * 1024 * 1024 || bytes.toString('base64').replace(/=+$/, '') !== result.data.replace(/=+$/, '') || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    throw new Error('Host returned an invalid or oversized PNG screenshot.');
  }
  return bytes;
}
export function projectKey(root) {
  const canonical = path.resolve(root).replace(/^\\\\\?\\/, '').replaceAll('\\', '/').toLowerCase();
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 24);
}
