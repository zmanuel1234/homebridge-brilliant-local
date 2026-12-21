// The settings page's server (src/homebridge-ui): the answers it gives the page, with fake panels,
// network and radio. Passwords and keys must never come back in an answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runInNewContext } from 'node:vm';

import { parseSettings } from '../src/config.js';
import { SetupRoutes, type Deps } from '../src/homebridge-ui/routes.js';
import { LIMITS_FOLDER } from '../src/limits.js';
import { curveLevel as engineCurveLevel, EASES, SCALES, type Smoothing } from '../src/rules/curve.js';
import { RULES_TEST_FILE } from '../src/rules/state.js';
import { PANEL_SELF_KEYS, PANEL_SELF_RANGES } from '../src/panelSelf.js';
import { HostKeyChangedError, type PanelShell } from '../src/setup/shell.js';
import { readHostKeys, rememberHostKey } from '../src/setup/files.js';
import { SavedPasswords, PASSWORDS_FILE } from '../src/setup/passwords.js';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const KEYS_TEXT = JSON.stringify({ net_key: '11'.repeat(16), app_key: '22'.repeat(16), iv_index: 0, devices: [{ address: 31, name: 'Hall', role: 'light' }] });

function setup(overrides: Partial<Deps> = {}) {
  const storagePath = mkdtempSync(join(tmpdir(), 'hb-'));
  const calls: string[] = [];
  // The panel's SSH identity; a test may change it, as a panel update (or an impostor) would.
  const panel = { key: `SHA256:${'A'.repeat(43)}` };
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
      { id: 'a', host: '192.0.2.10', homeId: 'home-secret-1', label: 'Brilliant Control 4G (…d4e)' },
      { id: 'b', host: '192.0.2.11', homeId: 'home-secret-1', label: null },
      { id: 'c', host: '192.0.2.50', homeId: 'neighbour', label: null },
    ],
    connect: async (host, password, hostKey) => {
      if (hostKey && hostKey !== panel.key) {
        calls.push(`refused ${host}: identity changed`); // before the password is sent
        throw new HostKeyChangedError(panel.key);
      }
      calls.push(`connect ${host} ${password.length}`);
      if (password === 'wrong') throw new Error('the panel refused the password');
      shell.hostKey = panel.key;
      return shell;
    },
    knownHostKey: (host) => readHostKeys(storagePath)[host],
    rememberHostKey: (host, fingerprint) => rememberHostKey(storagePath, host, fingerprint),
    readPanelName: async () => 'Family Room Control',
    readMesh: async () => ({ text: KEYS_TEXT, devices: [{ address: 31, name: 'Hall', role: 'light' }] }),
    installAgent: async (_s, token, port) => {
      calls.push(`install ${token.length} ${port}`);
      return { active: true, log: 'listening on port 38765 (2 loads)' };
    },
    uninstallAgent: async () => void calls.push('uninstall'),
    isOpen: async (host, port) => host === '192.0.2.10' && port !== 22,
    helperStatus: async (adapter) => ({ running: true, socket: false, current: true, adapter: 'hci0', adapterOk: adapter === 'builtin', adapters: [{ name: 'hci0', usb: false }] }),
    helperCommand: (adapter) => `sudo sh '/x/tools/install-radio-service.sh' 'homebridge'${adapter === 'builtin' ? '' : ` '${adapter}'`}`,
    writeKeysFile: (dir, text) => {
      mkdirSync(join(dir, 'brilliant-local'), { recursive: true });
      const path = join(dir, 'brilliant-local', 'mesh.json');
      writeFileSync(path, text);
      return path;
    },
    panelLights: async () => [{ id: 'load-1', name: 'Study Wall Light' }, { id: 'load-2', name: 'Main Hallway Spare' }],
    versions: () => ({ plugin: '9.9.9', ui: '5.0.0' }),
    ...overrides,
  };
  return { routes: new SetupRoutes(deps), calls, shell, storagePath, panel };
}

test('panel identity: remembered at the first login, checked before the password after that; a change is accepted only when sent back', async () => {
  const { routes, calls, storagePath, panel } = setup();
  const body = { host: '192.0.2.10', password: 'pw', readSwitches: false, installAgent: true };
  assert.equal((await routes.setUpPanel(body)).ok, true);
  assert.deepEqual(readHostKeys(storagePath), { '192.0.2.10': panel.key });
  assert.equal((await routes.setUpPanel(body)).ok, true, 'the same identity: logs in');

  const first = panel.key;
  panel.key = `SHA256:${'B'.repeat(43)}`; // a panel update, or something else answering
  calls.length = 0;
  const changed = await routes.setUpPanel(body);
  assert.equal(changed.ok, false);
  assert.match(changed.message, /identity changed/);
  assert.equal(changed.hostKeyChanged, panel.key);
  assert.deepEqual(calls, ['refused 192.0.2.10: identity changed'], 'no password sent, nothing installed');
  assert.deepEqual(readHostKeys(storagePath), { '192.0.2.10': first }, 'the old identity is kept until accepted');

  assert.equal((await routes.setUpPanel({ ...body, acceptHostKey: 'SHA256:not-a-key' })).ok, false, 'only a real fingerprint is taken');
  const accepted = await routes.setUpPanel({ ...body, acceptHostKey: changed.hostKeyChanged });
  assert.equal(accepted.ok, true);
  assert.deepEqual(readHostKeys(storagePath), { '192.0.2.10': panel.key });
  const removed = await routes.removeAgent({ host: '192.0.2.10', password: 'pw', acceptHostKey: `SHA256:${'C'.repeat(43)}` });
  assert.equal(removed.hostKeyChanged, panel.key, 'removing the agent checks the identity too');
});

test('status: the radio service, each panel\'s agent and Root SSH, and the keys file\'s switches (never its keys)', async () => {
  const { routes, storagePath } = setup();
  const none = await routes.status({ panels: [{ host: '192.0.2.10' }, { host: 'bad host;' }] });
  assert.equal(none.ok, true);
  assert.deepEqual(none.helper, { running: true, socket: false, current: true, adapter: 'hci0', adapterOk: true, adapters: [{ name: 'hci0', usb: false }] });
  assert.match(String(none.helperCommand), /install-radio-service\.sh' 'homebridge'$/);
  // The adapter the page shows: the command and the check follow it; anything else is the default.
  const usb = await routes.status({ adapter: 'usb' });
  assert.equal((usb.helper as { adapterOk: boolean }).adapterOk, false);
  assert.match(String(usb.helperCommand), / 'usb'$/);
  assert.match(String((await routes.status({ adapter: "usb'; reboot" })).helperCommand), /'homebridge'$/);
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
    { host: '192.0.2.10', home: 1, label: 'Brilliant Control 4G (…d4e)' },
    { host: '192.0.2.11', home: 1, label: null },
    { host: '192.0.2.50', home: 2, label: null },
  ]);
  assert.doesNotMatch(JSON.stringify(answer), /secret|neighbour/);
  const empty = await setup({ discover: async () => [] }).routes.discover();
  assert.match(empty.message, /No panels found/);
});

test('set up a panel: one login reads the switches (keys file written) and installs the agent; nothing secret comes back', async () => {
  const { routes, calls, shell } = setup();
  const answer = await routes.setUpPanel({ host: '192.0.2.10', password: 'emailed-pw', readSwitches: true, readName: true });
  assert.equal(answer.ok, true, answer.message);
  assert.match(String(answer.token), /^[0-9a-f]{64}$/);
  assert.equal(answer.port, 38765);
  assert.equal(answer.agent, true);
  assert.equal(answer.panelName, 'Family Room Control');
  assert.deepEqual(answer.switches, [{ address: 31, name: 'Hall', role: 'light' }]);
  assert.ok(existsSync(String(answer.keysFile)));
  assert.equal(readFileSync(String(answer.keysFile), 'utf8'), KEYS_TEXT);
  assert.doesNotMatch(JSON.stringify(answer), /emailed-pw|1111111111|2222222222/);
  assert.match(answer.message, /turn Root SSH off again in the Brilliant app, press Save at the bottom/);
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
  assert.match(text, /Radio service: running, socket missing, helper current/);
  assert.match(text, /"keysFile":"<Homebridge storage>\/brilliant-local\/mesh\.json"/);
  assert.match(text, /Keys file: readable, mode 600, 1 switch\(es\)\n {2}31 light Hall/);
  assert.match(text, /panel 1: agent answers on port 38765, Root SSH off; token set; motion on/);
  assert.match(text, /panel 2: address not valid; token missing or not valid/);
  for (const secret of [token, '192.0.2.10', '1111111111', '2222222222', storagePath]) assert.ok(!text.includes(secret), `no ${secret}`);
  assert.match(text, /\nDetails: not read yet$/, 'before the plugin has read anything');
});

test('report: the Details tab\'s readings are in it as numbers, with any address taken out of an error', async () => {
  const { routes, storagePath } = setup();
  mkdirSync(join(storagePath, 'brilliant-local'));
  writeFileSync(join(storagePath, 'brilliant-local', 'device-details.json'), JSON.stringify({
    updated: '2026-12-01T10:00:00.000Z',
    panels: [
      { name: 'Hall panel', read: '2026-12-01T10:00:00.000Z', details: { sensor: { low: 14, high: 25, level: 7, levelOn: true, screen: true, lights: false }, temps: { cpu: 51.2, faceplateMin: 30.1, faceplateMax: 36.4, modules: [{ name: 'wifi', c: 44 }] }, meshLights: [], meshAll: [{ name: 'x', id: 'switch_config:abcdef0123456789', device: 'ble_mesh', vars: [{ k: 'secret', v: 'do-not-copy', s: false }] }] } },
      { name: 'Kitchen', read: null, error: 'connect ECONNREFUSED 192.0.2.77:38765' },
    ],
    switches: [
      { address: 31, name: 'Hall', companion: false, brilliant: null, values: { motionLow: 14, motionHigh: 25, motionScore: 7, motionDetected: false, temperature: 312, led: 500 }, read: null },
      { address: 33, name: 'Side', companion: true, brilliant: null, values: { motionLow: null }, read: null, error: 'no answer from fe80::1:2:3' },
    ],
  }));
  const text = String((await routes.report({ config: {} })).report);
  assert.match(text, /Details \(read 2026-12-01T10:00:00\.000Z\):/);
  assert.match(text, /panel Hall panel: motion 14\/25, level 7, reporting yes; cpu 51\.2 C, faceplate 30\.1 to 36\.4 C, 1 module\(s\); 0 light\(s\) with stored thresholds/);
  assert.match(text, /panel Kitchen: nothing read; error: connect ECONNREFUSED <address>:38765/);
  assert.match(text, /switch 31 Hall: motionLow 14, motionHigh 25, motionScore 7, motionDetected no, temperature 312, led 500/);
  assert.match(text, /switch 33 Side \(companion\): motionLow -, .*error: no answer from <address>/);
  for (const secret of ['192.0.2.77', 'fe80::1:2:3', 'do-not-copy', 'abcdef0123456789']) assert.ok(!text.includes(secret), `no ${secret}`);
});

test('set up a panel: when the agent fails after the switches were read, the keys file is still returned to be saved', async () => {
  const { routes } = setup({ installAgent: async () => Promise.reject(new Error('installing the agent failed: disk full')) });
  const answer = await routes.setUpPanel({ host: '192.0.2.10', password: 'x', readSwitches: true });
  assert.equal(answer.ok, false);
  assert.ok(existsSync(String(answer.keysFile)));
  assert.deepEqual(answer.switches, [{ address: 31, name: 'Hall', role: 'light' }]);
});

test('status: only a keys file the settings could use is read: in the plugin\'s storage folder, or the saved one', async () => {
  const { routes, storagePath } = setup();
  assert.match(String((await routes.status({ keysFile: '/etc/shadow' })).keysFile), /brilliant-local\/mesh\.json$/);
  const outside = join(mkdtempSync(join(tmpdir(), 'elsewhere-')), 'keys.json');
  writeFileSync(outside, KEYS_TEXT);
  assert.notEqual((await routes.status({ keysFile: outside })).keysFile, outside, 'a .json file elsewhere is not read');
  assert.notEqual((await routes.status({ keysFile: `${storagePath}/../${outside}` })).keysFile, `${storagePath}/../${outside}`);
  const climbing = `${storagePath}/..${outside.slice(outside.indexOf('/', 1))}`; // exists, through ".."
  assert.notEqual((await routes.status({ keysFile: climbing })).keysFile, climbing);
  writeFileSync(join(storagePath, 'config.json'), JSON.stringify({ platforms: [{ platform: 'BrilliantLocal', mesh: { keysFile: outside } }] }));
  const saved = await routes.status({ keysFile: outside });
  assert.equal(saved.keysFile, outside, 'the saved keys file is read wherever it is');
  assert.deepEqual(saved.switches, [{ address: 31, name: 'Hall', role: 'light' }]);
  const other = join(storagePath, 'auth.json'); // another file in Homebridge's storage
  writeFileSync(other, KEYS_TEXT);
  assert.notEqual((await routes.status({ keysFile: other })).keysFile, other);
  mkdirSync(join(storagePath, 'brilliant-local'), { recursive: true });
  const inside = join(storagePath, 'brilliant-local', 'other.json');
  writeFileSync(inside, KEYS_TEXT);
  assert.equal((await routes.status({ keysFile: inside })).keysFile, inside);
});

// ------------------------------------------------------------------ the page's settings edits

