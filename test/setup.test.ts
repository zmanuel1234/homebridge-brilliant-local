// The setup's building blocks: finding panels, logging in to one over SSH, reading its switches,
// installing the agent, installing the radio helper's service, and writing the keys file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ssh2 from 'ssh2';

import { discoverPanels, type AnnouncedService, type ServiceBrowser } from '../src/setup/discover.js';
import { writeKeysFile } from '../src/setup/files.js';
import { installHelper, SudoPasswordNeeded, unitFor, type Runner } from '../src/setup/helper.js';
import { installAgent, isOpen, newToken, PANEL_PYTHON, readMesh, uninstallAgent } from '../src/setup/panel.js';
import { connectPanel, PanelLoginError, type PanelShell, type RunResult } from '../src/setup/shell.js';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const PYTHON = process.env.PYTHON || 'python3';
const noPython = spawnSync(PYTHON, ['--version']).status === 0 ? false : `${PYTHON} isn't available`;

// ------------------------------------------------------------------ discovery

function fakeBrowser(services: AnnouncedService[]): ServiceBrowser & { stopped: boolean; destroyed: boolean } {
  const b = {
    stopped: false,
    destroyed: false,
    find(options: { type: string }, onUp: (s: AnnouncedService) => void) {
      assert.equal(options.type, 'brilliant');
      setTimeout(() => services.forEach(onUp), 5);
      return { stop: () => (b.stopped = true) };
    },
    destroy: () => (b.destroyed = true),
  };
  return b;
}

test('discover: each panel once, by its announced id, with its IPv4 address and home; sorted by address', async () => {
  const browser = fakeBrowser([
    { name: 'b'.repeat(32), addresses: ['fd00::2', '192.0.2.20'], txt: { home_id: 'h1' } },
    { name: 'a'.repeat(32), addresses: ['192.0.2.9'], txt: { home_id: 'h1' } },
    { name: 'a'.repeat(32), addresses: ['192.0.2.9'], txt: { home_id: 'h1' } },
    { name: 'c'.repeat(32), addresses: [], referer: { address: '192.0.2.30' }, txt: {} },
    { name: 'd'.repeat(32), addresses: ['fd00::4'] },
    { addresses: ['192.0.2.40'] },
  ]);
  const found = await discoverPanels(30, browser);
  assert.deepEqual(found, [
    { id: 'a'.repeat(32), host: '192.0.2.9', homeId: 'h1' },
    { id: 'b'.repeat(32), host: '192.0.2.20', homeId: 'h1' },
    { id: 'c'.repeat(32), host: '192.0.2.30', homeId: null },
  ]);
  assert.ok(browser.stopped && browser.destroyed);
});

// ------------------------------------------------------------------ SSH

/** A local SSH server standing in for a panel: user root, one password, commands run by sh. */
async function fakePanel(password: string, keyboard = false) {
  const { private: hostKey } = ssh2.utils.generateKeyPairSync('ed25519');
  const server = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
    client.on('authentication', (ctx) => {
      if (keyboard) {
        if (ctx.method !== 'keyboard-interactive') return ctx.reject(['keyboard-interactive']);
        ctx.prompt([{ prompt: 'Password: ', echo: false }], (answers) => (ctx.username === 'root' && answers[0] === password ? ctx.accept() : ctx.reject()));
        return;
      }
      if (ctx.method === 'password' && ctx.username === 'root' && ctx.password === password) return ctx.accept();
      ctx.reject(['password']);
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('exec', (acceptExec, _reject, info) => {
          const stream = acceptExec();
          // Read stdin first, then run (sh gets it as input).
          const chunks: Buffer[] = [];
          stream.on('data', (d: Buffer) => chunks.push(d));
          stream.on('end', () => {
            const r = spawnSync('sh', ['-c', info.command], { input: Buffer.concat(chunks) });
            stream.write(r.stdout);
            stream.stderr.write(r.stderr);
            stream.exit(r.status ?? 1);
            stream.end();
          });
        });
      });
    });
    client.on('error', () => {});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: (server.address() as { port: number }).port };
}

test('shell: logs in as root with the password, runs commands with input, reports exit codes', async () => {
  const { server, port } = await fakePanel('emailed-password');
  const shell = await connectPanel('127.0.0.1', 'emailed-password', { port });
  try {
    const r = await shell.run('cat; echo oops >&2; exit 3', 'hello');
    assert.equal(r.stdout.toString(), 'hello');
    assert.equal(r.stderr.trim(), 'oops');
    assert.equal(r.code, 3);
  } finally {
    shell.close();
    server.close();
  }
});

test('shell: keyboard-interactive logins get the same password', async () => {
  const { server, port } = await fakePanel('pw', true);
  const shell = await connectPanel('127.0.0.1', 'pw', { port });
  assert.equal((await shell.run('echo ok')).stdout.toString().trim(), 'ok');
  shell.close();
  server.close();
});

