#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { build, pack, readProject, validateArchive, HOST_VERSION } from '../lib.mjs';
import { initProject } from '../templates.mjs';
import { createDevServer } from '../dev.mjs';
import { runHostDev } from '../host-dev.mjs';
import { decodePngScreenshot, waitForSessionDescriptor, SessionClient } from '../session-client.mjs';

const packageMetadata = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
const usage = `Qtools plugin CLI ${packageMetadata.version} (Node >=20)
  qtools-plugin init <directory> [--id dev.example.tool] [--name Name] [--template ui|react|vue|node|hybrid] [--manifest-version 2|3]
  qtools-plugin build [directory]
  qtools-plugin validate [directory|file.qplugin] [--host-version 0.4.2]
  qtools-plugin pack [directory] [--out file.qplugin] [--host-version 0.4.2]
  qtools-plugin test [directory]
  qtools-plugin dev [directory] [--port 0] [--once]
  qtools-plugin dev [directory] --host [--watch] [--json]
  qtools-plugin session status|run <command-id>|reload|logs|inspect|action|screenshot|stop [--session id] [--project directory] [--follow] [--json]

Import a source project in Qtools Developer Center to run it in the current
host. Plain dev starts a local browser preview with mock APIs. dev --host
attaches to an active desktop session created by Developer Center.`;