interface Edits {
  DEFAULT_PORT: number;
  freePanelName(c: Config, also?: string[]): string;
  nameTaken(c: Config, name: string, host: string): boolean;
  savePanel(c: Config, host: string, name: string, token: string, port: number): void;
  settingsKey(c: unknown, schema?: unknown): string;
  useKeysFile(c: Config, path: string): void;
  renameLight(c: Config, address: number, appName: string, value: string): void;
  setMotion(c: Config, address: number, on: boolean): void;
  setHidden(c: Config, address: number, hidden: boolean): void;
  renameMotion(c: Config, address: number, value: string, fallback: string): void;
  hideByIds(c: Config, host: string, loads: { id: string; name: string }[]): boolean;
  setPanelLightHidden(c: Config, host: string, light: string, hidden: boolean, id?: string): void;
  setPanelMotion(c: Config, host: string, on: boolean): void;
  detailsSummary(d: unknown): { text: string; missing: string[] };
  motionNowText(m: unknown, now: number): string;
  switchValueText(s: unknown, key: string, text: string, now: number): string;
  firmwareRows(fw: unknown): string[][];
  switchFirmwareRows(panels: unknown): string[][];
  lastMotionText(m: unknown, now: number): string;
  panelLevelText(m: unknown, sensor: unknown, now: number): string;
  motionLevelStateText(on: boolean, config: unknown, pausedHere: boolean): string;
  setRulesEnabled(c: Config, on: boolean): void;
  addRule(c: Config, light: string): void;
  removeRule(c: Config, i: number): void;
  moveProfile(c: Config, i: number, j: number, by: number): void;
  duplicateRule(c: Config, i: number): void;
  checkField(key: string, value: unknown): string;
  shadowedBy(c: Config, i: number, j: number): number;
  lineNotes(c: Config, i: number, j: number): Array<{ level: string; text: string }>;
  setRuleField(c: Config, i: number, key: string, value: unknown): void;
  addProfile(c: Config, i: number, from?: number): void;
  setProfileDay(c: Config, i: number, j: number, day: number, on: boolean): void;
  setProfileDays(c: Config, i: number, j: number, days: number[]): void;
  addAlsoLight(c: Config, i: number, light: string): void;
  addInput(c: Config, name: string): void;
  removeInput(c: Config, name: string, fromLines?: boolean): void;
  linesUsing(c: Config, name: string): string[];
  setLocation(c: Config, latitude: string, longitude: string): void;
  setSmoothing(c: Config, i: number | null, key: string, value: string): void;
  effectiveSmoothing(c: Config, i: number | null): { scale: string; ease: string; power: number; stepSeconds: number; maxStep?: number };
  curveLevel(sm: { scale: string; ease: string; power: number }, from: number, to: number, fraction: number): number;
  removeAlsoLight(c: Config, i: number, light: string): void;
  removeProfile(c: Config, i: number, j: number): void;
  setProfileField(c: Config, i: number, j: number, key: string, value: unknown): void;
  setProfileSensor(c: Config, i: number, j: number, name: string, on: boolean): void;
  profileHasSensor(p: unknown, sensor: { name: string; address: number }): boolean;
  panelReads(d: unknown): Record<string, string | null>;
  panelLedOfLight(meshAll: unknown, lightName: string): number | null;
  panelLightRows(d: unknown): { name: string; owner: string | null; low: number | null; high: number | null; led: number | null; lowSet: boolean; highSet: boolean }[];
  PANEL_SELF: { key: string; min: number; max: number; toggle?: boolean }[];
  panelSelfValues(d: unknown): Record<string, number | null>;
  selfShownCurrent(kept: { value?: number; read?: string | null; until?: number } | undefined, read: string | null): boolean;
  panelsReadSince(before: Record<string, string | null>, d: unknown): boolean;
}
type Config = Record<string, unknown>;
/** A value inside the settings, by a dotted path ("panels.devices.0.port"). */
const at = (c: unknown, path: string): unknown => path.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), c);

const edits = (() => {
  const sandbox: { BrilliantEdits?: Edits; BrilliantRanges?: unknown } = {};
  runInNewContext(readFileSync(join(root, 'src', 'homebridge-ui', 'public', 'ranges.js'), 'utf8'), sandbox);
  runInNewContext(readFileSync(join(root, 'src', 'homebridge-ui', 'public', 'edits.js'), 'utf8'), sandbox);
  return sandbox.BrilliantEdits!;
})();
const TOKEN_A = 'ab'.repeat(32);
const TOKEN_B = 'cd'.repeat(32);
const clean = (c: Config) => parseSettings(JSON.parse(JSON.stringify(c)) as Record<string, unknown>);

test('page edits: a fresh install set up from the card gives settings the plugin accepts without a single error', () => {
  const c: Config = { name: 'Brilliant Local' };
  edits.useKeysFile(c, '/var/lib/homebridge/brilliant-local/mesh.json');
  edits.savePanel(c, '192.0.2.10', edits.freePanelName(c), TOKEN_A, edits.DEFAULT_PORT);
  edits.savePanel(c, '192.0.2.11', edits.freePanelName(c), TOKEN_B, 40000);
  edits.renameLight(c, 31, 'Main Hallway Front', 'Hall');
  edits.setMotion(c, 31, true);
  edits.setMotion(c, 35, true);
  edits.setHidden(c, 50, true);
  const { settings, errors } = clean(c);
  assert.deepEqual(errors, []);
  assert.deepEqual(settings.panels.devices.map((d) => [d.name, d.port]), [['Panel 1', 38765], ['Panel 2', 40000]]);
  assert.equal(at(c, 'panels.devices.0.port'), undefined, 'the default port isn\'t written');
  assert.deepEqual(settings.mesh.lights, [{ address: 31, name: 'Hall' }]);
  assert.deepEqual(settings.mesh.motionSensors, [{ address: 31 }, { address: 35 }], 'sensors named after their light store no name');
  assert.deepEqual(settings.mesh.hide, [50]);
  assert.equal(settings.mesh.enabled, true);
});

test('page edits: everything else is kept: other panels, other entries, empty form rows, unknown fields', () => {
  const c: Config = {
    name: 'B', _bridge: { username: 'x' }, future: 1,
    mesh: { enabled: true, keysFile: '/k.json', lights: [{ address: 34, name: 'Ceiling Light', extra: true }, null], motionSensors: [{ address: 36, name: 'Stairs' }], hide: [60], companions: [35], pollSeconds: 60 },
    panels: { enabled: true, devices: [{ name: 'Family', host: '192.0.2.10', token: TOKEN_A, motion: true, hide: ['Spare'] }] },
  };
  const before = JSON.parse(JSON.stringify(c)) as Config;
  edits.savePanel(c, '192.0.2.11', 'Kitchen', TOKEN_B, 38765);
  edits.renameLight(c, 31, 'Hall', 'Hallway');
  edits.setMotion(c, 31, true);
  edits.setHidden(c, 50, true);
  assert.deepEqual(at(c, '_bridge'), at(before, '_bridge'));
  assert.equal(at(c, 'future'), 1);
  assert.deepEqual(at(c, 'panels.devices.0'), at(before, 'panels.devices.0'));
  assert.deepEqual((at(c, 'mesh.lights') as unknown[]).slice(0, 2), at(before, 'mesh.lights'));
  assert.deepEqual(at(c, 'mesh.motionSensors.0'), at(before, 'mesh.motionSensors.0'));
  assert.deepEqual(at(c, 'mesh.hide'), [50, 60]);
  assert.deepEqual(at(c, 'mesh.companions'), [35]);
  assert.equal(at(c, 'mesh.pollSeconds'), 60);
});

test('page edits: renaming back to the app\'s name removes the entry; a motion sensor named after the light follows it; extra fields stay', () => {
  const c: Config = { mesh: { lights: [{ address: 31, name: 'Hall', extra: 1 }], motionSensors: [{ address: 31, name: 'Hall Motion' }, { address: 36, name: 'Custom' }] } };
  edits.renameLight(c, 31, 'Main Hallway Front', 'Hallway');
  assert.deepEqual(at(c, 'mesh.lights'), [{ address: 31, name: 'Hallway', extra: 1 }]);
  assert.equal(at(c, 'mesh.motionSensors.0.name'), undefined, 'named after the light: no name stored, the default follows');
  assert.equal(at(c, 'mesh.motionSensors.1.name'), 'Custom', 'a custom name stays');
  edits.renameMotion(c, 31, 'Door', 'Hallway Motion');
  assert.equal(at(c, 'mesh.motionSensors.0.name'), 'Door');
  edits.renameMotion(c, 31, ' Hallway Motion ', 'Hallway Motion');
  assert.equal(at(c, 'mesh.motionSensors.0.name'), undefined, 'back to the default: nothing stored');
  edits.renameLight(c, 31, 'Main Hallway Front', ' Main Hallway Front ');
  assert.equal(at(c, 'mesh.lights'), undefined);
  edits.setMotion(c, 31, false);
  edits.setMotion(c, 36, false);
  assert.equal(at(c, 'mesh.motionSensors'), undefined);
  edits.setHidden(c, 5, true);
  edits.setHidden(c, 5, false);
  assert.equal(at(c, 'mesh.hide'), undefined);
});

test('page edits: panel names are never used twice; an existing panel keeps its token slot and name', () => {
  const c: Config = { panels: { devices: [{ name: 'Panel 1', host: '192.0.2.10', token: TOKEN_A, port: 40000 }] } };
  assert.equal(edits.freePanelName(c), 'Panel 2');
  assert.equal(edits.freePanelName(c, ['Panel 2']), 'Panel 3', 'not one already offered to another new panel');
  assert.equal(edits.nameTaken(c, 'panel 1', '192.0.2.11'), true);
  assert.equal(edits.nameTaken(c, 'Panel 1', '192.0.2.10'), false, 'its own name');
  edits.savePanel(c, '192.0.2.10', 'Panel 1', TOKEN_B, 38765);
  assert.deepEqual(at(c, 'panels.devices'), [{ name: 'Panel 1', host: '192.0.2.10', token: TOKEN_B }]);
});

test('page edits: a motion sensor (a companion\'s too) is renamed or added by address; an empty name falls back', () => {
  const c: Config = { mesh: { motionSensors: [{ address: 31, name: 'Hall Motion' }] } };
  edits.renameMotion(c, 31, ' Hallway Motion ', 'Hall Motion');
  edits.renameMotion(c, 35, 'Upstairs Motion', 'Stairs Pendant Upstairs Motion');
  edits.renameMotion(c, 37, '  ', 'Stairs Light Top Motion');
  edits.renameMotion(c, 39, 'Stairs Light Top Motion', 'Stairs Light Top Motion');
  // (objects made inside edits.js come from another realm: compare their JSON)
  assert.deepEqual(JSON.parse(JSON.stringify(at(c, 'mesh.motionSensors'))), [
    { address: 31, name: 'Hallway Motion' },
    { address: 35, name: 'Upstairs Motion' },
  ], 'an empty name or the default for a sensor that isn\'t listed adds no entry');
  assert.deepEqual(clean(c).errors.filter((e) => !e.includes('keysFile')), []);
});

test('page edits: renaming a panel keeps its old name as its id; a name or id in use by another panel is taken', () => {
  const c: Config = { panels: { devices: [{ name: 'Family Room', host: '192.0.2.10', token: TOKEN_A }, { name: 'Study', host: '192.0.2.11', token: TOKEN_B }] } };
  edits.savePanel(c, '192.0.2.10', 'Lounge', TOKEN_A, edits.DEFAULT_PORT);
  assert.equal(at(c, 'panels.devices.0.id'), 'Family Room');
  edits.savePanel(c, '192.0.2.10', 'Lounge Two', TOKEN_A, edits.DEFAULT_PORT);
  assert.equal(at(c, 'panels.devices.0.id'), 'Family Room', 'the first name stays the id');
  assert.equal(at(c, 'panels.devices.1.id'), undefined, 'a panel that was never renamed has none');
  assert.equal(edits.nameTaken(c, 'family room', '192.0.2.11'), true, 'another panel\'s id');
  assert.equal(edits.nameTaken(c, 'Family Room', '192.0.2.10'), false, 'its own');
  assert.equal(edits.freePanelName(c), 'Panel 1');
});

test('page edits: a panel\'s light is hidden by its id when known, and shown again whether listed by id or name', () => {
  const c: Config = { panels: { devices: [{ name: 'A', host: '192.0.2.10', token: TOKEN_A, hide: ['Old name'] }] } };
  edits.setPanelLightHidden(c, '192.0.2.10', 'Main Hallway Spare', true, 'load-2');
  assert.deepEqual(JSON.parse(JSON.stringify(at(c, 'panels.devices.0.hide'))), ['Old name', 'load-2']);
  edits.setPanelLightHidden(c, '192.0.2.10', 'Main Hallway Spare', false, 'LOAD-2');
  assert.deepEqual(JSON.parse(JSON.stringify(at(c, 'panels.devices.0.hide'))), ['Old name']);
});

