// The panel agent (agent/brilliant_local_agent.py): its own Python tests, then the real agent
// with its simulated panel (--fake-bus) against the plugin's real PanelClient and platform.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { API, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';
import type * as HapNodejs from '@homebridge/hap-nodejs';
import { PanelClient, refusalOf, type PanelState } from '../src/panels/client.js';
import { BrilliantLocalPlatform } from '../src/platform.js';
import { PLATFORM_NAME } from '../src/settings.js';
import { readPanelLights } from '../src/homebridge-ui/routes.js';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const PYTHON = process.env.PYTHON || 'python3';
const agentPath = join(root, 'agent', 'brilliant_local_agent.py');
const pythonVersion = spawnSync(PYTHON, ['--version'], { encoding: 'utf8' });
const skip = pythonVersion.status === 0 ? false : `${PYTHON} isn't available`;
const TOKEN = 'ab'.repeat(32);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits until check() is true (polling), up to about a second. */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 40 && !check(); i++) await sleep(25);
}

test('agent: its Python tests pass', { skip }, () => {
  const run = spawnSync(PYTHON, ['-m', 'unittest', 'discover', '-s', join(root, 'test', 'agent')], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(run.status, 0, `${pythonVersion.stdout.trim()}\n${run.stderr}`);
});

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  server.close();
  await once(server, 'close');
  return port;
}

