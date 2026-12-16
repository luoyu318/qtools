import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import semver from 'semver';

const root = fileURLToPath(new URL('../', import.meta.url));
const readJson = async relative => JSON.parse(await fs.readFile(path.join(root, relative), 'utf8'));
const writeJson = async (relative, value) => fs.writeFile(path.join(root, relative), `${JSON.stringify(value, null, 2)}\n`);
const run = (args, options = {}) => execFileSync(process.execPath, args, { cwd: root, stdio: 'inherit', windowsHide: true, ...options });

async function loadVersions() {
  const [host, sdk, cli, tauri, lock, cargo, skillBundle] = await Promise.all([
    readJson('package.json'),
    readJson('packages/plugin-sdk/package.json'),
    readJson('tools/qtools-plugin/package.json'),
    readJson('src-tauri/tauri.conf.json'),
    readJson('package-lock.json'),
    fs.readFile(path.join(root, 'src-tauri/Cargo.toml'), 'utf8'),
    readJson('skills/qtools-plugin-dev/assets/tooling/bundle.json'),
  ]);
  const cargoLock = await fs.readFile(path.join(root, 'src-tauri/Cargo.lock'), 'utf8');
  const cargoVersion = cargo.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
  const lockedCargoVersion = cargoLock.match(/\[\[package\]\]\nname = "qtools"\nversion = "([^"]+)"/m)?.[1];
  return {
    host: host.version,
    sdk: sdk.version,
    cli: cli.version,
    cliSdkDependency: cli.dependencies?.['@qtools/plugin-sdk'],
    tauri: tauri.version,
    cargo: cargoVersion,
    cargoLock: lockedCargoVersion,
    packageLock: {
      host: lock.version,
      root: lock.packages?.['']?.version,
      sdk: lock.packages?.['packages/plugin-sdk']?.version,
      cli: lock.packages?.['tools/qtools-plugin']?.version,
      cliSdkDependency: lock.packages?.['tools/qtools-plugin']?.dependencies?.['@qtools/plugin-sdk'],
    },
    skillBundle: {
      host: skillBundle.qtoolsVersion,
      sdk: skillBundle.packages?.find(item => item.name === '@qtools/plugin-sdk')?.version,
      cli: skillBundle.packages?.find(item => item.name === 'qtools-plugin')?.version,
    },
  };
}

function assertVersions(versions) {
  const expected = versions.host;
  const mismatches = [];
  for (const [label, value] of Object.entries({
    'plugin-sdk package': versions.sdk,
    'qtools-plugin package': versions.cli,
    'CLI SDK dependency': versions.cliSdkDependency,
    'Tauri configuration': versions.tauri,
    'Cargo manifest': versions.cargo,
    'Cargo lockfile': versions.cargoLock,
    'npm lockfile root': versions.packageLock.host,
    'npm lockfile workspace root': versions.packageLock.root,
    'npm lockfile SDK workspace': versions.packageLock.sdk,
    'npm lockfile CLI workspace': versions.packageLock.cli,
    'npm lockfile CLI SDK dependency': versions.packageLock.cliSdkDependency,
    'Agent bundle host': versions.skillBundle.host,
    'Agent bundle SDK': versions.skillBundle.sdk,
    'Agent bundle CLI': versions.skillBundle.cli,
  })) {
    if (value !== expected) mismatches.push(`${label}: expected ${expected}, found ${value ?? 'missing'}`);
  }
  if (mismatches.length) throw new Error(`Release component versions are not synchronized:\n- ${mismatches.join('\n- ')}`);
}

async function check() {
  const versions = await loadVersions();
  assertVersions(versions);
  const runtime = await fs.readFile(path.join(root, 'packages/plugin-sdk/runtime.js'), 'utf8');
  const lab = await readJson('plugins/platform-api-lab/package.json');
  const labRuntime = await fs.readFile(path.join(root, 'plugins/platform-api-lab/src/qtools-sdk.js'), 'utf8');
  if (lab.dependencies?.['@qtools/plugin-sdk'] !== versions.sdk
      || lab.devDependencies?.['qtools-plugin'] !== versions.cli
      || labRuntime.replaceAll('\r\n', '\n') !== runtime.replaceAll('\r\n', '\n')) {
    throw new Error('Platform API lab tooling or SDK runtime is out of sync.');
  }
  const nodeRuntime = await fs.readFile(path.join(root, 'packages/plugin-sdk/node.cjs'), 'utf8');
  if (!runtime.includes(`const SDK_VERSION = '${versions.host}'`)
      || !nodeRuntime.includes(`SDK_VERSION: '${versions.host}'`)) {
    throw new Error('SDK runtime version constants do not match the release version.');
  }
  run(['scripts/plugin-skill.mjs', 'check']);
  console.log(`PASS: host, plugin-sdk and qtools-plugin are synchronized at ${versions.host}.`);
}

