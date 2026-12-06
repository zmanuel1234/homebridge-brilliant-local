// The setup's building blocks: finding panels, logging in to one over SSH, reading its switches,
// installing the agent, installing the radio helper's service, and writing the keys file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ssh2 from 'ssh2';

import { discoverPanels, labelFrom, type AnnouncedService, type ServiceBrowser } from '../src/setup/discover.js';
import { writeKeysFile } from '../src/setup/files.js';
import { helperStatus, installCommand, installedAdapter, listAdapters } from '../src/setup/helper.js';
import { installAgent, isOpen, newToken, PANEL_PYTHON, readMesh, readPanelName, uninstallAgent } from '../src/setup/panel.js';
import { connectPanel, fingerprint, HostKeyChangedError, PanelLoginError, type PanelShell, type RunResult } from '../src/setup/shell.js';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const PYTHON = process.env.PYTHON || 'python3';
const noPython = spawnSync(PYTHON, ['--version']).status === 0 ? false : `${PYTHON} isn't available`;

// ------------------------------------------------------------------ discovery

function fakeBrowser(services: AnnouncedService[], homekit: AnnouncedService[] = []): ServiceBrowser & { stopped: boolean; destroyed: boolean } {
  const b = {
    stopped: false,
    destroyed: false,
    find(options: { type: string }, onUp: (s: AnnouncedService) => void) {
      assert.ok(options.type === 'brilliant' || options.type === 'hap');
      setTimeout(() => (options.type === 'hap' ? homekit : services).forEach(onUp), 5);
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
    { name: 'e'.repeat(32), addresses: ['169.254.7.7'] },
    { addresses: ['192.0.2.40'] },
  ]);
  const found = await discoverPanels(30, browser);
  assert.deepEqual(found, [
    { id: 'a'.repeat(32), host: '192.0.2.9', homeId: 'h1', label: null },
    { id: 'b'.repeat(32), host: '192.0.2.20', homeId: 'h1', label: null },
    { id: 'c'.repeat(32), host: '192.0.2.30', homeId: null, label: null },
  ]);
  assert.ok(browser.stopped && browser.destroyed);
});

test('discover: the mDNS port being unavailable is an error to show, not a crash', async () => {
  const { createSocket } = await import('node:dgram');
  const holder = createSocket({ type: 'udp4', reuseAddr: false });
  const bound = await new Promise<boolean>((resolve) => {
    holder.once('error', () => resolve(false));
    holder.bind({ port: 5353, exclusive: true }, () => resolve(true));
  });
  try {
    if (!bound) return; // someone else holds it here: discovery then fails the same way, or works
    await assert.rejects(discoverPanels(500), /couldn't listen for the panels' announcements/);
  } finally {
    if (bound) holder.close();
  }
});

test('discover: each panel gets a name to suggest from its HomeKit announcement (model, generation, id ending)', async () => {
  const browser = fakeBrowser(
    [{ name: 'a'.repeat(32), addresses: ['192.0.2.9'], txt: { home_id: 'h1' } }, { name: 'b'.repeat(32), addresses: ['192.0.2.20'], txt: { home_id: 'h1' } }],
    [
      { name: 'Brilliant 4G 0a1b2c3d4e', addresses: ['192.0.2.9'], txt: { md: 'Brilliant Control' } },
      { name: 'Family room speaker', addresses: ['192.0.2.20'], txt: { md: 'Speaker' } },
    ],
  );
  const found = await discoverPanels(30, browser);
  assert.deepEqual(found.map((p) => p.label), ['Brilliant Control 4G (…d4e)', null]);
  assert.equal(labelFrom({ name: 'Brilliant 3G 5f6a7b8c9d' }), 'Brilliant Control 3G (…c9d)');
});

test('panel name: read from the panel\'s Brilliant app name; any problem just means no name', async () => {
  const answering: PanelShell = { run: async () => ({ code: 0, stdout: Buffer.from('{"name": " Family Room Control "}\n'), stderr: '' }), close() {} };
  assert.equal(await readPanelName(answering), 'Family Room Control');
  for (const r of [{ code: 1, stdout: Buffer.alloc(0), stderr: 'x' }, { code: 0, stdout: Buffer.from('not json'), stderr: '' }, { code: 0, stdout: Buffer.from('{"name": null}'), stderr: '' }]) {
    assert.equal(await readPanelName({ run: async () => r, close() {} }), null);
  }
  assert.equal(await readPanelName({ run: async () => Promise.reject(new Error('gone')), close() {} }), null);
});