test('page edits: the page knows the panels were read again by the plugin\'s own read times, not by its clock', () => {
  const d1 = { panels: [{ name: 'A', read: '2026-12-01T19:00:00.000Z' }, { name: 'B', read: null }] };
  const before = JSON.parse(JSON.stringify(edits.panelReads(d1))) as Record<string, string | null>;
  assert.deepEqual(before, { A: '2026-12-01T19:00:00.000Z', B: null });
  assert.equal(edits.panelsReadSince(before, d1), false, 'nothing was read again yet');
  assert.equal(edits.panelsReadSince(before, { panels: [{ name: 'A', read: '2026-12-01T19:00:05.000Z' }, { name: 'B', read: null }] }), false, 'one panel still waits');
  assert.equal(edits.panelsReadSince(before, { panels: [{ name: 'A', read: '2026-12-01T19:00:05.000Z' }, { name: 'B', read: '2026-12-01T19:00:06.000Z' }] }), true);
  assert.equal(edits.panelsReadSince(before, { panels: [{ name: 'A', read: '2026-12-01T19:00:00.000Z', error: 'timed out' }, { name: 'B', read: null, error: 'timed out' }] }), true, 'a panel with an error is not waited for');
  assert.equal(edits.panelsReadSince({}, { panels: [] }), true, 'no panels, nothing to wait for');
});

test('page edits: the status light the panel stores for a light\'s switch is found by the id they share', () => {
  const prefix = 'a'.repeat(16);
  const other = 'b'.repeat(16);
  const sw = (p: string, led: string) => ({ device: 'ble_mesh', id: `switch_config:${p}`, name: 'Hallway Living Test', vars: [{ k: 'status_light_max_brightness', v: led, s: true }] });
  const light = (p: string, name: string) => ({ device: 'ble_mesh', id: `${p}_light`, name, vars: [{ k: 'motion_low_threshold', v: '20', s: true }] });
  const all = [sw(prefix, '500'), sw(other, '700'), light(prefix, 'Halway Light'), light(other, 'Corridor Light')];
  assert.equal(edits.panelLedOfLight(all, 'Halway Light'), 500);
  assert.equal(edits.panelLedOfLight(all, 'Corridor Light'), 700);
  assert.equal(edits.panelLedOfLight(all, 'Nope'), null, 'no such light');
  assert.equal(edits.panelLedOfLight([...all, light(other, 'Halway Light')], 'Halway Light'), null, 'two lights with one name: not guessed');
  assert.equal(edits.panelLedOfLight(null, 'Halway Light'), null, 'an older agent has no list');
  assert.equal(edits.panelLedOfLight([sw(prefix, 'x'), light(prefix, 'L')], 'L'), null, 'not a number');
});

test("page edits: the panel's own settings as the panel shows them, and the ranges the page offers match the plugin's", () => {
  const d = { sensor: { low: 16, high: 42 }, panelAll: [{ id: 'hardware_peripheral', vars: [{ k: 'screen_brightness', v: '7' }, { k: 'output_volume', v: '49' }, { k: 'alert_volume', v: '' }, { k: 'muted', v: '0' }, { k: 'reboot_timeout_seconds', v: '-1' }] }, { id: 'faceplate_peripheral', vars: [{ k: 'screen_brightness', v: '3' }] }] };
  assert.deepEqual(JSON.parse(JSON.stringify(edits.panelSelfValues(d))), { motionLow: 16, motionHigh: 42, motionScore: null, brightness: 7, mediaVolume: 49, alertVolume: null });
  assert.deepEqual(JSON.parse(JSON.stringify(edits.panelSelfValues({ sensor: {} }))), { motionLow: null, motionHigh: null, motionScore: null, brightness: null, mediaVolume: null, alertVolume: null });
  assert.deepEqual(JSON.parse(JSON.stringify(edits.panelSelfValues(null))), { motionLow: null, motionHigh: null, motionScore: null, brightness: null, mediaVolume: null, alertVolume: null });
  // Motion level reporting is the panel's levelOn, as 1 or 0 (unknown from an older agent: not shown).
  assert.equal(edits.panelSelfValues({ sensor: { levelOn: true } }).motionScore, 1);
  assert.equal(edits.panelSelfValues({ sensor: { levelOn: false } }).motionScore, 0);
  assert.equal(edits.PANEL_SELF.find((r) => r.key === 'motionScore')?.toggle, true);
  assert.deepEqual(JSON.parse(JSON.stringify(edits.PANEL_SELF.map((r) => [r.key, r.min, r.max]))), PANEL_SELF_KEYS.map((k) => [k, PANEL_SELF_RANGES[k].min, PANEL_SELF_RANGES[k].max]));
});

test('page edits: the Details summary counts what was read and names what was not', () => {
  const clone = (x: { text: string; missing: string[] }) => ({ text: x.text, missing: [...x.missing] });
  assert.deepEqual(clone(edits.detailsSummary(null)), { text: '', missing: [] });
  const ok = { read: '2026-12-01T19:00:00.000Z' };
  const d = {
    panels: [{ name: 'Living Room Control', details: {} }, { name: 'Master Bedroom', details: {} }],
    switches: [{ name: 'A', ...ok }, { name: 'B', ...ok }, { name: 'C', ...ok }],
  };
  assert.deepEqual(clone(edits.detailsSummary(d)), { text: 'Read 2 of 2 panels and 3 of 3 switches.', missing: [] });
  const bad = {
    panels: [{ name: 'Kitchen', details: null, error: 'timed out' }],
    switches: [{ name: 'A', ...ok }, { name: 'B', ...ok, error: "didn't answer" }, { name: 'C', read: null }],
  };
  assert.deepEqual(clone(edits.detailsSummary(bad)), { text: 'Read 0 of 1 panel and 1 of 3 switches.', missing: ['Kitchen (panel)', 'B', 'C'] });
  assert.deepEqual(clone(edits.detailsSummary({ panels: [], switches: [{ name: 'A', ...ok }] })), { text: 'Read 1 of 1 switch.', missing: [] });
});

test('page edits: hide entries that are names become the ids of the lights that have that name, so same-named lights are told apart', () => {
  const loads = [{ id: 'l1', name: 'Spare' }, { id: 'l2', name: 'Twin' }, { id: 'l3', name: 'twin' }, { id: 'l4', name: 'Lamp' }];
  const c: Config = { panels: { devices: [{ name: 'A', host: '192.0.2.10', token: TOKEN_A, hide: ['spare', 'Twin', 'l4', 'Gone'] }] } };
  assert.equal(edits.hideByIds(c, '192.0.2.10', loads), true);
  assert.deepEqual(JSON.parse(JSON.stringify(at(c, 'panels.devices.0.hide'))), ['l1', 'l2', 'l3', 'l4', 'Gone'], 'a shared name becomes both ids; an id and an unknown name stay');
  assert.equal(edits.hideByIds(c, '192.0.2.10', loads), false, 'nothing more to do the second time');
  // Showing one of the two same-named lights leaves the other hidden
  edits.setPanelLightHidden(c, '192.0.2.10', 'Twin', false, 'l2');
  assert.deepEqual(JSON.parse(JSON.stringify(at(c, 'panels.devices.0.hide'))), ['l1', 'l3', 'l4', 'Gone']);
});

test('page edits: a panel\'s own light is hidden and shown again by name, case ignored; other panels untouched', () => {
  const c: Config = { panels: { devices: [{ name: 'A', host: '192.0.2.10', token: TOKEN_A, hide: ['Spare'] }, { name: 'B', host: '192.0.2.11', token: TOKEN_B }] } };
  edits.setPanelLightHidden(c, '192.0.2.10', 'Main Hallway Spare', true);
  edits.setPanelLightHidden(c, '192.0.2.10', 'spare', false);
  assert.deepEqual(JSON.parse(JSON.stringify(at(c, 'panels.devices.0.hide'))), ['Main Hallway Spare']);
  edits.setPanelLightHidden(c, '192.0.2.10', 'MAIN HALLWAY SPARE', false);
  assert.equal(at(c, 'panels.devices.0.hide'), undefined);
  assert.equal(at(c, 'panels.devices.1.hide'), undefined);
  edits.setPanelLightHidden(c, '192.0.2.99', 'X', true);
  assert.equal((at(c, 'panels.devices') as unknown[]).length, 2, 'an unknown panel is left alone');
});

test('page edits: a panel\'s motion sensor is turned on and off on that panel only', () => {
  const c: Config = { panels: { devices: [{ name: 'A', host: '192.0.2.10', token: TOKEN_A }, { name: 'B', host: '192.0.2.11', token: TOKEN_B, motion: true }] } };
  edits.setPanelMotion(c, '192.0.2.10', true);
  edits.setPanelMotion(c, '192.0.2.11', false);
  assert.equal(at(c, 'panels.devices.0.motion'), true);
  assert.equal(at(c, 'panels.devices.1.motion'), undefined);
  assert.deepEqual(clean(c).settings.panels.devices.map((d) => d.motion), [true, false]);
});

test('panel lights: listed from the panel\'s agent with the token in the settings; no token or a bad address is refused', async () => {
  const { routes } = setup();
  const answer = await routes.panelLights({ host: '192.0.2.10', token: 'ab'.repeat(32) });
  assert.deepEqual(answer.lights, ['Study Wall Light', 'Main Hallway Spare']);
  assert.deepEqual(answer.loads, [{ id: 'load-1', name: 'Study Wall Light' }, { id: 'load-2', name: 'Main Hallway Spare' }]);
  assert.match((await routes.panelLights({ host: '192.0.2.10' })).message, /no agent token yet/);
  assert.equal((await routes.panelLights({ host: 'x;y', token: 'ab'.repeat(32) })).ok, false);
});

