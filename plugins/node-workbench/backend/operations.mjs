import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';

const exec = promisify(execFile);

export function echoText(text = '') {
  if (typeof text !== 'string' || text.length > 8000) throw new TypeError('请输入不超过 8000 个字符的文本。');
  return { text, characters: [...text].length, utf8Bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') };
}

export function createWorkbench(dataPath) {
  return {
    async roundtrip(text) {
      const checked = echoText(text);
      await mkdir(dataPath, { recursive: true });
      const file = path.join(dataPath, 'note.txt');
      await writeFile(file, checked.text, 'utf8');
      return { path: file, text: await readFile(file, 'utf8'), bytes: (await stat(file)).size };
    },
    async writeSample(mebibytes = 8) {
      if (!Number.isInteger(mebibytes) || mebibytes < 1 || mebibytes > 128) throw new RangeError('样本大小须为 1 至 128 MiB。');
      await mkdir(dataPath, { recursive: true });
      const file = path.join(dataPath, `sample-${mebibytes}MiB.bin`);
      const chunk = Buffer.alloc(1024 * 1024, 0x51);
      await pipeline(Readable.from((function* () { for (let i = 0; i < mebibytes; i++) yield chunk; })()), createWriteStream(file));
      return { path: file, bytes: (await stat(file)).size, contentByte: '0x51' };
    },
  };
}

export async function runNodeChild() {
  const code = 'process.stdout.write(JSON.stringify({message:"child-ready",node:process.version,pid:process.pid}))';
  const { stdout, stderr } = await exec(process.execPath, ['-e', code], { windowsHide: true, timeout: 5000, maxBuffer: 65536, encoding: 'utf8' });
  return { exitCode: 0, ...JSON.parse(stdout), stderr };
}
