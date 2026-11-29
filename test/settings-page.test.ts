// The settings page's server (src/homebridge-ui): the answers it gives the page, with fake panels,
// network and radio. Passwords and keys must never come back in an answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SetupRoutes, type Deps } from '../src/homebridge-ui/routes.js';
import type { PanelShell } from '../src/setup/shell.js';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const KEYS_TEXT = JSON.stringify({ net_key: '11'.repeat(16), app_key: '22'.repeat(16), iv_index: 0, devices: [{ address: 31, name: 'Hall', role: 'light' }] });

function setup(overrides: Partial<Deps> = {}) {
  const storagePath = mkdtempSync(join(tmpdir(), 'hb-'));
  const calls: string[] = [];
  const shell: PanelShell & { closed: boolean } = {
    closed: false,
    run: async () => ({ code: 0, stdout: Buffer.alloc(0), stderr: '' }),
    close() {
      this.closed = true;
    },
  };
  const deps: Deps = {
    storagePath,
    discover: async () => [
      { id: 'a', host: '192.0.2.10', homeId: 'home-secret-1' },
      { id: 'b', host: '192.0.2.11', homeId: 'home-secret-1' },
      { id: 'c', host: '192.0.2.50', homeId: 'neighbour' },
    ],
    connect: async (host, password) => {
      calls.push(`connect ${host} ${password.length}`);
      if (password === 'wrong') throw new Error('the panel refused the password');
      return shell;
    },
    readMesh: async () => ({ text: KEYS_TEXT, devices: [{ address: 31, name: 'Hall', role: 'light' }] }),
    installAgent: async (_s, token, port) => {
      calls.push(`install ${token.length} ${port}`);
      return { active: true, log: 'listening on port 38765 (2 loads)' };
    },
    uninstallAgent: async () => void calls.push('uninstall'),
    isOpen: async (host, port) => host === '192.0.2.10' && port !== 22,
    helperStatus: async () => ({ running: true, socket: false }),
    helperCommand: () => "sudo sh '/x/tools/install-radio-service.sh' 'homebridge'",
    writeKeysFile: (dir, text) => {
      mkdirSync(join(dir, 'brilliant-local'), { recursive: true });
      const path = join(dir, 'brilliant-local', 'mesh.json');
      writeFileSync(path, text);
      return path;
    },
    versions: () => ({ plugin: '9.9.9', ui: '5.0.0' }),
    ...overrides,
  };
  return { routes: new SetupRoutes(deps), calls, shell, storagePath };
}

test('status: the radio service, each panel\'s agent and Root SSH, and the keys file\'s switches (never its keys)', async () => {
  const { routes, storagePath } = setup();
  const none = await routes.status({ panels: [{ host: '192.0.2.10' }, { host: 'bad host;' }] });
  assert.equal(none.ok, true);
  assert.deepEqual(none.helper, { running: true, socket: false });
  assert.match(String(none.helperCommand), /install-radio-service\.sh/);
  assert.deepEqual(none.panels, [{ host: '192.0.2.10', agent: true, rootSsh: false }, { host: 'bad host;', agent: false, rootSsh: false }]);
  assert.equal(none.switches, null);
  assert.equal(none.keysProblem, 'no keys file yet');
  mkdirSync(join(storagePath, 'brilliant-local'));
  writeFileSync(join(storagePath, 'brilliant-local', 'mesh.json'), KEYS_TEXT);
  const some = await routes.status({});
  assert.deepEqual(some.switches, [{ address: 31, name: 'Hall', role: 'light' }]);
  assert.doesNotMatch(JSON.stringify(some), /1111111111/);
});

test('discover: panels with their home told apart, never the home ids themselves', async () => {
  const { routes } = setup();
  const answer = await routes.discover();
  assert.deepEqual(answer.panels, [
    { host: '192.0.2.10', home: 1 },
    { host: '192.0.2.11', home: 1 },
    { host: '192.0.2.50', home: 2 },
  ]);
  assert.doesNotMatch(JSON.stringify(answer), /secret|neighbour/);
  const empty = await setup({ discover: async () => [] }).routes.discover();
  assert.match(empty.message, /No panels found/);
});

test('set up a panel: one login reads the switches (keys file written) and installs the agent; nothing secret comes back', async () => {
  const { routes, calls, shell } = setup();
  const answer = await routes.setUpPanel({ host: '192.0.2.10', password: 'emailed-pw', readSwitches: true });
  assert.equal(answer.ok, true, answer.message);
  assert.match(String(answer.token), /^[0-9a-f]{64}$/);
  assert.equal(answer.port, 38765);
  assert.equal(answer.agent, true);
  assert.deepEqual(answer.switches, [{ address: 31, name: 'Hall', role: 'light' }]);
  assert.ok(existsSync(String(answer.keysFile)));
  assert.equal(readFileSync(String(answer.keysFile), 'utf8'), KEYS_TEXT);
  assert.doesNotMatch(JSON.stringify(answer), /emailed-pw|1111111111|2222222222/);
  assert.match(answer.message, /Turn Root SSH off again/);
  assert.deepEqual(calls, ['connect 192.0.2.10 10', 'install 64 38765']);
  assert.ok(shell.closed);
});