async function startAgent(port: number): Promise<ChildProcess> {
  const dir = mkdtempSync(join(tmpdir(), 'agent-'));
  const tokenFile = join(dir, 'token');
  writeFileSync(tokenFile, `${TOKEN}\n`);
  chmodSync(tokenFile, 0o600);
  const child = spawn(PYTHON, [agentPath, '--fake-bus', '--host', '127.0.0.1', '--port', String(port), '--token-file', tokenFile], { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr?.on('data', (d: Buffer) => (err += d.toString()));
  for (let i = 0; i < 100 && !err.includes('listening on port'); i++) await sleep(50);
  assert.match(err, /listening on port/, err);
  return child;
}

/** The agent's test hook: a change made at the panel itself. */
const atThePanel = (client: PanelClient, change: Record<string, unknown>) =>
  (client as unknown as { send(body: unknown): void }).send({ op: 'fake', change });

test('agent: the plugin\'s client logs in, reads, switches and dims, and follows changes at the panel', { skip, timeout: 30_000 }, async () => {
  const port = await freePort();
  const agent = await startAgent(port);
  const client = new PanelClient({ host: '127.0.0.1', port, token: TOKEN });
  try {
    const first = once(client, 'state') as Promise<[PanelState]>;
    client.start();
    const [state] = await first;
    assert.equal(client.isUp, true);
    assert.equal(state.panel, 'fa4e0000c0de');
    assert.deepEqual(state.loads.map((l) => [l.name, l.kind]), [['Test Light', 'light'], ['Test Lamp', 'light'], ['Test Outlet', 'always_on']]);

    let next = once(client, 'state') as Promise<[PanelState]>;
    await client.set('gangbox_peripheral_0', { on: true, level: 450 });
    const [after] = await next;
    assert.deepEqual([after.loads[0].on, after.loads[0].level], [true, 450]);

    await assert.rejects(client.set('gangbox_peripheral_2', { on: true }), /not a switchable light/);
    await assert.rejects(client.set('hardware_peripheral', { on: true }), /no such load/);

    next = once(client, 'state') as Promise<[PanelState]>;
    atThePanel(client, { load: 'gangbox_peripheral_1', on: false, motion: true });
    const [changed] = await next;
    assert.deepEqual([changed.loads[1].on, changed.motion], [false, true]);
  } finally {
    client.close();
    agent.kill();
  }
});

test('agent: the panel\'s motion level comes as its own "level" event, not as a new report of the lights; reporting is switched by its own setting', { skip, timeout: 30_000 }, async () => {
  const port = await freePort();
  const agent = await startAgent(port);
  const client = new PanelClient({ host: '127.0.0.1', port, token: TOKEN });
  try {
    const first = once(client, 'state') as Promise<[PanelState]>;
    client.start();
    const [state] = await first;
    assert.equal(state.motionLevel, null, 'nothing while the panel does not report it');
    const states: PanelState[] = [];
    client.on('state', (s) => states.push(s));
    let level = once(client, 'level') as Promise<[number | null]>;
    atThePanel(client, { motionLevel: 72 });
    assert.deepEqual(await level, [72]);
    level = once(client, 'level') as Promise<[number | null]>;
    atThePanel(client, { motion: true, motionLevel: 89 });
    assert.deepEqual(await level, [89]);
    await sleep(50);
    assert.deepEqual(states.map((s) => [s.motion, s.motionLevel]), [[true, 89]], 'only the change with motion in it is a state');
    assert.deepEqual(await client.ownConfig('motionScore', 1), { before: 16, now: 1 });
    await assert.rejects(client.ownConfig('motionScore', 2), /bad value \(0 to 1\)/);
  } finally {
    client.close();
    agent.kill();
  }
});

test('agent: details are a read: the panel\'s own sensor and temperatures, nothing else', { skip, timeout: 30_000 }, async () => {
  const port = await freePort();
  const agent = await startAgent(port);
  const client = new PanelClient({ host: '127.0.0.1', port, token: TOKEN });
  try {
    const first = once(client, 'state') as Promise<[PanelState]>;
    client.start();
    await first;
    const d = await client.details();
    assert.deepEqual(d.sensor, { low: 14, high: 25, level: 7, levelOn: false, screen: true, lights: false });
    assert.equal(d.temps.cpu, 39);
    assert.deepEqual(d.temps.modules.map((m) => m.name), ['Test Light', 'Test Lamp']);
    assert.deepEqual(d.meshLights, [{ name: 'Test Mesh', low: 20, high: 70, lowSet: true, highSet: true }]);
    assert.deepEqual(d.lightMotion, [{ switch: 'Test Mesh', light: 'Test Mesh', host: 'Test Mesh', on: true, off: true, seconds: 300, limited: false, window: null }]);
    assert.equal(d.meshAll?.[0].vars[0].k, 'motion_low_threshold');
    assert.deepEqual(d.panelAll?.[0].vars[0], { k: 'pir_motion_detection_low_threshold', v: '14', s: false });
  } finally {
    client.close();
    agent.kill();
  }
});

test('agent: the panels\' copy of a switch: only the allowed settings, by the switch\'s name', { skip, timeout: 30_000 }, async () => {
  const port = await freePort();
  const agent = await startAgent(port);
  const client = new PanelClient({ host: '127.0.0.1', port, token: TOKEN });
  try {
    const first = once(client, 'state') as Promise<[PanelState]>;
    client.start();
    await first;
    assert.deepEqual(await client.meshConfig('Test Switch', 'motionLow', 30), { before: 20, now: 30 });
    await assert.rejects(client.meshConfig('Nope', 'led', 100), /no switch called/);
    await assert.rejects(client.meshConfig('Test Switch', 'reboot', 1), /not a setting/);
    await assert.rejects(client.meshConfig('Test Switch', 'motionLow', 256), /bad value/);
    await assert.rejects(client.meshConfig('Test Switch', 'dimMax', 1001), /bad value/);
    // The panel itself: only the listed settings, within their ranges.
    assert.deepEqual(await client.ownConfig('motionLow', 30), { before: 16, now: 30 });
    const unsupported = await client.ownConfig('reboot', 1).then(() => null, (e: unknown) => e as Error & { refusal?: string });
    assert.match(unsupported?.message ?? '', /not a setting/);
    assert.equal(unsupported?.refusal, 'unsupported', 'the agent sends the code with it, so the words are not needed');
    const badValue = await client.ownConfig('brightness', 0).then(() => null, (e: unknown) => e as Error & { refusal?: string });
    assert.match(badValue?.message ?? '', /bad value/);
    assert.equal(refusalOf(badValue), null, 'a bad value is no refusal the plugin acts on');
    // The panel's own lights: only the dim range, on a light of this panel, within the range.
    assert.deepEqual(await client.loadConfig('gangbox_peripheral_0', 'dimMin', 300), { before: 200, now: 300 });
    await assert.rejects(client.loadConfig('gangbox_peripheral_0', 'intensity', 5), /not a setting/);
    await assert.rejects(client.loadConfig('gangbox_peripheral_0', 'dimMin', 1001), /bad value/);
    await assert.rejects(client.loadConfig('hardware_peripheral', 'dimMin', 5), /not one of this panel/);
    await assert.rejects(client.loadConfig('gangbox_peripheral_7', 'dimMin', 5), /no light/);
    // Dimming by the switch's name takes the other path.
    await client.meshSet('Anything', { on: true, level: 300 }, 'Test Switch');
    await assert.rejects(client.meshSet('Anything', { on: true }, 'Nope'), /no switch called/);
  } finally {
    client.close();
    agent.kill();
  }
});

test('agent: a panel is told a mesh light\'s state only for a light it knows, with sane values', { skip, timeout: 30_000 }, async () => {
  const port = await freePort();
  const agent = await startAgent(port);
  const client = new PanelClient({ host: '127.0.0.1', port, token: TOKEN });
  try {
    const first = once(client, 'state') as Promise<[PanelState]>;
    client.start();
    await first;
    assert.deepEqual(await client.meshSet('Test Mesh', { on: true, level: 300 }), { readMs: 1, writeMs: 2 }, 'the agent says how long it took');
    await assert.rejects(client.meshSet('Not A Light', { on: true }), /no mesh light called/);
    await assert.rejects(client.meshSet('Test Mesh', { level: 5000 }), /bad level/);
    await assert.rejects(client.meshSet('Test Mesh', {}), /nothing to set/);
    await assert.rejects(client.meshSet('x'.repeat(100), { on: true }), /bad light name/);
  } finally {
    client.close();
    agent.kill();
  }
});

test('client: an agent that closes before greeting (not the allowed address) is explained', { timeout: 10_000 }, async () => {
  const server = createServer((socket) => socket.destroy());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const client = new PanelClient({ host: '127.0.0.1', port, token: 'cd'.repeat(32) });
  try {
    const down = once(client, 'down') as Promise<[string]>;
    client.start();
    const [reason] = await down;
    assert.match(reason, /only lets in the address Homebridge had when the agent was installed/);
  } finally {
    client.close();
    server.close();
  }
});

test('client: a new reason while still down is reported too (nothing listening, then refused)', { timeout: 20_000 }, async () => {
  const port = await freePort();
  const client = new PanelClient({ host: '127.0.0.1', port, token: 'cd'.repeat(32) });
  const reasons: string[] = [];
  client.on('down', (reason) => reasons.push(reason));
  const server = createServer((socket) => socket.destroy());
  try {
    client.start();
    await until(() => reasons.length === 1);
    assert.match(reasons[0], /nothing is listening/);
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    for (let i = 0; i < 400 && reasons.length < 2; i++) await sleep(25); // the retry waits a few seconds
    assert.match(reasons[1], /only lets in the address/);
  } finally {
    client.close();
    server.close();
  }
});

test('agent: a wrong token never connects, and says why', { skip, timeout: 30_000 }, async () => {
  const port = await freePort();
  const agent = await startAgent(port);
  const client = new PanelClient({ host: '127.0.0.1', port, token: 'cd'.repeat(32) });
  let up = false;
  client.on('up', () => (up = true));
  try {
    const down = once(client, 'down') as Promise<[string]>;
    client.start();
    const [reason] = await down;
    assert.match(reason, /refused the token/);
    assert.equal(up, false);
    await assert.rejects(client.set('gangbox_peripheral_0', { on: true }), /not connected/);
  } finally {
    client.close();
    agent.kill();
  }
});

type Hap = typeof HapNodejs;
const require = createRequire(import.meta.url);
let hap: Hap | null = null;
try {
  hap = require('@homebridge/hap-nodejs') as Hap;
} catch {
  hap = null;
}

test('agent: through the platform, the panel\'s lights appear in Home and work; the agent stopping shows No Response', { skip: skip || !hap, timeout: 40_000 }, async () => {
  const h = hap as Hap;
  const port = await freePort();
  let agent = await startAgent(port);
  const api = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const registered: PlatformAccessory[] = [];
  api.hap = h;
  api.user = { storagePath: () => mkdtempSync(join(tmpdir(), 'hb-')) };
  api.platformAccessory = function (name: string, uuid: string): PlatformAccessory {
    return Object.assign(new h.Accessory(name, uuid), { context: {} }) as unknown as PlatformAccessory;
  };
  api.registerPlatformAccessories = (_p: string, _n: string, list: PlatformAccessory[]) => registered.push(...list);
  api.updatePlatformAccessories = () => {};
  const unregistered: PlatformAccessory[] = [];
  api.unregisterPlatformAccessories = (_p: string, _n: string, list: PlatformAccessory[]) => unregistered.push(...list);
  const lines: string[] = [];
  const log = Object.fromEntries(['info', 'warn', 'error', 'debug'].map((l) => [l, (...a: unknown[]) => lines.push(a.join(' '))])) as unknown as Logging;
  const config = { platform: PLATFORM_NAME, panels: { enabled: true, devices: [{ name: 'Family Room', host: '127.0.0.1', port, token: TOKEN, motion: true }] } };
  const platform = new BrilliantLocalPlatform(log, config as unknown as PlatformConfig, api as unknown as API);
  try {
    api.emit('didFinishLaunching');
    for (let i = 0; i < 100 && registered.length < 3; i++) await sleep(50);
    assert.deepEqual(registered.map((a) => a.displayName).sort(), ['Family Room Motion', 'Test Lamp', 'Test Light'], 'lights and motion, not the always-on circuit');
    const lamp = registered.find((a) => a.displayName === 'Test Lamp') as unknown as HapNodejs.Accessory;
    const on = lamp.getService(h.Service.Lightbulb)!.getCharacteristic(h.Characteristic.On);
    const brightness = lamp.getService(h.Service.Lightbulb)!.getCharacteristic(h.Characteristic.Brightness);
    assert.equal(on.value, true);
    assert.equal(brightness.value, 60);
    await on.handleSetRequest(false);
    await until(() => on.value === false);
    assert.equal(on.value, false, 'the panel\'s new state came back');
    await brightness.handleSetRequest(25);
    await until(() => brightness.value === 25);
    assert.equal(brightness.value, 25);

    // A partial or empty state (as a bus hiccup could send) never removes a light from Home:
    // the missing light shows No Response, and comes back with the next full state.
    const client = platform.panelClients[0];
    const full = client.state as PanelState;
    client.emit('state', { panel: full.panel, loads: [], motion: null, motionLevel: null });
    assert.deepEqual(unregistered, [], 'nothing removed');
    await assert.rejects(on.handleGetRequest(), (err: unknown) => err === h.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    client.emit('state', full);
    assert.equal(await on.handleGetRequest(), false, 'back with the full state');

    agent.kill();
    await once(agent, 'exit');
    for (let i = 0; i < 100 && platform.panelClients[0].isUp; i++) await sleep(50);
    await assert.rejects(on.handleGetRequest(), (err: unknown) => err === h.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    agent = await startAgent(port);
    for (let i = 0; i < 200 && !platform.panelClients[0].isUp; i++) await sleep(50);
    assert.equal(platform.panelClients[0].isUp, true, 'reconnected after the agent restarted');
    assert.match(lines.join('\n'), /\[Family Room\] Connected to the panel agent/);
  } finally {
    api.emit('shutdown');
    agent.kill();
  }
});

test('agent: through the platform, the panel\'s motion level reaches the Details tab without touching its lights in Home', { skip: skip || !hap, timeout: 40_000 }, async () => {
  const h = hap as Hap;
  const port = await freePort();
  const agent = await startAgent(port);
  const storage = mkdtempSync(join(tmpdir(), 'hb-'));
  const api = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const registered: PlatformAccessory[] = [];
  api.hap = h;
  api.user = { storagePath: () => storage };
  api.platformAccessory = function (name: string, uuid: string): PlatformAccessory {
    return Object.assign(new h.Accessory(name, uuid), { context: {} }) as unknown as PlatformAccessory;
  };
  api.registerPlatformAccessories = (_p: string, _n: string, list: PlatformAccessory[]) => registered.push(...list);
  api.updatePlatformAccessories = () => {};
  api.unregisterPlatformAccessories = () => {};
  const log = Object.fromEntries(['info', 'warn', 'error', 'debug'].map((l) => [l, () => {}])) as unknown as Logging;
  const config = { platform: PLATFORM_NAME, panels: { enabled: true, devices: [{ name: 'Family Room', host: '127.0.0.1', port, token: TOKEN, motion: true }] } };
  const platform = new BrilliantLocalPlatform(log, config as unknown as PlatformConfig, api as unknown as API);
  const file = join(storage, 'brilliant-local', 'device-details.json');
  const panelMotion = (): { level?: number | null; now?: boolean | null } | undefined => {
    try {
      return (JSON.parse(readFileSync(file, 'utf8')) as { panels: { motion?: { level?: number | null; now?: boolean | null } }[] }).panels[0]?.motion;
    } catch {
      return undefined;
    }
  };
  try {
    api.emit('didFinishLaunching');
    for (let i = 0; i < 100 && registered.length < 3; i++) await sleep(50);
    const client = platform.panelClients[0];
    const states: PanelState[] = [];
    client.on('state', (s) => states.push(s));
    atThePanel(client, { motionLevel: 72 });
    atThePanel(client, { motion: true, motionLevel: 89 });
    for (let i = 0; i < 300 && panelMotion()?.level !== 89; i++) await sleep(50);
    assert.deepEqual([panelMotion()?.level, panelMotion()?.now], [89, true], 'the live level and motion are on the Details tab');
    assert.deepEqual(states.map((s) => [s.motion, s.motionLevel]), [[true, 89]], 'the level alone never reached the lights and rules as a new state');
    const motion = registered.find((a) => a.displayName === 'Family Room Motion') as unknown as HapNodejs.Accessory;
    assert.equal(motion.getService(h.Service.MotionSensor)!.getCharacteristic(h.Characteristic.MotionDetected).value, true);
  } finally {
    api.emit('shutdown');
    agent.kill();
  }
});

test('agent: a renamed panel keeps its accessories in Home (they are keyed by its id), and its motion sensor follows the new name', { skip: skip || !hap, timeout: 40_000 }, async () => {
  const h = hap as Hap;
  const port = await freePort();
  const agent = await startAgent(port);
  const api = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const registered: PlatformAccessory[] = [];
  const unregistered: PlatformAccessory[] = [];
  api.hap = h;
  api.user = { storagePath: () => mkdtempSync(join(tmpdir(), 'hb-')) };
  api.platformAccessory = function (name: string, uuid: string): PlatformAccessory {
    return Object.assign(new h.Accessory(name, uuid), { context: {} }) as unknown as PlatformAccessory;
  };
  api.registerPlatformAccessories = (_p: string, _n: string, list: PlatformAccessory[]) => registered.push(...list);
  api.updatePlatformAccessories = () => {};
  api.unregisterPlatformAccessories = (_p: string, _n: string, list: PlatformAccessory[]) => unregistered.push(...list);
  const log = Object.fromEntries(['info', 'warn', 'error', 'debug'].map((l) => [l, () => {}])) as unknown as Logging;
  // Made when the panel was still called "Family Room"; it is called "Lounge" now, with that old name as its id.
  const motionUuid = h.uuid.generate('homebridge-brilliant-local:panel-motion:Family Room:');
  const cached = Object.assign(new h.Accessory('Family Room Motion', motionUuid), { context: { kind: 'panel-motion', panel: 'Family Room', load: '', name: 'Family Room Motion' }, updateDisplayName(name: string) { (this as unknown as { displayName: string }).displayName = name; } }) as unknown as PlatformAccessory;
  const config = { platform: PLATFORM_NAME, panels: { enabled: true, devices: [{ name: 'Lounge', id: 'Family Room', host: '127.0.0.1', port, token: TOKEN, motion: true }] } };
  const platform = new BrilliantLocalPlatform(log, config as unknown as PlatformConfig, api as unknown as API);
  platform.configureAccessory(cached);
  try {
    api.emit('didFinishLaunching');
    for (let i = 0; i < 100 && !registered.some((a) => a.displayName === 'Test Lamp'); i++) await sleep(50);
    await sleep(200);
    assert.deepEqual(unregistered, [], 'the cached accessory is kept, not removed as stale');
    assert.ok(!registered.some((a) => /Motion/.test(a.displayName)), 'no second motion sensor is made');
    assert.equal((cached.context as { name: string }).name, 'Lounge Motion', 'its name follows the panel\'s new name');
    assert.equal(cached.displayName, 'Lounge Motion');
    const lamp = registered.find((a) => a.displayName === 'Test Lamp') as PlatformAccessory;
    const lampContext = lamp.context as { panel: string; load: string };
    assert.equal(lampContext.panel, 'Family Room', 'new lights are keyed by the id too');
    assert.equal(lamp.UUID, h.uuid.generate(`homebridge-brilliant-local:panel-light:Family Room:${lampContext.load}`));
  } finally {
    api.emit('shutdown');
    agent.kill();
  }
});

test('agent: a light hidden in the settings never appears in Home, and is removed if it was there', { skip: skip || !hap, timeout: 40_000 }, async () => {
  const h = hap as Hap;
  const port = await freePort();
  const agent = await startAgent(port);
  const api = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const registered: PlatformAccessory[] = [];
  const unregistered: PlatformAccessory[] = [];
  api.hap = h;
  api.user = { storagePath: () => mkdtempSync(join(tmpdir(), 'hb-')) };
  api.platformAccessory = function (name: string, uuid: string): PlatformAccessory {
    return Object.assign(new h.Accessory(name, uuid), { context: {} }) as unknown as PlatformAccessory;
  };
  api.registerPlatformAccessories = (_p: string, _n: string, list: PlatformAccessory[]) => registered.push(...list);
  api.updatePlatformAccessories = () => {};
  api.unregisterPlatformAccessories = (_p: string, _n: string, list: PlatformAccessory[]) => unregistered.push(...list);
  const log = Object.fromEntries(['info', 'warn', 'error', 'debug'].map((l) => [l, () => {}])) as unknown as Logging;
  // Test Light was in Home under the panel's earlier settings; now it's hidden, listed by the panel's id for it (compared without case; a name works too).
  const lampUuid = h.uuid.generate(`homebridge-brilliant-local:panel-light:Family Room:gangbox_peripheral_0`);
  const cached = Object.assign(new h.Accessory('Test Light', lampUuid), { context: { kind: 'panel-light', panel: 'Family Room', load: 'gangbox_peripheral_0', name: 'Test Light' } }) as unknown as PlatformAccessory;
  const config = { platform: PLATFORM_NAME, panels: { enabled: true, devices: [{ name: 'Family Room', host: '127.0.0.1', port, token: TOKEN, motion: true, hide: ['Gangbox_Peripheral_0'] }] } };
  const platform = new BrilliantLocalPlatform(log, config as unknown as PlatformConfig, api as unknown as API);
  platform.configureAccessory(cached);
  try {
    api.emit('didFinishLaunching');
    assert.deepEqual(unregistered, [cached], 'removed at start-up');
    for (let i = 0; i < 100 && registered.length < 2; i++) await sleep(50);
    await sleep(200);
    assert.deepEqual(registered.map((a) => a.displayName).sort(), ['Family Room Motion', 'Test Lamp'], 'the hidden light never comes back');

    // The panel stops reporting its motion sensor: No Response, not removed.
    const motion = registered.find((a) => a.displayName === 'Family Room Motion') as unknown as HapNodejs.Accessory;
    const detected = motion.getService(h.Service.MotionSensor)!.getCharacteristic(h.Characteristic.MotionDetected);
    const client = platform.panelClients[0];
    client.emit('state', { ...(client.state as PanelState), motion: null });
    await assert.rejects(detected.handleGetRequest(), (err: unknown) => err === h.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    assert.equal(unregistered.length, 1);

    // A light renamed on the panel: its cached name follows, so the start-up hide check is current.
    const state = client.state as PanelState;
    client.emit('state', { ...state, loads: state.loads.map((l) => (l.name === 'Test Lamp' ? { ...l, name: 'Reading Lamp' } : l)) });
    const lamp = registered.find((a) => a.displayName === 'Test Lamp') as PlatformAccessory;
    assert.equal((lamp.context as { name: string }).name, 'Reading Lamp');
  } finally {
    api.emit('shutdown');
    agent.kill();
  }
});

test('settings page: a panel\'s own lights are listed from its agent, with their ids', { skip }, async () => {
  const port = await freePort();
  const agent = await startAgent(port);
  try {
    const lights = await readPanelLights('127.0.0.1', port, TOKEN);
    assert.ok(lights.length > 0);
    assert.ok(lights.every((l) => typeof l.name === 'string' && typeof l.id === 'string' && l.id !== ''));
    await assert.rejects(readPanelLights('127.0.0.1', port, 'cd'.repeat(32), 3000), /didn't answer/);
  } finally {
    agent.kill();
  }
});

test('client: a refusal is known by the agent\'s code; an agent from before codes by its words; an unknown code is ignored', () => {
  const coded = (refusal: unknown, message = 'the panel refused: worded some other way'): Error => Object.assign(new Error(message), { refusal });
  assert.equal(refusalOf(coded('unsupported')), 'unsupported');
  assert.equal(refusalOf(coded('not_writable')), 'not_writable');
  assert.equal(refusalOf(coded('not_shown')), 'not_shown');
  assert.equal(refusalOf(coded('reboot_now')), null, 'a code this plugin does not know');
  assert.equal(refusalOf(new Error('the panel refused: not a setting this agent changes')), 'unsupported');
  assert.equal(refusalOf(new Error('the panel refused: the panel does not let "x" be changed')), 'not_writable');
  assert.equal(refusalOf(new Error('the panel refused: the panel did not show "x"')), 'not_shown');
  assert.equal(refusalOf(new Error('the panel did not answer in time')), null);
  assert.equal(refusalOf(null), null);
  assert.equal(refusalOf('text'), null);
});