test('shell: a wrong password and Root SSH being off are explained, never echoing the password', async () => {
  const { server, port } = await fakePanel('right');
  await assert.rejects(connectPanel('127.0.0.1', 'wrong-secret', { port }), (err: Error) => err instanceof PanelLoginError && /refused the password/.test(err.message) && !err.message.includes('wrong-secret'));
  server.close();
  const closed = createServer();
  closed.listen(0, '127.0.0.1');
  await once(closed, 'listening');
  const free = (closed.address() as { port: number }).port;
  closed.close();
  await assert.rejects(connectPanel('127.0.0.1', 'x', { port: free }), /Root SSH is off on this panel/);
});

// ------------------------------------------------------------------ reading the switches

/** A PanelShell that runs commands here, with the panel's Python replaced by this one. */
function localShell(env: Record<string, string>, log: { command: string; stdin: Buffer }[] = []): PanelShell {
  return {
    async run(command: string, stdin: Buffer | string = ''): Promise<RunResult> {
      log.push({ command, stdin: Buffer.from(stdin) });
      const r = spawnSync('sh', ['-c', command.replaceAll(PANEL_PYTHON, PYTHON)], { input: stdin, env: { ...process.env, ...env } });
      return { code: r.status, stdout: r.stdout, stderr: r.stderr.toString() };
    },
    close() {},
  };
}

function snapshot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'panel-'));
  const made = spawnSync(PYTHON, [join(root, 'test', 'extract', 'make_snapshot.py'), dir, 'raw'], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  return dir;
}

test('read mesh: runs the extractor with the panel\'s Python and returns the keys file and switches', { skip: noPython }, async () => {
  const log: { command: string; stdin: Buffer }[] = [];
  const shell = localShell({ BRILLIANT_STATE_DIR: snapshot(), PYTHONPATH: join(root, 'test', 'agent', 'stubs'), BRILLIANT_STUB_BLE_MESH: JSON.stringify({ ['a'.repeat(31) + '1']: 'Hall', ['a'.repeat(31) + '2']: 'Upstairs' }) }, log);
  const read = await readMesh(shell);
  assert.equal(log[0].command, `${PANEL_PYTHON} -`);
  assert.deepEqual(log[0].stdin, readFileSync(join(root, 'tools', 'extract-mesh.py')));
  assert.deepEqual(read.devices, [{ address: 31, name: 'Hall', role: 'light' }, { address: 52, name: 'Upstairs', role: 'companion' }]);
  assert.match(read.text, /"net_key"/);
});

test('read mesh: the extractor\'s own reason is shown when it fails', { skip: noPython }, async () => {
  const shell = localShell({ BRILLIANT_STATE_DIR: mkdtempSync(join(tmpdir(), 'empty-')) });
  await assert.rejects(readMesh(shell), /reading the switches failed: no saved state found on this panel/);
});

test('read mesh: an answer that isn\'t a keys file is refused without repeating it', async () => {
  const shell: PanelShell = { run: async () => ({ code: 0, stdout: Buffer.from('{"net_key":"secret-ish"}'), stderr: '' }), close() {} };
  await assert.rejects(readMesh(shell), (err: Error) => /isn't a usable keys file/.test(err.message) && !err.message.includes('secret-ish'));
});

// ------------------------------------------------------------------ the agent

test('agent: installed with its token and port; the files arrive intact through the panel\'s Python', { skip: noPython }, async () => {
  const log: { command: string; stdin: Buffer }[] = [];
  const token = newToken();
  const shell: PanelShell = {
    async run(command, stdin = '') {
      log.push({ command, stdin: Buffer.from(stdin) });
      return { code: 0, stdout: Buffer.from('agent: active\nlistening on port 40000 (2 loads)\n'), stderr: '' };
    },
    close() {},
  };
  const result = await installAgent(shell, token, 40000);
  assert.deepEqual(result, { active: true, log: 'listening on port 40000 (2 loads)' });
  const { command, stdin } = log[0];
  assert.match(command, /systemctl restart brilliant-local-agent/);
  // Run the unpacking step for real, into a folder here, to check the quoting and the payload.
  const unpack = /-c '([^']+)'/.exec(command)![1];
  const dir = mkdtempSync(join(tmpdir(), 'agent-'));
  const r = spawnSync(PYTHON, ['-c', unpack.replaceAll('/var/brilliant-local-agent', dir)], { input: stdin });
  assert.equal(r.status, 0, r.stderr.toString());
  assert.deepEqual(readFileSync(join(dir, 'brilliant_local_agent.py')), readFileSync(join(root, 'agent', 'brilliant_local_agent.py')));
  assert.equal(readFileSync(join(dir, 'token'), 'utf8'), `${token}\n`);
  assert.match(readFileSync(join(dir, 'brilliant-local-agent.service'), 'utf8'), /--token-file \/var\/brilliant-local-agent\/token --port 40000$/m);
});

