import fs from 'node:fs/promises';
import { pack } from './lib.mjs';

const examples = ['preferences', 'network', 'file-batch', 'sync', 'native-tool', 'window-drop-panel'];
for (const name of examples) {
  const root = new URL(`../../plugins/${name}/`, import.meta.url);
  await fs.copyFile(new URL('../../packages/plugin-sdk/runtime.js', import.meta.url), new URL('src/qtools-sdk.js', root));
  const { fileURLToPath } = await import('node:url');
  const result = await pack(fileURLToPath(root), { output: fileURLToPath(new URL(`${name}.qplugin`, root)) });
  console.log(`${name}: ${result.packageHash} (${result.bytes} bytes)`);
}