test('set up a panel: switches only (no agent) reads the switches and installs nothing', async () => {
  const { routes, calls } = setup();
  const answer = await routes.setUpPanel({ host: '192.0.2.10', password: 'x', readSwitches: true, installAgent: false });
  assert.equal(answer.ok, true);
  assert.equal(answer.agent, undefined);
  assert.ok(answer.keysFile);
  assert.deepEqual(calls, ['connect 192.0.2.10 1']);
  assert.match(answer.message, /^Done: found 1 switches\./);
  const nothing = await routes.setUpPanel({ host: '192.0.2.10', password: 'x', installAgent: false });
  assert.match(nothing.message, /nothing to do/);
  assert.equal(calls.length, 1, 'no second login');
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
  const html = readFileSync(join(root, 'src', 'homebridge-ui', 'public', 'index.html'), 'utf8');
  const script = readFileSync(join(root, 'src', 'homebridge-ui', 'public', 'page.js'), 'utf8');
  const page = `${html}\n${script}`; // the markup and the script it loads
  assert.doesNotMatch(html, /<script>/, 'the page script is its own file, not inline');
  assert.match(html, /<script src="page\.js"><\/script>/);
  // Names come from the panel and the user: never parsed as HTML.
  assert.doesNotMatch(page, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  assert.doesNotMatch(page, /localStorage|sessionStorage|document\.cookie/);
  assert.match(page, /homebridge\.showSchemaForm\(\)/, 'the Settings tab shows the full settings form');
  assert.match(page, /homebridge\.hideSchemaForm\(\)/, 'the Setup tab hides it');
  assert.match(page, /<script src="ranges\.js"><\/script>\s*<script src="edits\.js"><\/script>/, "the ranges load before the edits and the page");
  assert.match(page, /id="tabSensors"/);
  assert.match(page, /ask\('\/limits'\)/);
  assert.match(page, /ask\('\/limits-request', body\)/);
  assert.match(page, /id="tabDetails"/);
  assert.doesNotMatch(page, /Samples between|Median filter|motionMinSamples|motionFilter/, 'the motion filter numbers are not on the page');
  assert.match(page, /value: st\.v \* 10/, 'the status light is typed on the app\'s 0-100 scale and sent as 0-1000');
  assert.doesNotMatch(page, /text: 'Undo|<strong>Undo<\/strong>/, 'no Undo buttons on the Sensors & tuning tab');
  assert.doesNotMatch(page, /id="tabTuning"/, 'tuning lives on the Sensors tab');
  assert.match(page, /let panelsSettling = 0;/, 'after a change the rows say the panels are updating, not that they differ');
  assert.match(page, /Panels: updating…/);
  assert.match(page, /The panels hold no copy under any of the plugin's switch names/, 'dim levels: a stale-name list says why, not that no light dims');
  assert.match(page, /renamed in the Brilliant app\? read the panels again on the Setup tab/, 'a switch not found on the panels hints at a rename');
  assert.match(page, /'Status light', 'Can be changed'/, 'the panel\'s copy table shows the status light too');
  assert.match(page, /const summary = edits\.detailsSummary\(details\)/, 'the Details tab says what was read');
  assert.match(page, /const rowSays = new Map\(\)/, 'the answer to a change stays next to the switch it was for');
  assert.match(page, /rowSays\.get\(s\.address\)/, 'and is drawn with that switch\'s row');
  assert.doesNotMatch(page, /<span class="badge bg-warning text-dark">Experimental/i, 'nothing on the page is marked experimental');
  assert.match(script, /'Switches: ' \+/, 'dim levels: one row per light, with the switches that control it underneath');
  assert.match(script, /config\.nameSuffixOn === false/, 'dim levels: a companion row carries the name word too');
  assert.match(script, /hiddenHere\.includes/, 'dim levels: a panel light hidden in the settings is not listed');
  assert.match(script, /bl-word-on/, 'setup table: the name word has its tickbox and field above the switches');
  assert.match(script, /Read switches and reinstall agent[\s\S]*Tick an option first/, 'setup: the panel button says what it will do with the two ticks');
  assert.match(script, /'switch: ' \+ switchName/, 'sensor table: a row names its switch in the Brilliant app under the sensor name');
  assert.match(script, /const withWord = /, 'setup table: the starting names carry the name word, as the plugin names them');
  assert.match(script, /s\.switchName\.replace\(\/\\s\+switch\$\/i/, 'setup table: a motion sensor starts from its switch\'s name');
  assert.match(script, /sw\.lightSwitch/, 'dim levels: a companion finds the switch with its light');
  assert.match(script, /action: 'load', load, key, value/, 'dim levels: a panel light\'s range is changed through the panel-self request with its light');
  assert.match(script, /'on ' \+ p\.name/, 'dim levels: the panels\' own lights are listed with their panel');
  assert.match(page, /<h5 class="card-title mb-1">Dim levels<\/h5>/, 'the dim levels card has a plain title');
  assert.doesNotMatch(page, /Needs Keep the panels|what it does isn't confirmed/, 'the old intro wording is gone');
  assert.match(page, /ask\('\/tuning'\)/);
  assert.match(page, /ask\('\/tuning-request', body\)/);
  assert.match(page, /ask\('\/details'\)/);
  assert.match(page, /ask\('\/details-request'\)/);
  const server = readFileSync(join(root, 'src', 'homebridge-ui', 'server.ts'), 'utf8');
  assert.ok(!server.includes('/var/lib/homebridge'), 'the page never guesses a storage folder');
  assert.match(server, /onRequest\('\/limits'/);
  assert.match(server, /onRequest\('\/limits-request'/);
  assert.match(server, /onRequest\('\/tuning'/);
  assert.match(server, /onRequest\('\/tuning-request'/);
  assert.match(server, /onRequest\('\/details'/);
  assert.match(server, /onRequest\('\/details-request'/);
  for (const id of [...page.matchAll(/\$\('([a-z-]+)'\)/g)].map((m) => m[1])) assert.match(page, new RegExp(`id="${id}"`), `#${id} exists`);
  if (existsSync(join(root, 'dist'))) {
    assert.ok(existsSync(join(root, 'dist', 'homebridge-ui', 'server.js')));
    assert.ok(existsSync(join(root, 'dist', 'homebridge-ui', 'public', 'index.html')));
    assert.ok(existsSync(join(root, 'dist', 'homebridge-ui', 'public', 'ranges.js')));
    assert.ok(existsSync(join(root, 'dist', 'homebridge-ui', 'public', 'edits.js')));
    assert.ok(existsSync(join(root, 'dist', 'homebridge-ui', 'public', 'page.js')));
  }
});

test('settings page: a new user is told what is optional and what comes after step 2; the empty tabs link back to Setup', () => {
  const html = readFileSync(join(root, 'src', 'homebridge-ui', 'public', 'index.html'), 'utf8');
  const script = readFileSync(join(root, 'src', 'homebridge-ui', 'public', 'page.js'), 'utf8');
  assert.match(html, /panel agent[^<]*adds the panels' own lights[^<]*optional \(under/, 'the intro says which part is optional');
  assert.match(html, /<strong>Install the agent<\/strong> to only read the switches/, 'and where to untick it');
  assert.match(script, /Your switches appear here once a panel has been set up[^']*Then press Save at the bottom and restart the plugin\\'s child bridge/, 'step 3 says what comes next');
  assert.doesNotMatch(script, /hideByIds\(config, host/, 'reading a panel\'s lights never saves: that showed "not saved yet" on every page load');
  assert.match(script, /edits\.hideByIds\(c, host, r\.lights\);\s*edits\.setPanelLightHidden\(c, host/, 'hide entries become ids together with the change the user makes');
  assert.ok((script.match(/tabLink\('setup'/g) ?? []).length >= 3, 'each empty reading points back to the Setup tab');
  assert.match(script, /tabLink\('settings', 'Settings tab'\)/);
});

test('settings page: tabs are real tabs, the long waits show no blocking spinner, and redraws keep the keyboard', () => {
  const html = readFileSync(join(root, 'src', 'homebridge-ui', 'public', 'index.html'), 'utf8');
  const script = readFileSync(join(root, 'src', 'homebridge-ui', 'public', 'page.js'), 'utf8');
  // Every tab button is a tab, and the ones with a panel point at it.
  for (const m of html.matchAll(/<button[^>]*id="tab[A-Za-z]+"[^>]*>/g)) {
    assert.match(m[0], /role="tab"/);
    assert.match(m[0], /aria-selected="(true|false)"/);
    const controls = /aria-controls="([^"]+)"/.exec(m[0]);
    if (controls) assert.match(html, new RegExp(`id="${controls[1]}"[^>]*role="tabpanel"`), `#${controls[1]} is a tab panel`);
  }
  // The waits for the plugin (up to 90-180 s) show a line with a Cancel button, not Homebridge's overlay.
  for (const fn of ['limitsRequest', 'detailsRequest', 'tuningRequest']) {
    const body = script.slice(script.indexOf(`async function ${fn}(`), script.indexOf('\n  }\n', script.indexOf(`async function ${fn}(`)));
    assert.ok(body.length > 100, `${fn} found`);
    assert.doesNotMatch(body, /showSpinner|hideSpinner/, `${fn} has no blocking spinner`);
    assert.match(body, /cancelWait/, `${fn} can be cancelled`);
  }
  assert.match(html, /class="[^"]*bl-cancel/);
  // A save redraws a box; the control with the keyboard keeps it.
  for (const box of ['bl-panels', 'bl-switches', 'bl-limits', 'bl-panelcopy-box']) assert.match(script, new RegExp(`keepFocus\\(\\$\\('${box}'\\)`), `${box} is redrawn keeping the keyboard`);
  // The page is tabs now: no text sends people to a "Setup card" or a "Tuning tab" that isn't there.
  const schemaText = readFileSync(join(root, 'config.schema.json'), 'utf8');
  for (const text of [html, script, schemaText]) assert.doesNotMatch(text, /Setup card|Tuning tab/);
  assert.match(script, /remember: false, rememberTouched: false/, 'a panel\'s password is not kept unless asked (or one is already kept)');
  assert.match(script, /el\('details', \{ class: 'mt-2' \}\);\n\s+const gist/, 'each panel on the Details tab is a fold');
  assert.match(html, /id="bl-problem"/);
  assert.match(html, /<ol class="small bl-muted mb-2">/, 'the panel steps are a short list, not a paragraph');
  assert.match(script, /fw-semibold mb-1', text: 'Motion sensor'/, 'a panel\'s lights and its motion sensor are two headed columns');
  assert.doesNotMatch(script, /form-check-inline/, 'one checkbox per line, not a run of inline ones');
  assert.match(script, /createTextNode\('Options'\)/, 'the less used choices for a panel sit in an Options fold');
  assert.match(script, /r\.optionsOpen = true; \/\/ the message is about the ticks in the fold/, 'a message about the ticks opens the fold');
  assert.match(html, /<summary>How it works<\/summary>/, 'the Sensors tab keeps its detail behind a fold');
  const schema = JSON.parse(schemaText) as { schema: { properties: { mesh: { properties: { pollSeconds: Record<string, unknown> } } } } };
  assert.deepEqual(schema.schema.properties.mesh.properties.pollSeconds.not, { minimum: 1, maximum: 29 }, 'the form rejects the poll times the plugin ignores');
  assert.match(html, /id="bl-unsaved"/);
  assert.match(script, /showUnsaved\(false\);/, 'a change from this page shows the unsaved note, only when the settings differ from those saved');
  assert.match(script, /const savedKey = newBlock \? null : edits\.settingsKey\(config, schema\);/, 'the saved settings are kept as the page opens (none on a new install), with the schema defaults');
  assert.match(script, /edits\.settingsKey\(config, schema\) !== savedKey/, 'compared with the schema defaults');
  assert.match(script, /homebridge\.getPluginConfigSchema\(\)/, "the schema is read for its defaults");
  assert.match(script, /showUnsaved\(true\);/, 'a change undone on the Settings tab takes the note away');
  assert.doesNotMatch(script, /delete c\.(nameSuffix|motionRules)\b/, 'a top-level key is never deleted: Homebridge would keep it');
});

test('set up a panel: the panel\'s name is read only when asked (a new panel), not on a reinstall', async () => {
  let reads = 0;
  const { routes } = setup({ readPanelName: async () => (reads++, 'Family Room Control') });
  const reinstall = await routes.setUpPanel({ host: '192.0.2.10', password: 'x' });
  assert.equal(reinstall.panelName, undefined);
  assert.equal(reads, 0);
});

test('saved passwords: kept only after a login worked and when asked, used when none is typed, never sent back, forgotten on request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-pw-'));
  const { routes, calls } = setup({ passwords: new SavedPasswords(dir) });
  const body = { host: '192.0.2.10', readSwitches: false, installAgent: true };
  // A password the panel refuses is not kept.
  assert.equal((await routes.setUpPanel({ ...body, password: 'wrong' })).ok, false);
  assert.equal(existsSync(join(dir, PASSWORDS_FILE)), false);
  // "Don't remember": not kept either.
  assert.equal((await routes.setUpPanel({ ...body, password: 'secret-1', remember: false })).ok, true);
  assert.equal(existsSync(join(dir, PASSWORDS_FILE)), false);
  // Remembered by default after a working login: private file; the answers never contain it.
  const first = await routes.setUpPanel({ ...body, password: 'secret-1' });
  assert.equal(first.ok, true);
  assert.equal(statSync(join(dir, PASSWORDS_FILE)).mode & 0o777, 0o600);
  const status = await routes.status({ panels: [{ host: '192.0.2.10' }] });
  assert.deepEqual(status.savedPasswords, ['192.0.2.10']);
  assert.doesNotMatch(JSON.stringify([first, status]), /secret-1/);
  // No password typed: the kept one logs in (connect saw a 8-character password).
  calls.length = 0;
  assert.equal((await routes.setUpPanel(body)).ok, true);
  assert.ok(calls.includes('connect 192.0.2.10 8'));
  assert.equal((await routes.removeAgent({ host: '192.0.2.10' })).ok, true);
  // A kept password the panel now refuses says so, and typing the right one replaces it.
  writeFileSync(join(dir, PASSWORDS_FILE), JSON.stringify({ '192.0.2.10': 'wrong' }));
  const refused = await routes.setUpPanel(body);
  assert.equal(refused.ok, false);
  assert.match(String(refused.message), /saved password/);
  assert.equal((await routes.setUpPanel({ ...body, password: 'new-secret' })).ok, true);
  assert.equal(new SavedPasswords(dir).get('192.0.2.10'), 'new-secret');
  // Forget.
  assert.equal(routes.forgetPassword({ host: '192.0.2.10' }).ok, true);
  const none = await routes.setUpPanel(body);
  assert.equal(none.ok, false);
  assert.match(String(none.message), /enter the panel's root password/);
  assert.deepEqual((await routes.status({ panels: [] })).savedPasswords, []);
  // Too long, or for a host that isn't a host: refused.
  assert.equal((await routes.setUpPanel({ ...body, password: 'x'.repeat(300) })).ok, false);
  assert.equal(routes.forgetPassword({ host: 'not a host!' }).ok, false);
});

test('saved passwords: only for a known, unchanged panel identity; same host in any case; remember:false forgets the old one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-pw-'));
  const passwords = new SavedPasswords(dir);
  const { routes, calls, panel } = setup({ passwords });
  const body = { host: '192.0.2.10', readSwitches: false, installAgent: true };
  // A saved password for a panel whose identity isn't known yet (lost host keys, a new address) is not sent.
  passwords.set('192.0.2.10', 'saved-1');
  const unknown = await routes.setUpPanel(body);
  assert.equal(unknown.ok, false);
  assert.match(String(unknown.message), /type its root password/);
  assert.ok(!calls.some((c) => c.startsWith('connect')), 'no login was tried');
  // Typed once: the identity is now known, and the kept one works with no typing.
  assert.equal((await routes.setUpPanel({ ...body, password: 'typed-1' })).ok, true);
  calls.length = 0;
  assert.equal((await routes.setUpPanel(body)).ok, true);
  assert.ok(calls.includes('connect 192.0.2.10 7'));
  // The identity changed and the page sends the new one back, with no password typed: still not sent.
  panel.key = `SHA256:${'B'.repeat(43)}`;
  calls.length = 0;
  const changed = await routes.setUpPanel(body);
  assert.equal(changed.ok, false);
  assert.ok(typeof changed.hostKeyChanged === 'string');
  const accepted = await routes.setUpPanel({ ...body, acceptHostKey: panel.key });
  assert.equal(accepted.ok, false);
  assert.match(String(accepted.message), /type its root password/);
  assert.ok(!calls.some((c) => c.startsWith('connect 192.0.2.10 7')), 'the kept password never went to the new identity');
  // A typed password with Remember unticked is used once and an older kept one is forgotten.
  assert.equal((await routes.setUpPanel({ ...body, password: 'typed-2', remember: false, acceptHostKey: panel.key })).ok, true);
  assert.equal(passwords.get('192.0.2.10'), null);
  // The wrong kept password on a removal says that it was the kept one.
  writeFileSync(join(dir, PASSWORDS_FILE), JSON.stringify({ '192.0.2.10': 'wrong' }));
  const removal = await routes.removeAgent({ host: '192.0.2.10' });
  assert.equal(removal.ok, false);
  assert.match(String(removal.message), /saved password/);
});

test('saved passwords file: no inherited names, newest kept when full, always private, never echoed by the keys-file reader', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-pw-'));
  const passwords = new SavedPasswords(dir);
  assert.equal(passwords.get('constructor'), null);
  assert.equal(passwords.get('toString'), null);
  passwords.forget('constructor');
  assert.equal(existsSync(join(dir, PASSWORDS_FILE)), false, 'forgetting something not there writes nothing');
  for (let i = 1; i <= 17; i++) {
    passwords.set(`h${i}.example`, `pw${i}`);
    if (i === 16) passwords.set('h1.example', 'pw1-again'); // saved again: now the newest
  }
  assert.equal(passwords.hosts().length, 16);
  assert.equal(passwords.get('h1.example'), 'pw1-again', 'the one saved again was not the one dropped');
  assert.equal(passwords.get('h2.example'), null, 'the least recently saved went');
  assert.equal(passwords.get('H17.EXAMPLE'), 'pw17', 'looked up in any case');
  // An existing file with open permissions is replaced by a private one.
  chmodSync(join(dir, PASSWORDS_FILE), 0o644);
  passwords.set('h18.example', 'pw18');
  assert.equal(statSync(join(dir, PASSWORDS_FILE)).mode & 0o777, 0o600);
  // The status route's keys-file reader, pointed at this file, shows no content.
  const storage = mkdtempSync(join(tmpdir(), 'hb-st-'));
  mkdirSync(join(storage, 'brilliant-local'), { recursive: true });
  writeFileSync(join(storage, 'brilliant-local', PASSWORDS_FILE), JSON.stringify({ devices: 'pw-leak-check', 'a.example': 'pw-leak-check' }));
  const { routes } = setup({ storagePath: storage });
  const status = await routes.status({ panels: [], keysFile: join(storage, 'brilliant-local', PASSWORDS_FILE) });
  assert.doesNotMatch(JSON.stringify(status), /pw-leak-check/);
});

test('settings page: a change that took stays shown until the panel was read well after it', () => {
  const at = Date.parse('2026-12-01T12:00:00.000Z');
  const kept = { value: 0, read: '2026-12-01T11:59:00.000Z', until: at + 5000 };
  assert.equal(edits.selfShownCurrent(undefined, '2026-12-01T12:10:00.000Z'), false);
  assert.equal(edits.selfShownCurrent(kept, null), true, 'not read yet');
  assert.equal(edits.selfShownCurrent(kept, '2026-12-01T11:59:00.000Z'), true, 'the same old reading');
  assert.equal(edits.selfShownCurrent(kept, '2026-12-01T12:00:03.000Z'), true, 'a reading that finished just after the change may show a half-done state');
  assert.equal(edits.selfShownCurrent(kept, '2026-12-01T12:00:06.000Z'), false, 'read well after: what the panel says counts');
  assert.equal(edits.selfShownCurrent(kept, '2026-12-01T12:00:05.000Z'), true, 'exactly at the limit is still too early');
  assert.equal(edits.selfShownCurrent({ ...kept, read: null }, '2026-12-01T12:00:05.001Z'), false);
  assert.equal(edits.selfShownCurrent(kept, 'not a date'), false, 'an unreadable time never keeps a value forever');
  // Without a time for the change (older plugin): any newer reading counts.
  assert.equal(edits.selfShownCurrent({ value: 3, read: 'a', until: 0 }, 'a'), true);
  assert.equal(edits.selfShownCurrent({ value: 3, read: 'a', until: 0 }, 'b'), false);
});

test('rules tab: its edits give settings the plugin accepts, keep everything else, and an empty box means the default', () => {
  const c: Config = { name: 'Brilliant Local', other: { keep: true } };
  edits.setRulesEnabled(c, true);
  edits.addRule(c, 'Hallway');
  edits.setProfileSensor(c, 0, 0, 'Entrance motion', true);
  edits.setProfileSensor(c, 0, 0, 'entrance MOTION', true); // once only
  edits.setProfileField(c, 0, 0, 'when', 'clock');
  edits.setProfileField(c, 0, 0, 'from', '19:00');
  edits.setProfileField(c, 0, 0, 'to', '06:00');
  edits.setProfileField(c, 0, 0, 'brightness', '40');
  edits.setRuleField(c, 0, 'holdMinutes', '2.5');
  edits.setRuleField(c, 0, 'stayOffMinutes', '1.5');
  assert.equal(edits.checkField('stayOffMinutes', ''), '', 'empty is fine: no stay-off time');
  assert.notEqual(edits.checkField('stayOffMinutes', '0.1'), '');
  edits.setRuleField(c, 0, 'rampMinutes', '10');
  assert.equal(edits.checkField('rampMinutes', ''), '', 'empty is fine: no gradual change');
  assert.equal(edits.checkField('rampMinutes', '60'), '');
  assert.notEqual(edits.checkField('rampMinutes', '61'), '');
  assert.notEqual(edits.checkField('rampMinutes', '2.5'), '');
  edits.setRuleField(c, 0, 'rampHand', true);
  edits.addProfile(c, 0);
  edits.setProfileSensor(c, 0, 1, 'Hall motion', true);
  edits.setProfileField(c, 0, 0, 'holdMinutes', '20');
  const errors = clean(c).errors;
  assert.deepEqual(errors, []);
  const parsed = clean(c).settings.motionRules;
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.rules[0].holdMinutes, 2.5);
  assert.equal(parsed.rules[0].stayOffMinutes, 1.5);
  assert.equal(parsed.rules[0].rampMinutes, 10);
  assert.equal(parsed.rules[0].rampHand, true);
  edits.setRuleField(c, 0, 'rampHand', false);
  assert.equal(clean(c).settings.motionRules.rules[0].rampHand, undefined, 'unticked: the key is gone');
  edits.setRuleField(c, 0, 'rampHand', true);
  edits.setRuleField(c, 0, 'rampMinutes', '');
  assert.equal('rampHand' in (c.motionRules as { rules: object[] }).rules[0], false, 'no change time: the tick box goes too');
  edits.setRuleField(c, 0, 'rampMinutes', '10');
  assert.equal(parsed.rules[0].profiles.length, 2);
  assert.deepEqual(parsed.rules[0].profiles[0].sensors, ['Entrance motion']);
  assert.equal(parsed.rules[0].profiles[0].brightness, 40);
  assert.equal(parsed.rules[0].profiles[0].holdMinutes, 20);
  assert.equal(parsed.rules[0].profiles[1].holdMinutes, undefined, 'a profile with none uses the rule\'s');
  assert.deepEqual(c.other, { keep: true });
  // Emptied boxes are taken out, so the defaults apply; a ticked sensor listed by address counts as ticked.
  edits.setRuleField(c, 0, 'holdMinutes', '');
  edits.setProfileField(c, 0, 0, 'brightness', '');
  edits.setProfileField(c, 0, 0, 'holdMinutes', '');
  assert.equal('holdMinutes' in (c.motionRules as { rules: object[] }).rules[0], false);
  assert.equal('holdMinutes' in (c.motionRules as { rules: Array<{ profiles: object[] }> }).rules[0].profiles[0], false);
  assert.deepEqual(clean(c).errors, []);
  assert.equal(edits.profileHasSensor({ sensors: [7] }, { name: 'Entrance motion', address: 7 }), true);
  assert.equal(edits.profileHasSensor({ sensors: ['Entrance motion'] }, { name: 'Entrance', address: 7, names: ['Entrance', 'Entrance motion'] } as never), true, 'any name the plugin accepts counts');
  assert.equal(edits.profileHasSensor({ sensors: ['Other'] }, { name: 'Entrance motion', address: 7 }), false);
  // Order matters (the first profile that fits wins): moving swaps neighbours and stops at the ends.
  const order = () => JSON.stringify((c.motionRules as { rules: Array<{ profiles: Array<{ sensors: string[] }> }> }).rules[0].profiles.map((x) => x.sensors[0]));
  edits.moveProfile(c, 0, 0, 1);
  assert.equal(order(), '["Hall motion","Entrance motion"]');
  edits.moveProfile(c, 0, 0, -1);
  edits.moveProfile(c, 0, 1, 1);
  assert.equal(order(), '["Hall motion","Entrance motion"]', 'the ends stay put');
  edits.removeProfile(c, 0, 1);
  edits.removeRule(c, 0);
  assert.equal(JSON.stringify((c.motionRules as { rules: unknown[] }).rules), '[]');
  assert.throws(() => edits.setRuleField(c, 3, 'light', 'x'));
  edits.addRule(c, '');
  assert.throws(() => edits.setRuleField(c, 0, 'rm', 'x'), /not a rule setting/);
});

test('rules tab: the page reads what the plugin published (and only a file that has the right shape)', () => {
  const { routes, storagePath } = setup();
  assert.equal((routes.rules() as unknown as { state: unknown }).state, null);
  mkdirSync(join(storagePath, 'brilliant-local'), { recursive: true });
  writeFileSync(join(storagePath, 'brilliant-local', 'motion-rules.json'), '{"nope":1}');
  assert.equal((routes.rules() as unknown as { state: unknown }).state, null);
  const state = { updated: 'x', enabled: true, lights: [{ address: 5, name: 'Hallway', names: ['Hallway'] }], sensors: [], rules: [], problems: [], sun: null };
  writeFileSync(join(storagePath, 'brilliant-local', 'motion-rules.json'), JSON.stringify(state));
  assert.equal(JSON.stringify((routes.rules() as unknown as { state: unknown }).state), JSON.stringify({ ...state, motion: [], brilliant: [], records: [] }), 'an older state file: nothing known about Brilliant or recent motion');
  const good = { at: 1796425231000, source: 'Hallway', light: 'Hall', outcome: 'switching on', count: 2 };
  writeFileSync(join(storagePath, 'brilliant-local', 'motion-rules.json'), JSON.stringify({ ...state, motion: [good, { at: 'x', source: 1 }, null, 'no', { ...good, count: '2' }] }));
  assert.deepEqual((routes.rules() as unknown as { state: { motion: unknown[] } }).state.motion, [good], 'only well-formed motion lines reach the page');
  writeFileSync(join(storagePath, 'brilliant-local', 'motion-rules.json'), JSON.stringify({ ...state, motion: 'nope' }));
  assert.deepEqual((routes.rules() as unknown as { state: { motion: unknown[] } }).state.motion, []);
  writeFileSync(join(storagePath, 'brilliant-local', 'motion-rules.json'), JSON.stringify(state));
  const html = readFileSync(join(root, 'src', 'homebridge-ui', 'public', 'index.html'), 'utf8');
  const script = readFileSync(join(root, 'src', 'homebridge-ui', 'public', 'page.js'), 'utf8');
  assert.match(html, /id="tabRules"[^>]*aria-controls="bl-rules"/);
  assert.match(script, /ask\('\/rules'\)/);
  assert.match(html, /id="bl-rules-motion"/);
  assert.match(script, /function renderMotionList/);
  assert.doesNotMatch(script, /bl-rules-motion'\)\.innerHTML/);
  assert.match(readFileSync(join(root, 'src', 'homebridge-ui', 'server.ts'), 'utf8'), /onRequest\('\/rules'/);
});

test('rules tab: Brilliant\'s own motion lighting is listed for every light, with its window worded as the app words it', () => {
  const html = readFileSync(join(root, 'src', 'homebridge-ui', 'public', 'index.html'), 'utf8');
  const script = readFileSync(join(root, 'src', 'homebridge-ui', 'public', 'page.js'), 'utf8');
  assert.match(html, /id="bl-rules-brilliant"/);
  assert.match(script, /function renderBrilliantList/);
  assert.match(script, /type === 1 \? 'sunrise' \+ offset : type === 2 \? 'sunset' \+ offset/);
  assert.match(script, /No record from any panel for/);
  assert.match(script, /hours not read/);
  assert.match(script, /older than beta\.54/);
  assert.match(script, /kind not read/);
  assert.doesNotMatch(script, /bl-rules-brilliant'\)\.innerHTML/);
});

test('report: a keys file outside the plugin\'s folder and the saved settings is not opened', async () => {
  const { routes, storagePath } = setup();
  const elsewhere = join(storagePath, 'elsewhere.json');
  writeFileSync(elsewhere, KEYS_TEXT, { mode: 0o600 });
  const text = String((await routes.report({ config: { mesh: { enabled: true, keysFile: elsewhere } } })).report);
  assert.match(text, /Keys file: not checked here/);
  assert.doesNotMatch(text, /Keys file: readable/);
});

test('rules tab: a new profile can start as a copy, a rule can be duplicated, fields are checked, and a profile that can never apply is found', () => {
  const c: Config = {};
  edits.addRule(c, 'Hallway');
  edits.setProfileSensor(c, 0, 0, 'Hall motion', true);
  edits.setProfileField(c, 0, 0, 'name', 'Night');
  edits.setProfileField(c, 0, 0, 'brightness', '50');
  edits.addProfile(c, 0, 0);
  const rules = () => (c.motionRules as { rules: Array<{ light: string; preview?: boolean; profiles: Array<{ name: string; sensors: string[]; brightness?: number }> }> }).rules;
  assert.equal(rules()[0].profiles[1].name, 'Night (copy)');
  assert.equal(rules()[0].profiles[1].brightness, 50);
  assert.equal(rules()[0].profiles[1].sensors[0], 'Hall motion');
  edits.setProfileSensor(c, 0, 1, 'Hall motion', false);
  assert.equal(rules()[0].profiles[0].sensors.length, 1, 'a copy does not share its sensor list with the original');
  edits.addProfile(c, 0);
  assert.equal(rules()[0].profiles[2].sensors.length, 0, 'blank when no source is given');
  edits.addProfile(c, 0, 9);
  assert.equal(rules()[0].profiles[3].name, 'Profile 4', 'a source that is not there gives a blank one');
  edits.duplicateRule(c, 0);
  assert.equal(rules().length, 2);
  assert.equal(rules()[1].light, '');
  assert.equal(rules()[1].preview, true);
  assert.equal(rules()[1].profiles.length, 4);
  assert.equal(edits.checkField('brightness', '50'), '');
  for (const bad of ['', '0', '101', '5.5', 'x']) assert.notEqual(edits.checkField('brightness', bad), '', 'brightness ' + bad);
  for (const ok of ['0.5', '5', '720']) assert.equal(edits.checkField('holdMinutes', ok), '', 'hold ' + ok);
  for (const bad of ['', '0.4', '721', 'x']) assert.notEqual(edits.checkField('holdMinutes', bad), '', 'hold ' + bad);
  assert.equal(edits.checkField('from', '06:00'), '');
  for (const bad of ['', '24:00', '6:00', '06:60']) assert.notEqual(edits.checkField('to', bad), '', 'time ' + bad);
  // Profile 1 listens to Hall motion at any time: nothing after it with the same sensor can ever apply.
  const d: Config = {};
  edits.addRule(d, 'Hallway');
  edits.setProfileSensor(d, 0, 0, 'Hall motion', true);
  edits.addProfile(d, 0);
  edits.setProfileSensor(d, 0, 1, 'hall MOTION', true);
  assert.equal(edits.shadowedBy(d, 0, 0), -1);
  assert.equal(edits.shadowedBy(d, 0, 1), 0);
  edits.setProfileField(d, 0, 0, 'when', 'clock');
  edits.setProfileField(d, 0, 0, 'from', '22:00');
  edits.setProfileField(d, 0, 0, 'to', '06:00');
  assert.equal(edits.shadowedBy(d, 0, 1), -1, 'a narrower earlier window does not cover an all-day one');
  edits.setProfileField(d, 0, 1, 'when', 'clock');
  edits.setProfileField(d, 0, 1, 'from', '22:00');
  edits.setProfileField(d, 0, 1, 'to', '06:00');
  assert.equal(edits.shadowedBy(d, 0, 1), 0, 'the same window');
  edits.setProfileSensor(d, 0, 1, 'Other', true);
  assert.equal(edits.shadowedBy(d, 0, 1), -1, 'a sensor the earlier one lacks');
});

test('days of the week and more lights are edited in plain steps', () => {
  type Rules = { motionRules: { rules: Array<{ light: string; profiles: Array<{ sensors?: string[]; when?: string; days?: number[] }>; alsoLights?: string[] }> } };
  const c = { motionRules: { rules: [{ light: 'Hall', profiles: [{ sensors: ['A'], when: 'always' }, { sensors: ['A'], when: 'always', days: [6] }] }] } } as Rules;
  const get = () => c.motionRules.rules[0];
  edits.setProfileDays(c as unknown as Config, 0, 0, [1, 2, 3, 4, 5]);
  edits.setProfileDay(c as unknown as Config, 0, 0, 0, true);
  assert.equal(JSON.stringify(get().profiles[0].days), '[0,1,2,3,4,5]');
  edits.setProfileDay(c as unknown as Config, 0, 0, 6, true);
  assert.equal(get().profiles[0].days, undefined, 'all seven days is every day');
  assert.equal(edits.shadowedBy(c as unknown as Config, 0, 1), 0, 'the first profile covers every day');
  edits.setProfileDays(c as unknown as Config, 0, 0, [1]);
  assert.equal(edits.shadowedBy(c as unknown as Config, 0, 1), -1, 'a Monday-only line does not cover Saturday');
  edits.addAlsoLight(c as unknown as Config, 0, 'Stairs');
  edits.addAlsoLight(c as unknown as Config, 0, 'stairs');
  edits.addAlsoLight(c as unknown as Config, 0, 'Hall');
  assert.equal(JSON.stringify(get().alsoLights), '["Stairs"]');
  edits.removeAlsoLight(c as unknown as Config, 0, 'Stairs');
  assert.equal(get().alsoLights, undefined);
});

test('rules page: a "Test this rule" button asks the plugin to switch the rule\'s lights', () => {
  const page = readFileSync(new URL('../src/homebridge-ui/public/page.js', import.meta.url), 'utf8');
  assert.match(page, /'Test this rule'/);
  assert.match(page, /ask\('\/rules-test'/);
});

test('setup page: a button asks the plugin to use its own names for everything', () => {
  const page = readFileSync(new URL('../src/homebridge-ui/public/page.js', import.meta.url), 'utf8');
  assert.match(page, /Use the plugin's names for everything/);
  assert.match(page, /ask\('\/reset-names'\)/);
});

test('rules test: a panel light (a negative stand-in address) can be tested', () => {
  const { routes, storagePath } = setup();
  const answer = routes.rulesTest({ lights: [-2, 31] });
  assert.equal(answer.ok, true);
  const posted = readFileSync(join(storagePath, LIMITS_FOLDER, RULES_TEST_FILE), 'utf8');
  assert.deepEqual((JSON.parse(posted) as { lights: number[] }).lights, [-2, 31]);
  assert.equal(routes.rulesTest({ lights: ['x', 1.5] }).ok, false);
});

test('rules tab: motion inputs and the place for sunset are edited there (not in the Settings form)', () => {
  const c: Record<string, unknown> = {};
  edits.addInput(c as unknown as Config, '  Ring Hall  ');
  edits.addInput(c as unknown as Config, 'Other');
  assert.equal(JSON.stringify((c.motionRules as { inputs: string[] }).inputs), '["Ring Hall","Other"]');
  assert.throws(() => edits.addInput(c as unknown as Config, 'ring hall'), /already in the list/);
  assert.throws(() => edits.addInput(c as unknown as Config, '   '), /Type a name first/);
  assert.throws(() => edits.addInput(c as unknown as Config, 'x'.repeat(101)), /too long/);
  for (let i = 0; i < 14; i++) edits.addInput(c as unknown as Config, `n${i}`);
  assert.throws(() => edits.addInput(c as unknown as Config, 'one more'), /At most 16/);
  edits.removeInput(c as unknown as Config, 'OTHER');
  assert.equal((c.motionRules as { inputs: string[] }).inputs.includes('Other'), false);
  const d: Record<string, unknown> = {};
  edits.addInput(d as unknown as Config, 'Only');
  edits.removeInput(d as unknown as Config, 'only');
  assert.equal((d.motionRules as { inputs?: unknown }).inputs, undefined);

  const m = (d.motionRules ?? {}) as { latitude?: number; longitude?: number };
  edits.setLocation(d as unknown as Config, '40.7', ' -74 ');
  assert.equal(JSON.stringify([m.latitude, m.longitude]), '[40.7,-74]');
  assert.throws(() => edits.setLocation(d as unknown as Config, '40', ''), /both/);
  assert.throws(() => edits.setLocation(d as unknown as Config, '91', '0'), /latitude/);
  assert.throws(() => edits.setLocation(d as unknown as Config, '0', 'abc'), /longitude/);
  assert.equal(JSON.stringify([m.latitude, m.longitude]), '[40.7,-74]', 'a refused change leaves the place as it was');
  edits.setLocation(d as unknown as Config, '', '');
  assert.equal(m.latitude === undefined && m.longitude === undefined, true);
  const script = readFileSync(join(root, 'src', 'homebridge-ui', 'public', 'page.js'), 'utf8');
  const html = readFileSync(join(root, 'src', 'homebridge-ui', 'public', 'index.html'), 'utf8');
  assert.match(html, /id="bl-rules-inputs"/);
  assert.match(html, /id="bl-rules-place"/);
  assert.match(script, /function renderInputsAndPlace/);
  const schema = JSON.parse(readFileSync(join(root, 'config.schema.json'), 'utf8')) as { layout: unknown[] };
  assert.doesNotMatch(JSON.stringify(schema.layout), /"motionRules\./, 'the Settings form does not repeat the motion rules');
});

test('rules tab: removing a motion input says which lines use it, and can take it off those lines', () => {
  const c = { motionRules: { inputs: ['Ring Hall', 'Other'], rules: [
    { light: 'Stairs', profiles: [{ name: 'Night', sensors: ['37', 'ring hall'] }, { sensors: ['Other'] }] },
    { light: 'Hall', profiles: [{ name: 'Day', sensors: ['Ring Hall'] }] },
  ] } };
  assert.equal(JSON.stringify(edits.linesUsing(c as unknown as Config, 'Ring Hall')), JSON.stringify(['Stairs (line "Night")', 'Hall (line "Day")']));
  assert.equal(JSON.stringify(edits.linesUsing(c as unknown as Config, 'Other')), '["Stairs (line 2)"]');
  assert.equal(edits.linesUsing(c as unknown as Config, 'nobody').length, 0);
  edits.removeInput(c as unknown as Config, 'Ring Hall', false);
  assert.equal(JSON.stringify(c.motionRules.inputs), '["Other"]');
  assert.equal(edits.linesUsing(c as unknown as Config, 'Ring Hall').length, 2, 'only the input went');
  edits.removeInput(c as unknown as Config, 'Other', true);
  assert.equal(c.motionRules.inputs, undefined);
  assert.equal(JSON.stringify(c.motionRules.rules.map((r) => r.profiles.map((p) => p.sensors))), '[[["37","ring hall"],[]],[["Ring Hall"]]]', 'the lines lose that name and keep the rest');
  const script = readFileSync(join(root, 'src', 'homebridge-ui', 'public', 'page.js'), 'utf8');
  assert.match(script, /Yes, take it off those lines too/);
  assert.match(script, /The motion rules are off, so these switches do not exist/);
});

test('rules tab: the smoothing boxes edit the rule or the default for all rules, and the page draws the same curve as the engine', () => {
  const c: Config = {};
  edits.addRule(c, 'Hall');
  edits.setRuleField(c, 0, 'rampMinutes', '10');
  edits.setProfileSensor(c, 0, 0, 'Hall motion', true);
  edits.setSmoothing(c, null, 'scale', 'lightness');
  edits.setSmoothing(c, 0, 'ease', 'inOut');
  edits.setSmoothing(c, 0, 'power', '3');
  edits.setSmoothing(c, 0, 'stepSeconds', '20');
  edits.setSmoothing(c, 0, 'maxStep', '3');
  assert.equal(JSON.stringify(edits.effectiveSmoothing(c, 0)), JSON.stringify({ scale: 'lightness', ease: 'inOut', power: 3, stepSeconds: 20, maxStep: 3 }));
  assert.deepEqual(edits.effectiveSmoothing(c, null).scale, 'lightness');
  const parsed = clean(c);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.settings.motionRules.smoothing, { scale: 'lightness' });
  assert.deepEqual(parsed.settings.motionRules.rules[0].smoothing, { ease: 'inOut', power: 3, stepSeconds: 20, maxStep: 3 });
  assert.throws(() => edits.setSmoothing(c, 0, 'power', '9'), /1 to 6/);
  assert.throws(() => edits.setSmoothing(c, 0, 'stepSeconds', '2'), /5 to 120/);
  assert.throws(() => edits.setSmoothing(c, 0, 'scale', 'bouncy'), /scales/);
  edits.setSmoothing(c, 0, 'ease', '');
  edits.setSmoothing(c, 0, 'power', '');
  edits.setSmoothing(c, 0, 'stepSeconds', '');
  edits.setSmoothing(c, 0, 'maxStep', '');
  assert.equal('smoothing' in (c.motionRules as { rules: object[] }).rules[0], false, 'an empty block is taken out');
  for (const scale of SCALES) for (const ease of EASES) for (const power of [1, 2, 3.5, 6]) {
    const sm: Smoothing = { scale, ease, power, stepSeconds: 10 };
    for (const [from, to] of [[20, 100], [100, 20], [1, 50], [60, 60]]) {
      for (let k = 0; k <= 20; k++) assert.equal(edits.curveLevel(sm, from, to, k / 20), engineCurveLevel(sm, from, to, k / 20), `${scale} ${ease} ${power} ${from}-${to} ${k}`);
    }
  }
});

test('rules tab: the card explains a gradual change, with and without "also when I set the level myself"', () => {
  const page = readFileSync(join(root, 'src', 'homebridge-ui', 'public', 'page.js'), 'utf8');
  assert.match(page, /A level you set yourself \(Home, the wall dimmer\) is left alone for that change; a light you switched on yourself follows only if it is still at the old line/);
  assert.match(page, /from whatever level it has, including a level you set yourself or a light you switched on yourself/);
  assert.match(page, /between changes your level stays, and the next change takes it along again/);
});

test("page edits: a switch's level and motion say how old they are, and a value that missed the last read says so", () => {
  const now = Date.parse('2026-12-20T21:13:00.000Z');
  const iso = (ms: number) => new Date(now - ms).toISOString();
  const s = {
    read: iso(30_000),
    values: { motionScore: 44, motionDetected: true, motionLow: 32, led: 500, temperature: null },
    valuesAt: { motionScore: iso(8 * 60_000), motionDetected: iso(8 * 60_000), motionLow: iso(30_000), led: iso(30_000) },
  };
  assert.equal(edits.switchValueText(s, 'motionScore', '44', now), '44 (not answered in the last read; from 8 min ago)');
  assert.equal(edits.switchValueText(s, 'motionDetected', 'yes', now), 'yes (not answered in the last read; from 8 min ago)');
  assert.equal(edits.switchValueText(s, 'motionLow', '32', now), '32', 'a setting read this time is shown as it is');
  assert.equal(edits.switchValueText(s, 'temperature', '–', now), '–');
  const fresh = { read: iso(20_000), values: { motionScore: 21 }, valuesAt: { motionScore: iso(20_000) } };
  assert.equal(edits.switchValueText(fresh, 'motionScore', '21', now), '21 (20 s ago)', 'a live value always says when it was read');
  // a file written before per-value times: the switch's own read time
  assert.equal(edits.switchValueText({ read: iso(5 * 60_000), values: { motionScore: 6 } }, 'motionScore', '6', now), '6 (5 min ago)');
  // one time for a whole read: a value from the same read is current, even though its read took seconds
  const same = { read: iso(10_000), values: { motionScore: 9, motionLow: 20 }, valuesAt: { motionScore: iso(10_000), motionLow: iso(10_000) } };
  assert.equal(edits.switchValueText(same, 'motionScore', '9', now), '9 (10 s ago)');
  assert.equal(edits.switchValueText(same, 'motionLow', '20', now), '20');
  // times kept per value, but none for this one: it hasn't answered since
  assert.equal(edits.switchValueText({ read: iso(10_000), values: { motionScore: 9, led: 500 }, valuesAt: { motionScore: iso(10_000) } }, 'led', '50', now), '50 (not answered in recent reads)');
});

test("page edits: a panel's motion now and last motion read in words", () => {
  const now = Date.parse('2026-12-20T10:10:00.000Z');
  const iso = (ms: number) => new Date(now - ms).toISOString();
  assert.equal(edits.motionNowText(undefined, now), 'not seen yet');
  assert.match(edits.motionNowText({ now: null, since: null, last: null }, now), /^not reported/);
  assert.equal(edits.motionNowText({ now: true, since: iso(12_000), last: iso(12_000) }, now), 'yes, for 12 s');
  assert.equal(edits.motionNowText({ now: false, since: iso(5 * 60_000), last: iso(5 * 60_000) }, now), 'no, for 5 min');
  assert.equal(edits.lastMotionText({ now: true, since: iso(1000), last: iso(1000) }, now), 'now');
  assert.equal(edits.lastMotionText({ now: false, since: iso(1000), last: null }, now), 'none seen since the plugin started');
  assert.match(edits.lastMotionText({ now: false, since: iso(3_600_000 * 2), last: iso(3_600_000 * 2) }, now), /^2 h ago \(/);
});

test("page edits: a panel's motion level reporting row says whether the plugin keeps it on, or why not", () => {
  const keeping = { mesh: { logSensorLevels: true } };
  assert.equal(edits.motionLevelStateText(true, keeping, false), 'on, kept on while the level log is on');
  assert.equal(edits.motionLevelStateText(false, keeping, false), 'off (the plugin turns it on again within seconds, unless it was turned off on this tab; Turn on keeps it on)');
  assert.match(edits.motionLevelStateText(false, keeping, true), /^off, paused: you turned it off here/);
  for (const c of [{}, { mesh: { logSensorLevels: false } }, { mesh: { logSensorLevels: true, keepPanelLevels: false } }, null]) {
    assert.equal(edits.motionLevelStateText(true, c, false), 'on (the panel turns it off after 5 minutes)', JSON.stringify(c));
    assert.equal(edits.motionLevelStateText(false, c, true), 'off', JSON.stringify(c));
  }
});

test("page edits: a panel's motion level reads as the number and how long it has been there, or why there is none", () => {
  const now = Date.parse('2026-12-20T10:10:00.000Z');
  const iso = (ms: number) => new Date(now - ms).toISOString();
  assert.equal(edits.panelLevelText({ now: true, level: 57, levelAt: iso(7000) }, { levelOn: true }, now), '57, for 7 s');
  assert.equal(edits.panelLevelText({ now: true, level: 72.5, levelAt: null }, { levelOn: true }, now), '72.5');
  assert.match(edits.panelLevelText({ now: false, level: null }, { levelOn: false }, now), /^not reported: Motion level reporting is off/);
  assert.match(edits.panelLevelText({ now: false, level: null }, { levelOn: true }, now), /install the agent again/);
  // Not connected: no advice to reinstall, whatever the last read said.
  assert.equal(edits.panelLevelText({ now: null, since: iso(1000), last: null, level: null }, { levelOn: true }, now), 'not reported (the panel is not connected, or does not say)');
  assert.match(edits.panelLevelText(undefined, { levelOn: true }, now), /^not reported yet/);
  assert.equal(edits.panelLevelText(undefined, {}, now), 'not reported');
});

test("page edits: the panel's light records are matched to their switches by id, so two records with one name are told apart", () => {
  const A = 'a'.repeat(32);
  const B = 'b'.repeat(32);
  const C = 'c'.repeat(32);
  const sw = (id: string, name: string, led: string) => ({ device: 'ble_mesh', id: `switch_config:${id}`, name, vars: [{ k: 'status_light_max_brightness', v: led, s: true }] });
  const light = (id: string, name: string, low: string, high: string) => ({ device: 'ble_mesh', id, name, vars: [{ k: 'motion_low_threshold', v: low, s: true }, { k: 'motion_high_threshold', v: high, s: false }] });
  // A real light (A) and two companions (B, C) whose records carry the light's name, one of them without " - (Line)".
  const meshAll = [light(B, 'Hall Lights', '20', '95'), light(C, 'Hall Lights - (Line)', '20', '95'), light(A, 'Hall Lights', '25', '90'), sw(A, 'Hall Living Switch', '500'), sw(B, 'Hall Bedroom Switch', '300'), sw(C, 'Hall Entrance Switch', '')];
  const rows = JSON.parse(JSON.stringify(edits.panelLightRows({ meshAll, meshLights: [] }))) as ReturnType<Edits['panelLightRows']>;
  assert.deepEqual(rows.map((r) => [r.name, r.owner, r.low, r.high, r.led, r.lowSet, r.highSet]), [
    ['Hall Lights', 'Hall Bedroom Switch', 20, 95, 300, true, false],
    ['Hall Lights - (Line)', 'Hall Entrance Switch', 20, 95, null, true, false],
    ['Hall Lights', 'Hall Living Switch', 25, 90, 500, true, false],
  ]);
  assert.equal(edits.panelLedOfLight(meshAll, 'Hall Lights'), null, 'by name the two records stay ambiguous');
  // Without the full list (an older agent) the plain list is shown, by name, with no switch.
  const old = JSON.parse(JSON.stringify(edits.panelLightRows({ meshAll: null, meshLights: [{ name: 'X', low: 1, high: 2, lowSet: true, highSet: true }] }))) as ReturnType<Edits['panelLightRows']>;
  assert.deepEqual(old, [{ name: 'X', owner: null, low: 1, high: 2, led: null, lowSet: true, highSet: true }]);
  assert.deepEqual(JSON.parse(JSON.stringify(edits.panelLightRows(null))), []);
});

test("page edits: a light the full list lacks is still shown, odd values are not numbers, and a light with only a high threshold is kept", () => {
  const A = 'a'.repeat(32);
  const sw = { device: 'ble_mesh', id: `switch_config:${A}`, name: 'Hall Living Switch', vars: [{ k: 'status_light_max_brightness', v: ' ', s: true }] };
  const light = { device: 'ble_mesh', id: A, name: 'Hall Lights', vars: [{ k: 'motion_low_threshold', v: '999', s: true }, { k: 'motion_high_threshold', v: '0x10', s: true }] };
  const onlyHigh = { device: 'ble_mesh', id: 'b'.repeat(32), name: 'Edge', vars: [{ k: 'motion_high_threshold', v: '80', s: false }] };
  const rows = JSON.parse(JSON.stringify(edits.panelLightRows({
    meshAll: [light, onlyHigh, sw],
    meshLights: [{ name: 'Hall Lights', low: 20, high: 95, lowSet: true, highSet: true }, { name: 'Cut Off', low: 20, high: 95, lowSet: true, highSet: true }, { name: 'Edge', low: null, high: 80, lowSet: false, highSet: false }],
  }))) as ReturnType<Edits['panelLightRows']>;
  assert.deepEqual(rows.map((r) => [r.name, r.owner, r.low, r.high, r.led]), [
    ['Hall Lights', 'Hall Living Switch', null, null, null],
    ['Edge', null, null, 80, null],
    ['Cut Off', null, 20, 95, null],
  ]);
  // Two records of one name where the full list holds only one: the second still appears, from the plain list.
  const two = JSON.parse(JSON.stringify(edits.panelLightRows({ meshAll: [light, sw], meshLights: [{ name: 'Hall Lights', low: 1, high: 2 }, { name: 'Hall Lights', low: 3, high: 4 }] }))) as ReturnType<Edits['panelLightRows']>;
  assert.deepEqual(two.map((r) => [r.name, r.owner, r.low]), [['Hall Lights', 'Hall Living Switch', null], ['Hall Lights', null, 3]]);
  // A short id prefix is no owner.
  const short = { ...sw, id: 'switch_config:abc' };
  assert.equal((JSON.parse(JSON.stringify(edits.panelLightRows({ meshAll: [{ ...light, id: 'abc00000' }, short] }))) as ReturnType<Edits['panelLightRows']>)[0].owner, null);
});

test('lineNotes: a line that carries over midnight, days with a sun window, a line never used, a missing time or sensor are said in plain words', () => {
  type Line = { sensors?: string[]; when?: string; from?: string; to?: string; days?: number[] };
  const make = (...profiles: Line[]) => ({ motionRules: { rules: [{ light: 'Hall', profiles }] } }) as unknown as Config;
  const probs = (c: Config, i: number, j: number): string[] => (JSON.parse(JSON.stringify(edits.lineNotes(c, i, j))) as Array<{ level: string; text: string }>).map((n) => n.level + ': ' + n.text);
  const ok: Line = { sensors: ['A'], when: 'clock', from: '08:00', to: '18:00' };
  assert.deepEqual(probs(make(ok), 0, 0), [], 'a plain window within a day is fine');
  assert.deepEqual(probs(make({ sensors: ['A'], when: 'sun' }), 0, 0), [], 'a sun window without days is fine');
  // Carries over midnight: the hours are said, and a window of more than 12 hours gets the "wrong way round" hint.
  const night = probs(make({ ...ok, from: '22:00', to: '06:00', days: [1, 2] }), 0, 0);
  assert.equal(night.length, 1);
  assert.match(night[0], /^info: Carries over midnight: 10 PM until 6 AM the next day \(8 hours\)/, 'up to 12 hours is only told, in grey');
  assert.match(night[0], /count for the day it started/);
  assert.doesNotMatch(night[0], /wrong way round/);
  const swapped = probs(make({ ...ok, from: '20:00', to: '18:00', days: [1, 2, 3, 4, 5] }), 0, 0);
  assert.match(swapped[0], /^warn: This line carries over midnight: 8 PM until 6 PM the next day \(22 hours\)/, 'more than 12 hours is a warning');
  assert.match(swapped[0], /wrong way round/);
  // Days with a sunset to sunrise window: only told, in grey (its night counts for the evening it starts); sunrise to sunset never passes midnight.
  assert.deepEqual(probs(make({ sensors: ['A'], when: 'sun', days: [1] }), 0, 0), ['info: Its days count for the evening a night starts: the hours after midnight, until sunrise, belong to the day before.']);
  assert.deepEqual(probs(make({ sensors: ['A'], when: 'day', days: [1] }), 0, 0), []);
  // A sunset to sunrise line with days isn't hidden by an earlier line of other times on the same days: its small hours count for the day before.
  assert.ok(!probs(make({ sensors: ['A'], when: 'always', days: [6] }, { sensors: ['A'], when: 'sun', days: [6] }), 0, 1).some((n) => /never used/.test(n)), 'sun after always, both Saturday');
  assert.ok(probs(make({ sensors: ['A'], when: 'sun', days: [6] }, { sensors: ['A'], when: 'sun', days: [6] }), 0, 1).some((n) => /never used/.test(n)), 'sun after sun, same days: still covered');
  assert.ok(probs(make({ sensors: ['A'], when: 'always' }, { sensors: ['A'], when: 'sun', days: [6] }), 0, 1).some((n) => /never used/.test(n)), 'an every-day line still covers it');
  // A missing or equal time, and no sensor.
  assert.match(probs(make({ sensors: ['A'], when: 'clock', from: '08:00' }), 0, 0)[0], /needs a From and an Until time: until it has both, the plugin leaves it out/);
  assert.match(probs(make({ sensors: ['A'], when: 'clock', from: '08:00', to: '08:00' }), 0, 0)[0], /same time, so the plugin leaves this line out/);
  assert.match(probs(make({ when: 'always' }), 0, 0)[0], /No sensor is chosen, so the plugin leaves this line out/);
  // Never used: an earlier line that always matches first, also a wider clock window that holds it.
  assert.match(probs(make({ sensors: ['A'], when: 'always' }, ok), 0, 1)[0], /never used: line 1 above/);
  assert.match(probs(make({ ...ok, from: '07:00', to: '20:00' }, ok), 0, 1)[0], /never used/);
  assert.deepEqual(probs(make(ok, { ...ok, from: '07:00', to: '20:00' }), 0, 1), [], 'a wider later window is still used');
  assert.deepEqual(probs(make({ ...ok, from: '09:00', to: '12:00' }, { ...ok, from: '10:00', to: '14:00' }), 0, 1), [], 'a partly overlapping window is used');
  assert.deepEqual(probs(make({ ...ok, from: '22:00', to: '06:00' }, { ...ok, from: '23:00', to: '05:00' }), 0, 1).filter((t) => /never used/.test(t)), [], 'a window over midnight is not judged: its days would shift');
  // Several things at once.
  assert.equal(probs(make({ sensors: [], when: 'sun', days: [1] }), 0, 0).length, 2);
});

test('lineNotes: edge cases from the review (12 hours exactly, days with a window over midnight, blank rows, odd times, seven days, unknown when)', () => {
  type Line = { sensors?: string[]; when?: string; from?: string; to?: string; days?: number[] } | null;
  const make = (...profiles: Line[]) => ({ motionRules: { rules: [{ light: 'Hall', profiles }] } }) as unknown as Config;
  const probs = (c: Config, i: number, j: number): string[] => (JSON.parse(JSON.stringify(edits.lineNotes(c, i, j))) as Array<{ level: string; text: string }>).map((n) => n.level + ': ' + n.text);
  const base = { sensors: ['A'], when: 'clock' };
  assert.match(probs(make({ ...base, from: '18:00', to: '06:00' }), 0, 0)[0], /^info:/, 'exactly 12 hours is only told');
  assert.match(probs(make({ ...base, from: '17:59', to: '06:00' }), 0, 0)[0], /^warn:/, 'just over 12 hours is a warning');
  // An earlier all-day line with days does not cover a window over midnight (its days move to the day it started).
  const friday = probs(make({ sensors: ['A'], when: 'always', days: [5] }, { ...base, from: '22:00', to: '06:00', days: [5] }), 0, 1);
  assert.equal(friday.filter((t) => /never used/.test(t)).length, 0);
  // A blank form row, and a line the plugin leaves out, shadow nothing.
  assert.deepEqual(probs(make(null, { ...base, from: '08:00', to: '18:00' }), 0, 1), []);
  assert.equal(probs(make({ sensors: [], when: 'always' }, { ...base, from: '08:00', to: '18:00' }), 0, 1).filter((t) => /never used/.test(t)).length, 0);
  assert.equal(probs(make({ ...base, from: '08:00', to: '08:00' }, { ...base, from: '08:00', to: '08:00' }), 0, 1).filter((t) => /never used/.test(t)).length, 0);
  // A time the plugin reads (8:00, with spaces) is not a missing one.
  assert.deepEqual(probs(make({ ...base, from: ' 8:00', to: '18:00' }), 0, 0), []);
  // All seven days are every day; an unknown "when" is said.
  assert.deepEqual(probs(make({ sensors: ['A'], when: 'sun', days: [0, 1, 2, 3, 4, 5, 6] }), 0, 0), []);
  assert.match(probs(make({ sensors: ['A'], when: 'bogus' }), 0, 0)[0], /not one the plugin knows/);
});

test('the rule card shows the notes of each line, red with a warning mark or grey with an info mark', () => {
  const page = readFileSync(join(root, 'src', 'homebridge-ui', 'public', 'page.js'), 'utf8');
  assert.match(page, /edits\.lineNotes\(config, i, j\)/);
  assert.match(page, /n\.level === 'warn' \? 'bl-flag' : 'bl-muted'/);
  assert.match(page, /role: 'note'/);
  assert.match(page, /u26A0/);
  assert.match(page, /u2139/);
  assert.equal((page.match(/\.\.\.lineFlags\(i, j\)/g) ?? []).length, 2, 'the closed card and the edit view');
  assert.match(readFileSync(join(root, 'src', 'homebridge-ui', 'public', 'index.html'), 'utf8'), /\.bl-flag \{ color: #b02a37/);
});

test('page edits: firmware in words: a target that differs is said as the default, a real result in words, and a switch that differs is noted', () => {
  assert.equal(edits.firmwareRows(null).length, 0);
  const rows = edits.firmwareRows({ software: 'v26.12.02.1', since: null, parts: [
    { label: 'Faceplate', reported: '725a4f25e', target: 'ade862d4e', status: '0', differs: true },
    { label: 'Light module 1', reported: 'a7858a790', target: null, status: '0', differs: false },
    { label: 'Light module 2', reported: 'a7858a790', target: 'b1', status: '3', differs: true },
    { label: 'Light module 3', reported: 'a7858a790', target: null, status: '1', differs: false },
    { label: 'Light module 4', reported: null, target: null, status: '9', differs: false },
  ] });
  assert.deepEqual(JSON.parse(JSON.stringify(rows)), [
    ['Panel software', 'v26.12.02.1'],
    ['Faceplate firmware', "725a4f25e: the panel's default target is ade862d4e (the panel may not update this part)"],
    ['Light module 1 firmware', 'a7858a790'],
    ['Light module 2 firmware', "a7858a790: its last update failed and the panel went back to the previous firmware; the panel's default target is b1 (the panel may not update this part)"],
    ['Light module 3 firmware', 'a7858a790: its last update worked'],
    ['Light module 4 firmware', 'not reported'],
  ]);
  // Details saved by an older version (`waiting`, no `differs`): shown without the target note until the next read.
  const old = edits.firmwareRows({ software: null, since: null, parts: [{ label: 'Faceplate', reported: '725a4f25e', target: 'ade862d4e', status: '0', waiting: true }] });
  assert.deepEqual(JSON.parse(JSON.stringify(old)), [['Faceplate firmware', '725a4f25e']]);
  const sw = (name: string, version: string, build = '2024-04-23') => ({ name, version, build, updatedAt: null });
  const same = [sw('A', 'v1'), sw('B', 'v1'), sw('C', 'v2')];
  const r = edits.switchFirmwareRows([{ name: 'Living', firmware: { switches: same } }, { name: 'Office', firmware: { switches: [sw('A', 'v1'), sw('B', 'v9'), sw('C', 'v2')] } }]);
  assert.deepEqual(JSON.parse(JSON.stringify(r.map((x) => [x[0], x[1], x[3]]))), [['A', 'v1', 'not recorded'], ['B', 'v1', 'not recorded'], ['C', 'v2', 'not recorded']]);
  assert.equal(r[0][4], '');
  assert.match(r[1][4], /the panels record different versions: Living v1 \/ 2024-04-23, Office v9 \/ 2024-04-23/);
  assert.match(r[2][4], /differs from most switches \(v1 \/ 2024-04-23\)/);
  assert.equal(edits.switchFirmwareRows([{ name: 'x', firmware: null }, null]).length, 0);
  // a tie has no "most", and an unreadable version neither votes nor gets a note
  const tie = edits.switchFirmwareRows([{ name: 'P', firmware: { switches: [sw('A', 'v1'), sw('B', 'v2')] } }]);
  assert.equal(tie[0][4] + tie[1][4], '');
  const odd = edits.switchFirmwareRows([{ name: 'P', firmware: { switches: [{ name: 'X', version: null, build: null, updatedAt: null }, { name: 'Y', version: null, build: null, updatedAt: null }, sw('A', 'v1')] } }]);
  assert.equal(odd.map((x) => x[4]).join(''), '');
});

test('the "not saved yet" banner: only when the settings now differ from those saved', () => {
  const KEYS = '/var/lib/homebridge/brilliant-local/mesh.json';
  const saved = (): Config => {
    const c: Config = { platform: 'BrilliantLocal', _bridge: { username: '0E:00:00:00:00:01', port: 51000 }, name: 'Brilliant Local' };
    edits.useKeysFile(c, KEYS);
    edits.savePanel(c, '192.0.2.10', 'Hall panel', TOKEN_A, edits.DEFAULT_PORT);
    edits.renameLight(c, 0x0010, 'Hallway', 'Hall ceiling');
    edits.addRule(c, 'Hall ceiling');
    edits.setRuleField(c, 0, 'holdMinutes', '5');
    edits.setProfileField(c, 0, 0, 'name', 'Night');
    return c;
  };
  const schema = (JSON.parse(readFileSync(join(root, 'config.schema.json'), 'utf8')) as { schema: unknown }).schema;
  const key = edits.settingsKey(saved(), schema);
  const after = (change: (c: Config) => void): boolean => { const c = saved(); change(c); return edits.settingsKey(c, schema) !== key; };
  // Homebridge's form fills in the schema's defaults and drops empty text: the same settings to the page.
  const formCopy = saved();
  formCopy.nameSuffixOn = true;
  formCopy.nameSuffix = '';
  Object.assign(formCopy.mesh as Config, { discover: true, adapter: 'builtin', pollSeconds: 300, keepPanelLevels: true, hide: [] });
  (formCopy.motionRules as Config).enabled = false;
  // The form leaves out what isn't in the schema (the parent keeps the child bridge), and writes false into a tick box it shows.
  delete formCopy.platform;
  delete formCopy._bridge;
  ((formCopy.panels as Config).devices as Config[])[0]!.motion = false;
  ((formCopy.motionRules as Config).rules as Config[])[0]!.offAfterManual = false;
  ((formCopy.motionRules as Config).rules as Config[])[0]!.preview = false;
  assert.equal(edits.settingsKey(formCopy, schema), key, "the form's defaults and empty text");
  assert.equal(edits.settingsKey({ name: 'Brilliant Local' }, schema), edits.settingsKey({ name: 'Brilliant Local', mesh: { enabled: false, discover: true }, panels: { enabled: false } }, schema), 'a block the form adds with only defaults');
  assert.notEqual(edits.settingsKey({ mesh: { discover: false } }, schema), edits.settingsKey({}, schema), 'a value other than the default counts');
  assert.equal(after((c) => { (c.mesh as Config).adapter = 'builtin'; }), false, 'the adapter written as its default');
  assert.equal(after((c) => { ((c.panels as Config).devices as Config[])[0]!.motion = false; }), false, 'a tick box with no default, written off');
  assert.equal(after((c) => { ((c.panels as Config).devices as Config[])[0]!.motion = true; }), true, 'and ticked');

  // The same meaning, written another way: no banner.
  assert.equal(edits.settingsKey({ a: 1, b: { c: 2 } }), edits.settingsKey({ b: { c: 2 }, a: 1 }), 'the order of keys');
  assert.equal(edits.settingsKey({ a: 1, m: {}, l: [], u: undefined }), edits.settingsKey({ a: 1 }), 'empty blocks and lists, undefined');
  assert.notEqual(edits.settingsKey({ r: [1, 2] }), edits.settingsKey({ r: [2, 1] }), "a list's order counts (the rules')");
  // 1. an agent installed again: the same name, key and port
  assert.equal(after((c) => edits.savePanel(c, '192.0.2.10', 'Hall panel', TOKEN_A, edits.DEFAULT_PORT)), false);
  // 2. the switches read again into the same keys file
  assert.equal(after((c) => edits.useKeysFile(c, KEYS)), false);
  // 3. a change, then Undo back to what was saved
  const c3 = saved();
  const before3 = JSON.stringify(c3.motionRules);
  edits.setRuleField(c3, 0, 'holdMinutes', '9');
  assert.notEqual(edits.settingsKey(c3, schema), key);
  c3.motionRules = JSON.parse(before3);
  assert.equal(edits.settingsKey(c3, schema), key);
  // 4. a name typed again with spaces; the app's own name for a light with none of its own; a sensor at its default name
  assert.equal(after((c) => edits.renameLight(c, 0x0010, 'Hallway', '  Hall ceiling ')), false);
  assert.equal(after((c) => edits.renameLight(c, 0x0011, 'Stairs', 'Stairs')), false);
  assert.equal(after((c) => edits.renameMotion(c, 0x0011, 'Stairs Motion', 'Stairs Motion')), false);
  // 5. a rule's number and a line's name entered again (the page trims what is typed)
  assert.equal(after((c) => edits.setRuleField(c, 0, 'holdMinutes', '5')), false);
  assert.equal(after((c) => edits.setProfileField(c, 0, 0, 'name', 'Night')), false);
  // 6. a sensor ticked again on a line that already has it (as "All" again does): the same list
  const all = saved();
  edits.setProfileSensor(all, 0, 0, 'Hall ceiling Motion', true);
  const allKey = edits.settingsKey(all, schema);
  edits.setProfileSensor(all, 0, 0, 'Hall ceiling Motion', true);
  assert.equal(edits.settingsKey(all, schema), allKey);
  // The name ending word cleared: written as '' (Homebridge keeps a deleted top-level key), the same as none.
  assert.equal(after((c) => { c.nameSuffix = ''; }), false);
  assert.equal(after((c) => { c.nameSuffix = 'Test'; }), true);
  assert.equal(edits.settingsKey({ nameSuffix: '' }), edits.settingsKey({}), 'empty text, also without the schema');
  // Real changes still say it.
  assert.equal(after((c) => edits.renameLight(c, 0x0010, 'Hallway', 'Hall lights')), true);
  assert.equal(after((c) => edits.setRuleField(c, 0, 'holdMinutes', '6')), true);
  assert.equal(after((c) => edits.savePanel(c, '192.0.2.10', 'Hall panel', TOKEN_B, edits.DEFAULT_PORT)), true);
  assert.equal(after((c) => edits.setProfileField(c, 0, 0, 'name', 'Evening')), true);
});