async function replaceText(relative, replacements) {
  const filename = path.join(root, relative);
  let text = await fs.readFile(filename, 'utf8');
  for (const [beforeOptions, after] of replacements) {
    const options = Array.isArray(beforeOptions) ? beforeOptions : [beforeOptions];
    const before = options.find(option => text.includes(option));
    if (!before) throw new Error(`Expected version text was not found in ${relative}: ${options.join(' OR ')}`);
    text = text.replaceAll(before, after);
  }
  await fs.writeFile(filename, text);
}

async function setVersion(nextVersion) {
  if (!nextVersion || !semver.valid(nextVersion, { loose: false }) || nextVersion.startsWith('v')) {
    throw new Error('Pass a strict SemVer without a v prefix, for example 0.7.0-rc.1.');
  }
  const versions = await loadVersions();
  const currentVersions = [versions.host, versions.sdk, versions.cli].filter(version => semver.valid(version));
  const highestCurrent = currentVersions.reduce((highest, current) => semver.gt(current, highest) ? current : highest);
  if (semver.lt(nextVersion, highestCurrent)) {
    throw new Error(`Refusing version downgrade from ${highestCurrent} to ${nextVersion}.`);
  }

  const host = await readJson('package.json');
  const sdk = await readJson('packages/plugin-sdk/package.json');
  const cli = await readJson('tools/qtools-plugin/package.json');
  const lock = await readJson('package-lock.json');
  const tauri = await readJson('src-tauri/tauri.conf.json');
  const old = { host: host.version, sdk: sdk.version, cli: cli.version };
  const isPrerelease = Boolean(semver.prerelease(nextVersion));
  const candidateSummary = isPrerelease ? `当前统一候选版本为 ${nextVersion}。` : `当前统一版本为 ${nextVersion}。`;
  const exampleVersionSummary = isPrerelease
    ? `当前候选版本为 ${nextVersion}；示例接口的最低宿主版本为 0.4.2`
    : `当前版本为 ${nextVersion}；示例接口的最低宿主版本为 0.4.2`;

  host.version = nextVersion;
  sdk.version = nextVersion;
  cli.version = nextVersion;
  cli.dependencies['@qtools/plugin-sdk'] = nextVersion;
  tauri.version = nextVersion;
  lock.version = nextVersion;
  lock.packages[''].version = nextVersion;
  lock.packages['packages/plugin-sdk'].version = nextVersion;
  lock.packages['tools/qtools-plugin'].version = nextVersion;
  lock.packages['tools/qtools-plugin'].dependencies['@qtools/plugin-sdk'] = nextVersion;

  await writeJson('package.json', host);
  await writeJson('packages/plugin-sdk/package.json', sdk);
  await writeJson('tools/qtools-plugin/package.json', cli);
  await writeJson('package-lock.json', lock);
  await writeJson('src-tauri/tauri.conf.json', tauri);
  await replaceText('src-tauri/Cargo.toml', [[`version = "${versions.cargo}"`, `version = "${nextVersion}"`]]);
  await replaceText('src-tauri/Cargo.lock', [[`name = "qtools"\nversion = "${versions.cargoLock}"`, `name = "qtools"\nversion = "${nextVersion}"`]]);
  if (process.env.npm_execpath) {
    run([process.env.npm_execpath, 'install', '--package-lock-only', '--ignore-scripts', '--offline', '--no-audit', '--no-fund']);
  }
  await replaceText('packages/plugin-sdk/runtime.js', [[`const SDK_VERSION = '${old.sdk}'`, `const SDK_VERSION = '${nextVersion}'`]]);
  await replaceText('packages/plugin-sdk/node.cjs', [[`SDK_VERSION: '${old.sdk}'`, `SDK_VERSION: '${nextVersion}'`]]);

  const currentLabels = [
    ['plugins/platform-api-lab/package.json', [
      [`"@qtools/plugin-sdk": "${old.sdk}"`, `"@qtools/plugin-sdk": "${nextVersion}"`],
      [`"qtools-plugin": "${old.cli}"`, `"qtools-plugin": "${nextVersion}"`],
      [`--host-version ${old.host}`, `--host-version ${nextVersion}`],
    ]],
    ['plugins/platform-api-lab/README.md', [[`--host-version ${old.host}`, `--host-version ${nextVersion}`]]],
    ['packages/plugin-sdk/README.md', [[`SDK ${old.sdk}`, `SDK ${nextVersion}`]]],
    ['tools/qtools-plugin/README.md', [
      [`qtools-plugin-sdk-${old.sdk}.tgz`, `qtools-plugin-sdk-${nextVersion}.tgz`],
      [`qtools-plugin-${old.cli}.tgz`, `qtools-plugin-${nextVersion}.tgz`],
      [`CLI ${old.cli}`, `CLI ${nextVersion}`],
      [`SDK ${old.sdk}`, `SDK ${nextVersion}`],
    ]],
    ['docs/plugins/developer-guide.md', [
      [`qtools-plugin-sdk-${old.sdk}.tgz`, `qtools-plugin-sdk-${nextVersion}.tgz`],
      [`qtools-plugin-${old.cli}.tgz`, `qtools-plugin-${nextVersion}.tgz`],
      [`CLI ${old.cli}`, `CLI ${nextVersion}`],
      [`SDK ${old.sdk}`, `SDK ${nextVersion}`],
    ]],
    ['skills/qtools-plugin-dev/SKILL.md', [
      [`qtools-version: "${old.host}"`, `qtools-version: "${nextVersion}"`],
      [`sdk-version: "${old.sdk}"`, `sdk-version: "${nextVersion}"`],
      [`tooling-version: "${old.cli}"`, `tooling-version: "${nextVersion}"`],
      [[`应用版本为 ${old.host}、SDK 为 ${old.sdk}、CLI 为 ${old.cli}`, `应用、SDK 与 CLI 版本均为 ${old.host}`], `应用、SDK 与 CLI 版本均为 ${nextVersion}`],
    ]],
    ['skills/qtools-plugin-dev/references/host-apis.md', [[`当前开发源码 / SDK ${old.sdk}`, `当前开发源码 / SDK ${nextVersion}`]]],
    ['skills/qtools-plugin-dev/references/tooling-and-manifest.md', [
      [[`Qtools ${old.host} 源码，SDK 为 ${old.sdk}，CLI 为 ${old.cli}`, `Qtools、SDK 与 CLI 当前统一为 ${old.host}`], `Qtools、SDK 与 CLI 当前统一为 ${nextVersion}`],
      [`qtools-plugin-sdk-${old.sdk}.tgz`, `qtools-plugin-sdk-${nextVersion}.tgz`],
      [`qtools-plugin-${old.cli}.tgz`, `qtools-plugin-${nextVersion}.tgz`],
    ]],
    ['skills/qtools-plugin-dev/references/verification.md', [[`CLI ${old.cli}`, `CLI ${nextVersion}`]]],
    ['plugins/window-drop-panel/README.md', [[
      [
        `需要 Qtools ${old.host}、SDK ${old.sdk}、CLI ${old.cli}`,
        `当前候选版本为 ${old.host}；示例接口的最低宿主版本为 0.4.2`,
        `当前版本为 ${old.host}；示例接口的最低宿主版本为 0.4.2`,
      ],
      exampleVersionSummary,
    ]]],
    ['docs/releases/unreleased.md', [
      [[
        `当前开发版本为 ${old.host}。插件 SDK ${old.sdk}、CLI ${old.cli}。`,
        `当前统一候选版本为 ${old.host}。`,
        `当前统一版本为 ${old.host}。`,
      ], candidateSummary],
    ]],
  ];
  for (const [relative, replacements] of currentLabels) await replaceText(relative, replacements);

  run(['tools/qtools-plugin/build-examples.mjs']);
  run(['scripts/plugin-skill.mjs', 'sync']);
  await check();
}

const command = process.argv[2];
if (command === 'check') await check();
else if (command === 'set') await setVersion(process.argv[3]);
else throw new Error('Usage: node scripts/versioning.mjs check | set <version>');