test('set up a panel: the token in the settings is kept; a port is honoured; reading the switches is optional', async () => {
  const { routes, calls } = setup();
  const token = 'AB'.repeat(32);
  const answer = await routes.setUpPanel({ host: '192.0.2.11', password: 'x', token, port: 40000 });
  assert.equal(answer.token, token.toLowerCase());
  assert.equal(answer.switches, undefined);
  assert.deepEqual(calls.slice(-1), ['install 64 40000']);
});

test('set up a panel: bad input is refused before logging in; a failed login still closes nothing open and says why', async () => {
  const { routes, calls, shell } = setup();
  for (const body of [{ host: '192.0.2.10; reboot', password: 'x' }, { host: '', password: 'x' }, { host: '192.0.2.10', password: '' }, { host: '192.0.2.10', password: 'x', port: 70000 }]) {
    const answer = await routes.setUpPanel(body);
    assert.equal(answer.ok, false);
  }
  assert.deepEqual(calls, []);
  const wrong = await routes.setUpPanel({ host: '192.0.2.10', password: 'wrong' });
  assert.deepEqual([wrong.ok, wrong.message], [false, 'the panel refused the password']);
  const failing = setup({ installAgent: async () => Promise.reject(new Error('installing the agent failed: no space')) });
  const answer = await failing.routes.setUpPanel({ host: '192.0.2.10', password: 'x' });
  assert.equal(answer.message, 'installing the agent failed: no space');
  assert.ok(failing.shell.closed, 'the login is closed after a failure too');
  assert.equal(shell.closed, false);
});

test('report: versions, radio, settings and switches; never tokens, keys, passwords or addresses', async () => {
  const { routes, storagePath } = setup();
  mkdirSync(join(storagePath, 'brilliant-local'));
  const keysFile = join(storagePath, 'brilliant-local', 'mesh.json');
  writeFileSync(keysFile, KEYS_TEXT, { mode: 0o600 });
  const token = 'cd'.repeat(32);
  const answer = await routes.report({
    config: {
      mesh: { enabled: true, keysFile, hide: [50] },
      panels: { enabled: true, devices: [{ name: 'Panel 1', host: '192.0.2.10', token, motion: true }, { name: 'Panel 2', host: 'not valid!', token: 'x' }] },
    },
  });
  assert.equal(answer.ok, true);
  const text = String(answer.report);
  assert.match(text, /^homebridge-brilliant-local 9\.9\.9; Homebridge UI 5\.0\.0; Node\.js v/);
  assert.match(text, /Radio service: running, socket missing/);
  assert.match(text, /"keysFile":"<Homebridge storage>\/brilliant-local\/mesh\.json"/);
  assert.match(text, /Keys file: readable, mode 600, 1 switch\(es\)\n {2}31 light Hall/);
  assert.match(text, /panel 1: agent answers on port 38765, Root SSH off; token set; motion on/);
  assert.match(text, /panel 2: address not valid; token missing or not valid/);
  for (const secret of [token, '192.0.2.10', '1111111111', '2222222222', storagePath]) assert.ok(!text.includes(secret), `no ${secret}`);
});

test('remove an agent: logs in and removes it', async () => {
  const { routes, calls } = setup();
  const answer = await routes.removeAgent({ host: '192.0.2.10', password: 'x' });
  assert.equal(answer.ok, true);
  assert.deepEqual(calls, ['connect 192.0.2.10 1', 'uninstall']);
});

test('settings page: wired up in the schema and the package; builds its text with textContent, keeps nothing in the browser', () => {
  const schema = JSON.parse(readFileSync(join(root, 'config.schema.json'), 'utf8')) as { customUi?: boolean; customUiPath?: string };
  assert.equal(schema.customUi, true);
  assert.equal(schema.customUiPath, './dist/homebridge-ui');
  const page = readFileSync(join(root, 'src', 'homebridge-ui', 'public', 'index.html'), 'utf8');
  // Names come from the panel and the user: never parsed as HTML.
  assert.doesNotMatch(page, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  assert.doesNotMatch(page, /localStorage|sessionStorage|document\.cookie/);
  assert.match(page, /homebridge\.showSchemaForm\(\)/, 'the full settings form stays below the setup');
  for (const id of [...page.matchAll(/\$\('([a-z-]+)'\)/g)].map((m) => m[1])) assert.match(page, new RegExp(`id="${id}"`), `#${id} exists`);
  if (existsSync(join(root, 'dist'))) {
    assert.ok(existsSync(join(root, 'dist', 'homebridge-ui', 'server.js')));
    assert.ok(existsSync(join(root, 'dist', 'homebridge-ui', 'public', 'index.html')));
  }
});
