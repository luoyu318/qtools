import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createWorkbench, echoText, runNodeChild } from './backend/operations.mjs';

test('Node computes Unicode character/UTF-8 sizes and a real SHA-256 digest', () => {
  const result = echoText('你好🌱');
  assert.equal(result.characters, 3);
  assert.equal(result.utf8Bytes, 10);
  assert.equal(result.sha256, createHash('sha256').update('你好🌱').digest('hex'));
  assert.throws(() => echoText({}), TypeError);
});
test('file roundtrip and streamed sample preserve actual bytes on disk', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'qtools-workbench-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workbench = createWorkbench(directory);
  const note = await workbench.roundtrip('多行🌱\nQtools');
  assert.equal(note.text, '多行🌱\nQtools');
  assert.equal(note.bytes, Buffer.byteLength(note.text));
  assert.equal(await readFile(note.path, 'utf8'), note.text);
  const sample = await workbench.writeSample(2);
  assert.equal(sample.bytes, 2 * 1024 * 1024);
  assert.deepEqual(await readFile(sample.path), Buffer.alloc(2 * 1024 * 1024, 0x51));
  await assert.rejects(() => workbench.writeSample(-1), RangeError);
});
test('child operation executes a separate Node process and collects its output', async () => {
  const result = await runNodeChild();
  assert.equal(result.exitCode, 0);
  assert.equal(result.message, 'child-ready');
  assert.equal(result.node, process.version);
  assert.notEqual(result.pid, process.pid);
  assert.equal(result.stderr, '');
});