async function main() {
  const args = process.argv.slice(2);
  const command = args.shift();
  if (!command || ['-h', '--help', 'help'].includes(command)) { console.log(usage); return; }
  const positional = []; const flags = {};
  while (args.length) {
    const value = args.shift();
    if (value === '--once') flags.once = true;
    else if (value === '--host' || value === '--watch' || value === '--json' || value === '--click' || value === '--fill' || value === '--key' || value === '--follow') flags[value.slice(2)] = true;
    else if (['--id', '--name', '--out', '--host-version', '--port', '--manifest-version', '--template', '--session', '--project', '--text', '--generation', '--target', '--cursor', '--limit', '--command'].includes(value)) { if (!args.length || args[0].startsWith('--')) throw new Error(`Missing value for ${value}.`); flags[value.slice(2)] = args.shift(); }
    else if (value.startsWith('-')) throw new Error(`Unknown option ${value}.`);
    else positional.push(value);
  }
  if (command !== 'session' && positional.length > 1) throw new Error('Pass one project directory.');
  const root = path.resolve(positional[0] || '.');
  const hostVersion = flags['host-version'] || HOST_VERSION;
  switch (command) {
    case 'init': {
      if (!positional[0]) throw new Error('init requires a directory.');
      // The first UI preview can be built immediately. Backend packaging
      // requires production dependencies that are installed after init.
      const result = await initProject(root, { ...flags, manifestVersion: flags['manifest-version'] });
      const framework = ['react', 'vue'].includes(flags.template);
      if (result.manifest.entry && !framework) await build(root);
      const next = framework
        ? 'Run npm install and npm run dev, then import the directory in Qtools Developer Center.'
        : result.manifest.backend
        ? 'Run npm install, npm run build, npm run validate, npm run pack from that directory.'
        : 'Import the directory in Qtools Developer Center and click Run. Package a release with npm run pack.';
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
      if (flags.host) {
        const json = Boolean(flags.json);
        const emit = value => { if (json) process.stdout.write(`${JSON.stringify(value)}\n`); else if (value?.state === 'project.loaded') console.log(`Loaded generation ${value.generation}`); };
        await runHostDev(root, { watch: flags.watch !== false && !flags.once, once: Boolean(flags.once), json, onResult: emit, log: message => process.stderr.write(`${message}\n`) });
        break;
      }
      const port = Number(flags.port || 0);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('port must be an integer from 0 to 65535.');
      const server = await createDevServer(root, { port, watch: !flags.once });
      console.log(`Developer preview ${server.url}\nOnly mock storage/UI are available. Install the generated .qplugin in Qtools for permissions, filesystem, network and native tests.`);
      if (flags.once) await server.close();
      else { const close = () => { void server.close().then(() => process.exit(0)); }; process.once('SIGINT', close); process.once('SIGTERM', close); }
      break;
    }
    case 'session': {
      const subcommand = positional.shift();
      if (!subcommand) throw new Error('session requires status, run, reload, logs, inspect, action, screenshot or stop.');
      const descriptor = await waitForSessionDescriptor({ projectRoot: flags.project || undefined, sessionId: flags.session });
      const client = await SessionClient.fromDescriptor(descriptor); await client.connect();
      try {
        let result;
        if (subcommand === 'status') result = await client.request('status');
        else if (subcommand === 'run') {
          const commandId = positional[0] || flags.command;
          if (!commandId) throw new Error('session run requires a command ID.');
          const generation = flags.generation === undefined ? undefined : Number(flags.generation);
          if (generation !== undefined && !Number.isSafeInteger(generation)) throw new Error('--generation must be a positive integer.');
          const runResult = await client.request('run', { commandId, text: flags.text, generation });
          result = runResult.status || runResult;
          const deadline = Date.now() + 45_000;
          while (Date.now() < deadline) {
            const status = await client.request('status');
            const manifest = status.manifest || result.manifest || {};
            const viewReady = !manifest.entry || status.viewReady;
            const runtimeReady = !manifest.backend || status.runtimeReady;
            if (viewReady && runtimeReady) { result = status; break; }
            if (status.lastError) throw new Error(`Plugin did not become ready: ${status.lastError}`);
            await new Promise(resolve => setTimeout(resolve, 100));
          }
          if (Date.now() >= deadline && (result.state === 'running' || !result.viewReady || !result.runtimeReady)) throw new Error('Timed out waiting for the plugin view/runtime to become ready.');
        }
        else if (subcommand === 'reload') result = await client.request('reload', {});
        else if (subcommand === 'logs') {
          let cursor = flags.cursor ? Number(flags.cursor) : 0;
          if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('--cursor must be a non-negative integer.');
          let following = Boolean(flags.follow);
          const stopFollowing = () => { following = false; };
          if (following) { process.once('SIGINT', stopFollowing); process.once('SIGTERM', stopFollowing); }
          try {
            do {
              result = await client.request('logs', { cursor, limit: flags.limit ? Number(flags.limit) : undefined });
              const records = Array.isArray(result) ? result : result.items ?? result.logs ?? result.entries ?? [];
              if (following) for (const record of records) process.stdout.write(`${JSON.stringify(record)}\n`);
              cursor = Number(result.nextCursor ?? result.cursor ?? records.at(-1)?.cursor ?? cursor);
              if (following) await new Promise(resolve => setTimeout(resolve, 250));
            } while (following);
          } finally { process.removeListener('SIGINT', stopFollowing); process.removeListener('SIGTERM', stopFollowing); }
        }
        else if (subcommand === 'inspect') {
          const status = await client.request('status');
          result = await client.request('inspect', { generation: status.generation, viewId: status.activeView?.viewId });
        }
        else if (subcommand === 'action') {
          const action = flags.click ? 'click' : flags.fill ? 'fill' : flags.key ? 'key' : undefined;
          if (!action || !flags.target) throw new Error('session action requires --target and exactly one of --click, --fill or --key.');
          const status = await client.request('status');
          const generation = flags.generation === undefined ? status.generation : Number(flags.generation);
          if (!Number.isSafeInteger(generation)) throw new Error('--generation must be a positive integer.');
          result = await client.request('action', { generation, viewId: status.activeView?.viewId, target: flags.target, action, value: flags.text });
        }
        else if (subcommand === 'screenshot') {
          const status = await client.request('status');
          const generation = flags.generation === undefined ? status.generation : Number(flags.generation);
          if (!Number.isSafeInteger(generation)) throw new Error('--generation must be a positive integer.');
          result = await client.request('screenshot', { generation, viewId: status.activeView?.viewId });
          if (flags.out) {
            const output = path.resolve(flags.out);
            const bytes = decodePngScreenshot(result);
            await fs.mkdir(path.dirname(output), { recursive: true });
            await fs.writeFile(output, bytes);
            result = { mimeType: 'image/png', path: output, bytes: bytes.length, width: result.width, height: result.height };
          }
        }
        else if (subcommand === 'stop') result = await client.request('stop', {});
        else throw new Error(`Unknown session command ${subcommand}.`);
        if (subcommand !== 'logs' || !flags.follow) {
          if (flags.json) process.stdout.write(`${JSON.stringify(result)}\n`); else console.log(JSON.stringify(result, null, 2));
        }
      } finally { await client.close(); }
      break;
      }
    default: throw new Error(`Unknown command ${command}.\n${usage}`);
  }
}
main().catch(error => { console.error(`qtools-plugin: ${error.message}`); process.exitCode = 1; });
