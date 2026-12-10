import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, readFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

// The runtime is a build resource, never a dependency on the user's PATH.
const version = '24.13.0';
const expected = 'd14ba95cdce1ef7dc9ad3ac74949ca5db38b27378ee30f30a23cf26f9e875a11';
const directory = new URL('../src-tauri/vendor/node/', import.meta.url);
const output = new URL('node.exe', directory);
async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
await mkdir(directory, { recursive: true });
if (await digest(output).catch(() => '') !== expected) {
  const response = await fetch(`https://nodejs.org/dist/v${version}/win-x64/node.exe`);
  if (!response.ok) throw new Error(`Node runtime download failed: HTTP ${response.status}`);
  const temporary = new URL('node.exe.download', directory);
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary));
    if (await digest(temporary) !== expected) throw new Error('Node runtime checksum mismatch.');
    await rename(temporary, output);
  } finally { await rm(temporary, { force: true }); }
}
// The license is tracked so an offline build with a prepared runtime is complete.
await readFile(new URL('LICENSE', directory));
console.log(`Qtools Node ${version} win-x64 runtime verified.`);
