import { qtools } from '@qtools/plugin-sdk/node';
import { mkdir, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { createWorkbench, echoText, runNodeChild } from './operations.mjs';

const workbench = createWorkbench(qtools.runtime.dataPath);

qtools.backend.handle('runtime', () => ({
  ...qtools.runtime,
  platform: process.platform,
  arch: process.arch,
  pid: process.pid,
  uptimeSeconds: Math.round(process.uptime()),
  invocation: qtools.activation?.invocation,
}));
qtools.backend.handle('echo', ({ text } = {}) => echoText(text));
qtools.backend.handle('file.roundtrip', ({ text } = {}) => workbench.roundtrip(text));
qtools.backend.handle('file.stream', () => workbench.writeSample(8));
qtools.backend.handle('child', () => runNodeChild());
qtools.backend.handle('storage.read', async () => ({
  source: 'Node backend → host storage',
  value: await qtools.storage.get('workbench.text'),
}));
qtools.lifecycle.onStop(async () => {
  await mkdir(qtools.runtime.dataPath, { recursive: true });
  await appendFile(path.join(qtools.runtime.dataPath, 'lifecycle.log'), `${new Date().toISOString()} stopped\n`);
});