// ------------------------------------------------------------------ SSH

// One host key for every test server: ssh2's ed25519 key generation occasionally makes a key it
// can't read back, so use ECDSA, made once.
const HOST_PAIR = ssh2.utils.generateKeyPairSync('ecdsa', { bits: 256 });
const HOST_KEY = HOST_PAIR.private;
/** The fingerprint OpenSSH would show for that key. */
const HOST_FINGERPRINT = fingerprint(Buffer.from(HOST_PAIR.public.split(' ')[1], 'base64'));

/** A local SSH server standing in for a panel: user root, one password, commands run by sh. */
async function fakePanel(password: string, keyboard = false) {
  const hostKey = HOST_KEY;
  const passwordsSeen: string[] = [];
  const server = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password') passwordsSeen.push(ctx.password);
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
  return { server, port: (server.address() as { port: number }).port, passwordsSeen };
}

test('shell: the panel\'s identity is reported, and a different one is refused before the password is sent', async () => {
  const { server, port, passwordsSeen } = await fakePanel('pw');
  try {
    const shell = await connectPanel('127.0.0.1', 'pw', { port });
    assert.equal(shell.hostKey, HOST_FINGERPRINT);
    shell.close();
    const same = await connectPanel('127.0.0.1', 'pw', { port, hostKey: HOST_FINGERPRINT });
    same.close();
    passwordsSeen.length = 0;
    const other = `SHA256:${'Z'.repeat(43)}`;
    await assert.rejects(connectPanel('127.0.0.1', 'secret-pw', { port, hostKey: other }), (err: Error) => err instanceof HostKeyChangedError && err.hostKey === HOST_FINGERPRINT && !err.message.includes('secret-pw'));
    assert.deepEqual(passwordsSeen, [], 'the password never reached the server');
  } finally {
    server.close();
  }
});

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

