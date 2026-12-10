#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { build, pack, readProject, validateArchive, HOST_VERSION } from '../lib.mjs';
import { initProject } from '../templates.mjs';
import { createDevServer } from '../dev.mjs';

const usage = `Qtools plugin CLI 0.4.0 (Node >=20)
  qtools-plugin init <directory> [--id dev.example.tool] [--name Name] [--template ui|node|hybrid] [--manifest-version 2|3]
  qtools-plugin build [directory]
  qtools-plugin validate [directory|file.qplugin] [--host-version 0.4.0]
  qtools-plugin pack [directory] [--out file.qplugin] [--host-version 0.4.0]
  qtools-plugin test [directory]
  qtools-plugin dev [directory] [--port 0] [--once]

dev explicitly starts a local developer preview at 127.0.0.1 only. Privileged
APIs are denied in preview. Install the generated package in Qtools for host tests.`;

async function main() {
  const args = process.argv.slice(2);
  const command = args.shift();
  if (!command || ['-h', '--help', 'help'].includes(command)) { console.log(usage); return; }
  const positional = []; const flags = {};
  while (args.length) {
    const value = args.shift();
    if (value === '--once') flags.once = true;
    else if (['--id', '--name', '--out', '--host-version', '--port', '--manifest-version', '--template'].includes(value)) { if (!args.length || args[0].startsWith('--')) throw new Error(`Missing value for ${value}.`); flags[value.slice(2)] = args.shift(); }
    else if (value.startsWith('-')) throw new Error(`Unknown option ${value}.`);
    else positional.push(value);
  }
  if (positional.length > 1) throw new Error('Pass one project directory.');
  const root = path.resolve(positional[0] || '.');
  const hostVersion = flags['host-version'] || HOST_VERSION;
  switch (command) {
    case 'init': {
      if (!positional[0]) throw new Error('init requires a directory.');
      // The first UI preview can be built immediately. Backend packaging
      // requires production dependencies that are installed after init.
      const result = await initProject(root, { ...flags, manifestVersion: flags['manifest-version'] });
      if (result.manifest.entry) await build(root);
      const next = result.manifest.backend
        ? 'Run npm install, npm run build, npm run validate, npm run pack from that directory.'
        : 'Run npm test, npm run dev, npm run pack from that directory.';
      console.log(`Created ${result.manifest.id} in ${root}\n${next}`); break;
    }
    case 'build': {
      if (!await build(root)) throw new Error('No src directory; existing dist was not modified.');
      console.log(`Built ${path.join(root, 'dist')}`); break;
    }
    case 'validate': {
      const project = root.endsWith('.qplugin') ? validateArchive(await fs.readFile(root), hostVersion) : await readProject(root, { hostVersion, buildSource: false });
      console.log(`Valid ${project.manifest.id} v${project.manifest.version}: ${project.files.length} files, ${project.unpackedBytes} unpacked bytes.`); break;
    }
    case 'pack': {
      const result = await pack(root, { output: flags.out, hostVersion });
      console.log(`Created ${result.output}\nSHA-256 ${result.packageHash}\n${result.bytes} compressed bytes; ${result.unpackedBytes} unpacked bytes.`);
      for (const file of result.files) console.log(`  ${file.path} (${file.data.length} bytes)`); break;
    }
    case 'test': {
      const files = (await fs.readdir(root)).filter(name => /(?:\.test|\.spec)\.m?[jc]s$/.test(name)).sort();
      if (!files.length) throw new Error('No Node test files found (*.test.mjs, *.test.js). Tests must use node:test.');
      const environment = { ...process.env };
      delete environment.NODE_TEST_CONTEXT;
      const child = spawn(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit', windowsHide: true, env: environment });
      const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => resolve(code ?? 1)); });
      process.exitCode = code; break;
    }
    case 'dev': {
      const port = Number(flags.port || 0);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('port must be an integer from 0 to 65535.');
      const server = await createDevServer(root, { port, watch: !flags.once });
      console.log(`Developer preview ${server.url}\nOnly mock storage/UI are available. Install the generated .qplugin in Qtools for permissions, filesystem, network and native tests.`);
      if (flags.once) await server.close();
      else { const close = () => { void server.close().then(() => process.exit(0)); }; process.once('SIGINT', close); process.once('SIGTERM', close); }
      break;
    }
    default: throw new Error(`Unknown command ${command}.\n${usage}`);
  }
}
main().catch(error => { console.error(`qtools-plugin: ${error.message}`); process.exitCode = 1; });
