import fs from 'node:fs/promises';
import { pack } from './lib.mjs';

const { version } = JSON.parse(await fs.readFile(new URL('../../package.json', import.meta.url), 'utf8'));
// Validate examples against the intended stable API even when preparing an RC.
const hostVersion = version.split('-')[0];
const examples = ['preferences', 'network', 'file-batch', 'sync', 'native-tool', 'window-drop-panel', 'desktop-clock', 'platform-api-lab'];
for (const name of examples) {
  const root = new URL(`../../plugins/${name}/`, import.meta.url);
  await fs.copyFile(new URL('../../packages/plugin-sdk/runtime.js', import.meta.url), new URL('src/qtools-sdk.js', root));
  const { fileURLToPath } = await import('node:url');
  const result = await pack(fileURLToPath(root), { hostVersion, output: fileURLToPath(new URL(`${name}.qplugin`, root)) });
  console.log(`${name}: ${result.packageHash} (${result.bytes} bytes)`);
}