test('read mesh: a crash on the panel is reported without repeating its traceback', async () => {
  const shell: PanelShell = { run: async () => ({ code: 1, stdout: Buffer.alloc(0), stderr: 'Traceback (most recent call last):\n  File "<stdin>"\nKeyError: b\'record-data\'' }), close() {} };
  await assert.rejects(readMesh(shell), (err: Error) => /stopped with an error on this panel/.test(err.message) && !err.message.includes('record-data'));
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
  // The agent is the plugin's own file with the plugin's release put in (so the settings page can say which release a panel has).
  const release = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version;
  assert.equal(readFileSync(join(dir, 'brilliant_local_agent.py'), 'utf8'), readFileSync(join(root, 'agent', 'brilliant_local_agent.py'), 'utf8').replace("RELEASE = '__RELEASE__'", `RELEASE = '${release}'`));
  assert.match(readFileSync(join(dir, 'brilliant_local_agent.py'), 'utf8'), new RegExp(`^RELEASE = '${release.replaceAll('.', '\\.')}'$`, 'm'));
  assert.equal(readFileSync(join(dir, 'token'), 'utf8'), `${token}\n`);
  assert.match(readFileSync(join(dir, 'brilliant-local-agent.service'), 'utf8'), /--token-file \/var\/brilliant-local-agent\/token --port 40000$/m);

  // The allow step, run for real on that unit: only the address this login came from may connect.
  const lines = command.split('\n');
  const step = lines
    .filter((l) => /^(allow=|case "\$allow"|sed -i .*--allow|grep -q -- "--allow)/.test(l))
    .join('\n')
    .replaceAll('/var/brilliant-local-agent/brilliant-local-agent.service', join(dir, 'brilliant-local-agent.service'));
  assert.equal(step.split('\n').length, 5);
  assert.ok(command.indexOf('allow=') < command.indexOf('mkdir'), 'the address is worked out before anything is installed');
  assert.ok(command.indexOf('--allow $allow') < command.indexOf('mv '), 'the unit gets --allow before it is put in place');
  const unit = readFileSync(join(dir, 'brilliant-local-agent.service'), 'utf8');
  const allowed = spawnSync('sh', ['-c', step], { env: { ...process.env, SSH_CLIENT: '192.0.2.10 51234 22' } });
  assert.equal(allowed.status, 0, allowed.stderr.toString());
  assert.match(readFileSync(join(dir, 'brilliant-local-agent.service'), 'utf8'), /--token-file \/var\/brilliant-local-agent\/token --allow 192\.0\.2\.10 --port 40000$/m);
  writeFileSync(join(dir, 'brilliant-local-agent.service'), unit);
  const mapped = spawnSync('sh', ['-c', step], { env: { ...process.env, SSH_CLIENT: '::ffff:192.0.2.11 51234 22' } });
  assert.equal(mapped.status, 0, mapped.stderr.toString());
  assert.match(readFileSync(join(dir, 'brilliant-local-agent.service'), 'utf8'), / --allow 192\.0\.2\.11 /);
  for (const bad of ['', 'x;reboot 1 22', '$(id) 1 22', '2001:db8::5 51234 22', 'fe80::1%wlan0 51234 22']) {
    writeFileSync(join(dir, 'brilliant-local-agent.service'), unit);
    const refused = spawnSync('sh', ['-c', step], { env: { ...process.env, SSH_CLIENT: bad } });
    assert.notEqual(refused.status, 0, `SSH_CLIENT=${bad}`);
    assert.equal(readFileSync(join(dir, 'brilliant-local-agent.service'), 'utf8'), unit, 'left untouched when refused');
  }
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

test('helper: status is the service running, its socket being there, and its copy of the helper being this version\'s', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sock-'));
  const socket = join(dir, 'radio.sock');
  const installed = join(dir, 'installed.py');
  const shipped = join(dir, 'shipped.py');
  const unit = join(dir, 'radio.service');
  const sys = join(dir, 'sys');
  const base = { adapter: null, adapterOk: true, adapters: [] };
  writeFileSync(shipped, 'print(1)\n');
  assert.deepEqual(await helperStatus(async () => false, socket, installed, shipped, 'builtin', unit, sys), { running: false, socket: false, current: false, ...base });
  writeFileSync(socket, '');
  writeFileSync(installed, 'print(0)\n');
  assert.deepEqual(await helperStatus(async () => true, socket, installed, shipped, 'builtin', unit, sys), { running: true, socket: true, current: false, ...base });
  writeFileSync(installed, 'print(1)\n');
  assert.deepEqual(await helperStatus(async () => true, socket, installed, shipped, 'builtin', unit, sys), { running: true, socket: true, current: true, ...base });
});

test('helper: the adapter the service was set up with, whether the settings ask for that one, and the adapters there are', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'unit-'));
  const unit = join(dir, 'radio.service');
  assert.equal(installedAdapter(unit), null, 'not installed');
  writeFileSync(unit, '[Service]\nExecStart=/usr/bin/python3 /usr/local/lib/brilliant-mesh/brilliant_mesh_radio.py --socket /run/brilliant-mesh/radio.sock\n');
  assert.equal(installedAdapter(unit), 'hci0', 'a service from before the setting');
  const status = (wanted: 'builtin' | 'usb' | 'hci0' | 'hci1') => helperStatus(async () => true, join(dir, 's'), join(dir, 'a'), join(dir, 'b'), wanted, unit, join(dir, 'sys'));
  assert.equal((await status('builtin')).adapterOk, true, 'which was the built-in one');
  assert.equal((await status('usb')).adapterOk, false);
  writeFileSync(unit, '[Service]\nExecStart=/usr/bin/python3 /x.py --socket /run/r.sock --hci usb\n# --hci hci2\n');
  assert.equal(installedAdapter(unit), 'usb');
  assert.equal((await status('usb')).adapterOk, true);
  assert.equal((await status('builtin')).adapterOk, false);
  assert.equal((await status('hci1')).adapterOk, false);

  // /sys/class/bluetooth/hciN links into the device tree; a USB adapter's path goes through /usb.
  const sys = join(dir, 'sys');
  mkdirSync(sys);
  for (const [name, where] of [['hci10', 'x/usb2/2-1'], ['hci0', 'platform/soc/serial0/serial0-0'], ['hci1', 'scb/pcie/usb1/1-1/1-1.3']]) {
    const target = join(dir, 'devices', where, 'bluetooth', name);
    mkdirSync(target, { recursive: true });
    symlinkSync(target, join(sys, name));
  }
  mkdirSync(join(sys, 'other'));
  assert.deepEqual(listAdapters(sys), [{ name: 'hci0', usb: false }, { name: 'hci1', usb: true }, { name: 'hci10', usb: true }]);
  assert.deepEqual(listAdapters(join(dir, 'none')), []);
});

