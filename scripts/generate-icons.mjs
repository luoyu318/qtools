import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = join(root, 'src/assets/qtools.svg');
const cli = join(root, 'node_modules/@tauri-apps/cli/tauri.js');
const desktopIcons = join(root, 'src-tauri/icons');
const exports = join(root, 'src/assets/logo');
const pngDirectory = join(exports, 'png');
const publicDirectory = join(root, 'public');
const sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 180, 192, 256, 512, 1024, 2048];

function generate(output, extraArguments = []) {
  const result = spawnSync(process.execPath, [cli, 'icon', source, '--output', output, ...extraArguments], {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

for (const directory of [desktopIcons, pngDirectory, publicDirectory]) mkdirSync(directory, { recursive: true });
generate(desktopIcons);
generate(pngDirectory, sizes.flatMap(size => ['--png', String(size)]));

for (const extension of ['ico', 'icns']) copyFileSync(join(desktopIcons, `icon.${extension}`), join(exports, `qtools.${extension}`));
copyFileSync(source, join(exports, 'qtools.svg'));
copyFileSync(source, join(publicDirectory, 'favicon.svg'));
copyFileSync(join(desktopIcons, 'icon.ico'), join(publicDirectory, 'favicon.ico'));
copyFileSync(join(pngDirectory, '180x180.png'), join(publicDirectory, 'apple-touch-icon.png'));

writeFileSync(join(exports, 'README.md'), `# Qtools Logo

主文件：\`src/assets/qtools.svg\`。紫罗兰笔画 \`#A18BFF\`，黑底 \`#1D1D1F\`，圆环 \`#F5F5F5\`。

- \`qtools.svg\`：可缩放的矢量格式。
- \`qtools.ico\`：Windows 多尺寸图标。
- \`qtools.icns\`：macOS 多尺寸图标。
- \`png/\`：${sizes.map(size => `${size}×${size}`).join('、')}，均为 RGBA PNG。
- \`src-tauri/icons/\`：Tauri 生成的桌面和移动平台图标。
- \`public/\`：浏览器 favicon 和 Apple Touch 图标。

在项目根目录执行 \`npm run icons\`，即可从主 SVG 重新生成以上文件。
`, 'utf8');

console.log(`\nLogo assets generated in ${resolve(exports)}`);