test('agent: a bad token or port is refused before anything runs; failures and removal are reported', async () => {
  let ran = 0;
  const shell: PanelShell = { run: async () => (ran++, { code: 1, stdout: Buffer.alloc(0), stderr: 'boom\nsystemctl: failed' }), close() {} };
  await assert.rejects(installAgent(shell, 'xyz', 38765), /64 hex/);
  await assert.rejects(installAgent(shell, newToken(), 0), /port/);
  assert.equal(ran, 0);
  await assert.rejects(installAgent(shell, newToken(), 38765), /installing the agent failed: systemctl: failed/);
  await assert.rejects(uninstallAgent(shell), /removing the agent failed/);
});

test('isOpen: tells a listening port from a closed one', async () => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  assert.equal(await isOpen('127.0.0.1', port), true);
  server.close();
  await once(server, 'close');
  assert.equal(await isOpen('127.0.0.1', port, 500), false);
});

// ------------------------------------------------------------------ the radio helper

const TEMPLATE = readFileSync(join(root, 'helper', 'brilliant-mesh-radio.service'), 'utf8');

test('helper: the service runs as Homebridge\'s user, with the helper from where the plugin is', () => {
  const unit = unitFor(TEMPLATE, 'homebridge', 'homebridge', '/var/lib/homebridge/node_modules/homebridge-brilliant-local/helper/brilliant_mesh_radio.py');
  assert.match(unit, /^User=homebridge$/m);
  assert.match(unit, /^Group=homebridge$/m);
  assert.match(unit, /^ExecStart=\/usr\/bin\/python3 \/var\/lib\/homebridge\/node_modules\/homebridge-brilliant-local\/helper\/brilliant_mesh_radio\.py --socket \/run\/brilliant-mesh\/radio\.sock$/m);
  assert.match(unit, /^ProtectHome=yes$/m);
  assert.match(unitFor(TEMPLATE, 'pi', 'pi', '/home/pi/.npm-global/lib/node_modules/x/helper/brilliant_mesh_radio.py'), /^ProtectHome=read-only$/m);
});

function fakeRunner(sudo: (args: string[], stdin?: string) => { code: number; stderr?: string }) {
  const calls: { file: string; args: string[]; stdin?: string }[] = [];
  let installed = false;
  const runner: Runner = async (file, args, stdin) => {
    calls.push({ file, args, stdin });
    if (file === 'id') return { code: 0, stdout: 'homebridge\n', stderr: '' };
    if (file === 'systemctl') return { code: installed ? 0 : 3, stdout: installed ? 'active\n' : 'inactive\n', stderr: '' };
    const r = sudo(args, stdin);
    if (r.code === 0) installed = true;
    return { code: r.code, stdout: '', stderr: r.stderr ?? '' };
  };
  return { runner, calls };
}

test('helper: without a password, sudo is tried without one; a password is asked for only if needed', async () => {
  const socket = join(mkdtempSync(join(tmpdir(), 'sock-')), 'radio.sock');
  const { runner, calls } = fakeRunner(() => ({ code: 1, stderr: 'sudo: a password is required' }));
  await assert.rejects(installHelper(undefined, { runner, root, socket }), SudoPasswordNeeded);
  const sudo = calls.find((c) => c.file === 'sudo')!;
  assert.equal(sudo.args[0], '-n');
  assert.equal(sudo.stdin, undefined);
});

test('helper: with the password, sudo gets it on its input only, and the service is installed and started', async () => {
  const socket = join(mkdtempSync(join(tmpdir(), 'sock-')), 'radio.sock');
  writeFileSync(socket, '');
  const { runner, calls } = fakeRunner((args, stdin) => (stdin === 'pi-password\n' ? { code: 0 } : { code: 1, stderr: 'Sorry, try again.' }));
  const status = await installHelper('pi-password', { runner, root, socket });
  assert.deepEqual(status, { running: true, socket: true });
  const sudo = calls.find((c) => c.file === 'sudo')!;
  assert.deepEqual(sudo.args.slice(0, 3), ['-S', '-p', '']);
  assert.ok(!sudo.args.join(' ').includes('pi-password'), 'never on the command line');
  assert.match(sudo.args[sudo.args.length - 1], /install -m 644 -o root -g root '.+' \/etc\/systemd\/system\/brilliant-mesh-radio\.service && systemctl daemon-reload && systemctl enable brilliant-mesh-radio/);
  const wrong = fakeRunner(() => ({ code: 1, stderr: 'Sorry, try again.\nsudo: 1 incorrect password attempt' }));
  await assert.rejects(installHelper('nope', { runner: wrong.runner, root, socket }), /sudo refused the password/);
});

// ------------------------------------------------------------------ the keys file

test('keys file: written private (600, in a 700 folder) and replaced in one step', () => {
  const storage = mkdtempSync(join(tmpdir(), 'hb-'));
  const path = writeKeysFile(storage, '{"a":1}');
  assert.equal(path, join(storage, 'brilliant-local', 'mesh.json'));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(storage, 'brilliant-local')).mode & 0o777, 0o700);
  writeKeysFile(storage, '{"a":2}');
  assert.equal(readFileSync(path, 'utf8'), '{"a":2}');
});