test('helper: the install command names the shipped script and Homebridge\'s user, safely quoted', () => {
  assert.equal(installCommand('/var/lib/homebridge/node_modules/homebridge-brilliant-local', 'homebridge'), "sudo sh '/var/lib/homebridge/node_modules/homebridge-brilliant-local/tools/install-radio-service.sh' 'homebridge'");
  assert.match(installCommand('/x', null), /^# .*no name/);
  assert.equal(installCommand("/opt/it's here", 'pi'), "sudo sh '/opt/it'\\''s here/tools/install-radio-service.sh' 'pi'");
  assert.equal(installCommand('/x', 'pi', 'builtin'), "sudo sh '/x/tools/install-radio-service.sh' 'pi'");
  assert.equal(installCommand('/x', 'pi', 'usb'), "sudo sh '/x/tools/install-radio-service.sh' 'pi' 'usb'");
  assert.equal(installCommand('/x', 'pi', 'hci1'), "sudo sh '/x/tools/install-radio-service.sh' 'pi' 'hci1'");
});

test('helper: the install script is valid sh, refuses bad users, and asks for sudo', { skip: process.getuid?.() === 0 ? 'running as root' : false }, () => {
  const script = join(root, 'tools', 'install-radio-service.sh');
  assert.equal(spawnSync('sh', ['-n', script]).status, 0);
  const bad = spawnSync('sh', [script, 'x;rm'], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Usage/);
  for (const adapter of ['hci4', 'usb;reboot', '-x', 'USB']) {
    const wrong = spawnSync('sh', [script, 'nobody', adapter], { encoding: 'utf8' });
    assert.equal(wrong.status, 1, adapter);
    assert.match(wrong.stderr, /adapter must be/, adapter);
  }
  assert.match(spawnSync('sh', [script, 'nobody', 'usb', 'more'], { encoding: 'utf8' }).stderr, /Usage/);
  assert.match(spawnSync('sh', [script, 'nobody', 'usb'], { encoding: 'utf8' }).stderr, /Run it with sudo: sudo sh .* nobody usb/);
  const notRoot = spawnSync('sh', [script, 'nobody'], { encoding: 'utf8' });
  assert.equal(notRoot.status, 1);
  assert.match(notRoot.stderr, /Run it with sudo/);
});

test('helper: the service the script writes runs a root-owned copy of the helper, as the given user, sandboxed', () => {
  // The script's service text, filled in as the script does (the rest of the script needs root).
  const script = readFileSync(join(root, 'tools', 'install-radio-service.sh'), 'utf8');
  const unit = /cat > "\$unit\.new" <<EOF\n([\s\S]+?)\nEOF\n/.exec(script)![1];
  const r = spawnSync('sh', ['-c', `user=hb; group=hbg; adapter=usb; python=/usr/bin/python3; lib=/usr/local/lib/brilliant-mesh; cat <<EOF\n${unit}\nEOF`], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^User=hb$/m);
  assert.match(r.stdout, /^Group=hbg$/m);
  assert.match(r.stdout, /^ExecStart=\/usr\/bin\/python3 \/usr\/local\/lib\/brilliant-mesh\/brilliant_mesh_radio\.py --socket \/run\/brilliant-mesh\/radio\.sock --hci usb$/m);
  for (const line of ['CapabilityBoundingSet=CAP_NET_RAW CAP_NET_ADMIN', 'NoNewPrivileges=yes', 'ProtectSystem=strict', 'ProtectHome=yes', 'PrivateDevices=yes', 'IPAddressDeny=any', 'SystemCallFilter=@system-service', 'RestrictNamespaces=yes']) {
    assert.match(r.stdout, new RegExp(`^${line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'), line);
  }
  assert.doesNotMatch(r.stdout, /node_modules/, 'never runs a file from the plugin folder');
  // The copy is root-owned and replaced in one step.
  assert.match(script, /install -m 644 -o root -g root "\$source" "\$lib\/brilliant_mesh_radio\.py\.new"/);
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

test('panel name: the script reads the name on the panel stand-ins and prints it as JSON', { skip: noPython }, async () => {
  const shell = localShell({ PYTHONPATH: join(root, 'test', 'agent', 'stubs') });
  assert.equal(await readPanelName(shell), 'Family Room Control');
});

test('agent install: the in-plugin installer and the script wait the same time and treat "never listening" as not running', () => {
  const root = join(import.meta.dirname, '..');
  const ts = readFileSync(join(root, 'src', 'setup', 'panel.ts'), 'utf8');
  const sh = readFileSync(join(root, 'scripts', 'install-panel-agent.sh'), 'utf8');
  for (const text of [ts, sh]) {
    assert.match(text, /-lt 45\b/);
    assert.match(text, /not-listening/);
  }
});
