// The settings checks, and the whole platform on Homebridge's own HAP library: HomeKit values
// set and read through the plugin, encrypted onto a simulated mesh, answered by simulated
// Brilliant switches.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { API, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';
import type * as HapNodejs from '@homebridge/hap-nodejs';
import {
  DEFAULT_MESH_ADDRESS,
  DEFAULT_NAME,
  DEFAULT_PANEL_PORT,
  DEFAULT_POLL_SECONDS,
  DEFAULT_RADIO_SOCKET,
  isMeshAddress,
  parseSettings,
} from '../src/config.js';
import { MeshMotionSensor } from '../src/accessories.js';
import type { DiscoveredSwitch } from '../src/mesh/devices.js';
import { BrilliantLocalPlatform } from '../src/platform.js';
import { PLATFORM_NAME, PLUGIN_NAME } from '../src/settings.js';
import { SimulatedMesh } from './helpers/simulated-mesh.js';
import { inputSocketPath } from '../src/inputSocket.js';
import { send as sendInput } from '../src/sendMotionCli.js';

test('settings: nothing configured means both parts off, with no errors', () => {
  const { settings, errors } = parseSettings({ platform: PLATFORM_NAME });
  assert.deepEqual(errors, []);
  assert.equal(settings.name, DEFAULT_NAME);
  assert.equal(settings.mesh.enabled, false);
  assert.equal(settings.panels.enabled, false);
});

test('settings: a full mesh section is read as given, with defaults for the rest', () => {
  const { settings, errors } = parseSettings({
    name: 'Brilliant',
    mesh: {
      enabled: true,
      keysFile: '/home/user/mesh.json',
      lights: [{ address: 12, name: 'Hallway' }],
      motionSensors: [{ address: 12, name: 'Hallway motion' }, { address: 15, name: 'Stairs motion' }],
    },
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(settings.mesh, {
    enabled: true,
    keysFile: '/home/user/mesh.json',
    lights: [{ address: 12, name: 'Hallway' }],
    motionSensors: [
      { address: 12, name: 'Hallway motion' },
      { address: 15, name: 'Stairs motion' },
    ],
    companions: [],
    discover: true,
    hide: [],
    motionAll: false,
    mirrorCompanions: false,
    nameSuffix: '',
    address: DEFAULT_MESH_ADDRESS,
    radioSocket: DEFAULT_RADIO_SOCKET,
    pollSeconds: DEFAULT_POLL_SECONDS,
    adapter: 'builtin',
    logSensorLevels: false,
    keepPanelLevels: true,
  });
  assert.equal(parseSettings({ mesh: { keysFile: '/k', keepPanelLevels: false } }).settings.mesh.keepPanelLevels, false);
});

test('settings: the name suffix is read at the top, trimmed to 20 characters, and reaches the mesh section', () => {
  const { settings } = parseSettings({ nameSuffix: ' Test ', mesh: { keysFile: '/k' } });
  assert.equal(settings.nameSuffix, 'Test');
  assert.equal(settings.mesh.nameSuffix, 'Test');
  assert.equal(parseSettings({ nameSuffix: 'x'.repeat(40) }).settings.nameSuffix.length, 20);
  assert.equal(parseSettings({}).settings.nameSuffix, '');
  // The tickbox: off adds nothing but keeps the word in the settings; on, or never touched, adds it.
  assert.equal(parseSettings({ nameSuffix: 'Test', nameSuffixOn: false, mesh: { keysFile: '/k' } }).settings.mesh.nameSuffix, '');
  assert.equal(parseSettings({ nameSuffix: 'Test', nameSuffixOn: true }).settings.nameSuffix, 'Test');
  assert.equal(parseSettings({ nameSuffix: 'Test', nameSuffixOn: 'no' }).settings.nameSuffix, 'Test', 'only a real false turns it off');
});

test('settings: switches to hide, a motion sensor for every switch, and turning the keys file\'s list off', () => {
  const { settings, errors } = parseSettings({ mesh: { keysFile: '/k', hide: [50, 50, null, 'x'], motionAll: true, discover: false } });
  assert.deepEqual(settings.mesh.hide, [50]);
  assert.equal(settings.mesh.motionAll, true);
  assert.equal(settings.mesh.discover, false);
  assert.deepEqual(errors, ['mesh.hide: "x" is not a mesh address (1 to 32767)']);
});

test('settings: a companion can never be a light (it would be commanded); it can be a motion sensor', () => {
  const { settings, errors } = parseSettings({
    mesh: {
      keysFile: '/k',
      lights: [{ address: 34, name: 'Ceiling Light' }, { address: 35, name: 'Ceiling Light (upstairs)' }],
      motionSensors: [{ address: 35, name: 'Upstairs motion' }],
      companions: [35, 35, 'x', 0, null],
    },
  });
  assert.deepEqual(settings.mesh.lights, [{ address: 34, name: 'Ceiling Light' }]);
  assert.deepEqual(settings.mesh.motionSensors, [{ address: 35, name: 'Upstairs motion' }]);
  assert.deepEqual(settings.mesh.companions, [35]);
  assert.match(errors.join('\n'), /Ceiling Light \(upstairs\) \(35\) is listed as a companion/);
  assert.equal(errors.length, 3, 'the companion light, "x" and 0');
});

test('settings: a panel\'s id keeps its accessories when it is renamed: it defaults to the name, and two panels can\'t share one', () => {
  const t = 'ab'.repeat(32);
  const ok = parseSettings({ panels: { devices: [{ name: 'Lounge', id: ' Family Room ', host: 'a', token: t }, { name: 'Study', host: 'b', token: t }] } });
  assert.deepEqual(ok.settings.panels.devices.map((d) => [d.name, d.id]), [['Lounge', 'Family Room'], ['Study', 'Study']]);
  assert.deepEqual(ok.errors, []);
  const clash = parseSettings({ panels: { devices: [{ name: 'Lounge', id: 'Study', host: 'a', token: t }, { name: 'Study', host: 'b', token: t }] } });
  assert.match(clash.errors.join('\n'), /more than one panel has the id Study/);
  assert.equal(clash.settings.panels.devices.length, 0, 'neither panel keeps the id: which one comes first must not decide');
});

test('settings: a panel\'s hide list', () => {
  const ok = parseSettings({ panels: { devices: [{ name: 'P', host: 'h', token: 'ab'.repeat(32), hide: [' Main Hallway Spare ', ''] }] } });
  assert.deepEqual(ok.settings.panels.devices[0].hide, ['Main Hallway Spare']);
  const bad = parseSettings({ panels: { devices: [{ name: 'P', host: 'h', token: 'ab'.repeat(32), hide: 'x' }] } });
  assert.match(bad.errors.join('\n'), /hide must be a list/);
  // One bad entry (an empty row from the settings form, a number) doesn't lose the others.
  const mixed = parseSettings({ panels: { devices: [{ name: 'P', host: 'h', token: 'ab'.repeat(32), hide: ['Main Hallway Spare', null, '', 7] }] } });
  assert.deepEqual(mixed.settings.panels.devices[0].hide, ['Main Hallway Spare']);
  assert.equal(mixed.errors.length, 1, 'only the number is reported');
}); 

test('settings: the plugin address, radio socket and poll interval can be changed, within limits', () => {
  const ok = parseSettings({ mesh: { keysFile: '/k', address: 30000, radioSocket: '/tmp/r.sock', pollSeconds: 0 } });
  assert.deepEqual(ok.errors, []);
  assert.deepEqual([ok.settings.mesh.address, ok.settings.mesh.radioSocket, ok.settings.mesh.pollSeconds], [30000, '/tmp/r.sock', 0]);
  const bad = parseSettings({ mesh: { keysFile: '/k', address: 0x8000, pollSeconds: 5 } });
  assert.equal(bad.errors.length, 2);
  assert.deepEqual([bad.settings.mesh.address, bad.settings.mesh.pollSeconds], [DEFAULT_MESH_ADDRESS, DEFAULT_POLL_SECONDS]);
  assert.equal(parseSettings({ mesh: { keysFile: '/k', adapter: 'usb' } }).settings.mesh.adapter, 'usb');
  assert.equal(parseSettings({ mesh: { keysFile: '/k', logSensorLevels: true } }).settings.mesh.logSensorLevels, true);
  assert.equal(parseSettings({ mesh: { keysFile: '/k', logSensorLevels: 'yes' } }).settings.mesh.logSensorLevels, false);
  const odd = parseSettings({ mesh: { keysFile: '/k', keepPanelLevels: 'false' } });
  assert.equal(odd.settings.mesh.keepPanelLevels, true);
  assert.ok(odd.errors.some((e) => /mesh\.keepPanelLevels must be true or false/.test(e)), odd.errors.join(' / '));
  assert.equal(parseSettings({ mesh: { keysFile: '/k', keepPanelLevels: false } }).settings.mesh.keepPanelLevels, false);
  assert.equal(parseSettings({ mesh: { keysFile: '/k', adapter: 'hci3' } }).settings.mesh.adapter, 'hci3');
  for (const adapter of ['hci4', 'USB', 1, 'usb; x']) {
    const wrong = parseSettings({ mesh: { keysFile: '/k', adapter } });
    assert.equal(wrong.settings.mesh.adapter, 'builtin');
    assert.match(wrong.errors.join(), /mesh\.adapter/);
  }
  const clash = parseSettings({ mesh: { keysFile: '/k', address: 12, lights: [{ address: 12, name: 'Hall' }] } });
  assert.match(clash.errors.join('\n'), /also a switch's address/);
});

test('settings: blank light and motion rows from the form are skipped without an error; a light without a name is still reported', () => {
  const { settings, errors } = parseSettings({ mesh: { keysFile: '/k', lights: [null, {}, { address: null }, { name: ' ' }, { address: 31, name: 'Hall' }], motionSensors: [{}, { address: 36 }] } });
  assert.deepEqual(settings.mesh.lights, [{ address: 31, name: 'Hall' }]);
  assert.deepEqual(errors, [], 'a motion sensor without a name is fine: it is named after its light');
  assert.deepEqual(settings.mesh.motionSensors, [{ address: 36 }]);
});

test('settings: a blank panel row from the form (only defaults, or nothing) is ignored without an error', () => {
  const { settings, errors } = parseSettings({ panels: { enabled: true, devices: [{ port: 38765, motion: false }, {}, { name: 'Family', host: '192.0.2.10', token: 'ab'.repeat(32) }] } });
  assert.deepEqual(errors, []);
  assert.deepEqual(settings.panels.devices.map((d) => d.name), ['Family']);
});

test('settings: without a keys file the switches stay on (their accessories show No Response) and it is reported', () => {
  const { settings, errors } = parseSettings({ mesh: { enabled: true } });
  assert.equal(settings.mesh.enabled, true);
  assert.equal(settings.mesh.keysFile, '');
  assert.match(errors.join('\n'), /keysFile is required/);
});

test('settings: bad and duplicate addresses are reported and left out', () => {
  const { settings, errors } = parseSettings({
    mesh: {
      enabled: true,
      keysFile: '/k.json',
      lights: [
        { address: 0, name: 'Zero' },
        { address: 40000, name: 'Too big' },
        { address: 1.5, name: 'Fraction' },
        { address: 7, name: '' },
        { address: 8, name: 'Kept' },
        { address: 8, name: 'Twice' },
      ],
    },
  });
  assert.deepEqual(settings.mesh.lights, [{ address: 8, name: 'Kept' }]);
  assert.equal(errors.length, 5);
});

test('settings: mesh addresses are unicast, 1 to 0x7FFF', () => {
  assert.ok(isMeshAddress(1));
  assert.ok(isMeshAddress(0x7fff));
  for (const bad of [0, 0x8000, 0xffff, -1, 2.5, '5', null]) assert.ok(!isMeshAddress(bad), String(bad));
});

test('settings: panels need a name, host and token; the port has a default', () => {
  const { settings, errors } = parseSettings({
    panels: {
      enabled: true,
      devices: [
        { name: 'Family room', host: '192.0.2.10', token: 'ab'.repeat(32) },
        { name: 'No token', host: '192.0.2.11' },
        { name: 'Bad port', host: '192.0.2.12', token: 'ab'.repeat(32), port: 70000 },
        { name: 'Short token', host: '192.0.2.13', token: 'x' },
      ],
    },
  });
  assert.equal(settings.panels.enabled, true);
  assert.deepEqual(settings.panels.devices, [{ name: 'Family room', id: 'Family room', host: '192.0.2.10', port: DEFAULT_PANEL_PORT, token: 'ab'.repeat(32), motion: false, hide: [] }]);
  assert.equal(errors.length, 3);
});

type Hap = typeof HapNodejs;
type HapAccessory = HapNodejs.Accessory;
const require = createRequire(import.meta.url);
let hap: Hap | null = null;
let loadError = '';
try {
  hap = require('@homebridge/hap-nodejs') as Hap;
} catch (err) {
  loadError = (err as Error).message.split('\n')[0];
}

if (!hap) {
  test('platform tests', { skip: `HAP library doesn't load on Node ${process.version}: ${loadError}` }, () => {});
} else {
  definePlatformTests(hap);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Every platform a test starts is shut down after it, pass or fail, so no timer outlives it. */
const started: EventEmitter[] = [];
test.afterEach(() => {
  for (const api of started.splice(0)) api.emit('shutdown');
});

function definePlatformTests(hap: Hap): void {
  const MESH = {
    enabled: true,
    keysFile: '/not/used/in/tests.json',
    lights: [
      { address: 31, name: 'Main Hallway' },
      { address: 34, name: 'Stairway Pendant' },
    ],
    motionSensors: [
      { address: 31, name: 'Main Hallway Motion' },
      { address: 35, name: 'Stairs Top Motion' },
    ],
  };

  function homebridge(config: Record<string, unknown>, options: { cached?: PlatformAccessory[]; sim?: SimulatedMesh; real?: boolean; devices?: DiscoveredSwitch[]; configFile?: string } = {}) {
    const api = new EventEmitter() as EventEmitter & Record<string, unknown>;
    const calls = { registered: [] as PlatformAccessory[], updated: [] as PlatformAccessory[], unregistered: [] as PlatformAccessory[] };
    const lines: string[] = [];
    api.hap = hap;
    const storage = mkdtempSync(join(tmpdir(), 'hb-'));
    api.user = { storagePath: () => storage, ...(options.configFile ? { configPath: () => options.configFile } : {}) };
    api.platformAccessory = function (name: string, uuid: string): PlatformAccessory {
      return Object.assign(new hap.Accessory(name, uuid), { context: {}, updateDisplayName: () => {} }) as unknown as PlatformAccessory;
    };
    api.registerPlatformAccessories = (plugin: string, platform: string, list: PlatformAccessory[]) => {
      assert.equal(plugin, PLUGIN_NAME);
      assert.equal(platform, PLATFORM_NAME);
      calls.registered.push(...list);
    };
    api.updatePlatformAccessories = (list: PlatformAccessory[]) => calls.updated.push(...list);
    api.unregisterPlatformAccessories = (_p: string, _n: string, list: PlatformAccessory[]) => calls.unregistered.push(...list);
    const log = Object.fromEntries(
      ['info', 'warn', 'error', 'debug'].map((level) => [level, (...args: unknown[]) => lines.push(`${level}: ${args.join(' ')}`)]),
    ) as unknown as Logging;
    const sim = options.sim ?? new SimulatedMesh();
    const overrides = options.real ? {} : { radio: sim, credentials: sim.creds, devices: options.devices, sequence: { n: 1, take(c = 1) { const f = this.n; this.n += c; return f; } }, pollGapMs: 1, limitsDelayMs: 5, replyTimeoutMs: 40, attempts: 2 };
    started.push(api);
    const platform = new BrilliantLocalPlatform(log, { platform: PLATFORM_NAME, ...config } as PlatformConfig, api as unknown as API, overrides);
    for (const a of options.cached ?? []) platform.configureAccessory(a);
    api.emit('didFinishLaunching');
    const accessory = (name: string) => {
      const a = [...platform.accessories.values()].find((x) => x.displayName === name);
      assert.ok(a, `accessory ${name}`);
      return a as unknown as HapAccessory;
    };
    return { api, platform, calls, lines, sim, accessory, storage };
  }

  /** HAP rejects a failed read or write with the bare status code: "No Response" in Home. */
  const noResponse = (err: unknown) => err === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE;
  const light = (a: HapAccessory) => a.getService(hap.Service.Lightbulb)!;
  const char = (a: HapAccessory, service: typeof hap.Service.Lightbulb | typeof hap.Service.MotionSensor, c: typeof hap.Characteristic.On) =>
    a.getService(service)!.getCharacteristic(c);

  test('platform: reports what is configured, and never logs a panel token', () => {
    const { lines } = homebridge({
      panels: { enabled: true, devices: [{ name: 'Family room', host: '192.0.2.10', token: 'fe'.repeat(32) }] },
    });
    const log = lines.join('\n');
    assert.match(log, /Mesh: off/);
    assert.match(log, /Panels: 1 configured \(Family room\)/);
    assert.doesNotMatch(log, /fefefefe/);
  });

  test('platform: with the sensor level log on, every switch that sends motion is logged (companions too, not switches without motion set up), to a private file', async () => {
    const devices: DiscoveredSwitch[] = [
      { address: 52, name: 'Hallway Bedroom', role: 'light', motion: true },
      { address: 53, name: 'Hallway Entrance', role: 'light' },
      { address: 54, name: 'Spare', role: 'light', motion: false },
      { address: 55, name: 'Remote', role: 'companion', motion: true },
    ];
    const sim = new SimulatedMesh();
    sim.addSwitch(52, { properties: { 0x0b: 14, 0x05: 8, 0x06: 20 } });
    const remote = sim.addSwitch(55, { properties: { 0x0b: 9, 0x05: 8, 0x06: 20 } });
    sim.addSwitch(31);
    sim.addSwitch(34);
    const off = homebridge({ mesh: { ...MESH, logSensorLevels: false } }, { devices });
    assert.doesNotMatch(off.lines.join('\n'), /logging .* motion sensor/);
    off.platform.mesh?.stop();
    const { lines, platform } = homebridge({ mesh: { ...MESH, logSensorLevels: true } }, { sim, devices });
    const found = /Mesh: logging (\d+) motion sensor\(s\)' levels to (\S+)\./.exec(lines.join('\n'));
    assert.ok(found, 'it says what it logs and where');
    assert.equal(found[1], '3', 'Hallway Bedroom, Hallway Entrance (an older keys file says nothing about motion) and the Remote companion');
    assert.match(found[2], /brilliant-local\/sensor-levels\.csv$/);
    sim.from(52, 0xffff, Buffer.from([0xc1, 0x20, 0x08, 0x13, 0x0c, 0x01, 0x00, 0x00]));
    sim.from(55, 0xffff, Buffer.from([0xc1, 0x20, 0x08, 0x13, 0x0c, 0x01, 0x00, 0x00]));
    const end = Date.now() + 5000;
    while (Date.now() < end && !(existsSync(found[2]) && /,level,14,/.test(readFileSync(found[2], 'utf8')) && /,Remote,55,level,9,/.test(readFileSync(found[2], 'utf8')))) await new Promise((r) => setTimeout(r, 25));
    platform.mesh?.stop();
    const text = readFileSync(found[2], 'utf8');
    assert.match(text, /,Hallway Bedroom,52,motion,/);
    assert.match(text, /,Hallway Bedroom,52,level,14,8,20,/);
    assert.match(text, /,Remote,55,level,9,8,20,/);
    assert.ok(remote.received.every((a) => a[0] === 0xc1 && a[3] === 0x11), 'the companion was only sent property reads');
    assert.doesNotMatch(text, /,Spare,54,/);
  });

  test("platform: with the level log on, a motion input's motion (over the socket or from Home) and its end are logged, with a row when the log starts", async () => {
    const devices = [{ address: 52, name: 'Hallway Bedroom', role: 'light', motion: true }] as DiscoveredSwitch[];
    const sim = new SimulatedMesh();
    sim.addSwitch(52);
    const motionRules = { enabled: true, inputs: ['Stairway Ring'], rules: [{ light: 'Hallway Bedroom', profiles: [{ sensors: ['Stairway Ring'], when: 'always' }] }] };
    const { platform, storage } = homebridge({ mesh: { ...MESH, logSensorLevels: true }, motionRules }, { sim, devices });
    const sock = inputSocketPath(join(storage, 'brilliant-local'));
    const end = Date.now() + 5000;
    while (Date.now() < end && !existsSync(sock)) await new Promise((r) => setTimeout(r, 25));
    assert.equal(await sendInput(sock, 'stairway ring'), 'ok');
    assert.equal(await sendInput(sock, 'Stairway Ring', 3000, true), 'ok');
    assert.equal(await sendInput(sock, 'Nowhere', 3000, true), 'unknown input');
    const inputs = (platform as unknown as { inputs: { set(on: boolean): void; stop(): void }[] }).inputs;
    inputs[0]?.set(true);
    platform.mesh?.stop();
    const text = readFileSync(join(storage, 'brilliant-local', 'sensor-levels.csv'), 'utf8');
    const rows = text.split('\n').filter((l) => l.includes(',input,')).map((l) => l.split(',').slice(1).join(','));
    assert.deepEqual(rows, ['Stairway Ring,input,level,,,,,connected', 'Stairway Ring,input,motion,,,,,socket', 'Stairway Ring,input,cleared,,,,,socket', 'Stairway Ring,input,motion,,,,,home']);
    assert.doesNotMatch(text, /Nowhere/);
    for (const i of inputs) i.stop();
    (platform as unknown as { inputSocket?: { stop(): void } }).inputSocket?.stop();
  });

  test("platform: with the level log on, the panels' motion level is kept on and their levels (and when they stop) are logged; not with it off", async () => {
    const devices = [{ address: 52, name: 'Hallway Bedroom', role: 'light', motion: true }] as DiscoveredSwitch[];
    const panels = { enabled: true, devices: [{ name: 'Family room', host: '127.0.0.1', port: 1, token: 'fe'.repeat(32), motion: true }] };
    for (const mesh of [{ ...MESH, logSensorLevels: false }, { ...MESH, logSensorLevels: true, keepPanelLevels: false }]) {
      const h = homebridge({ mesh, panels }, { devices });
      assert.doesNotMatch(h.lines.join('\n'), /keeping motion level reporting on/, JSON.stringify(mesh));
      h.platform.mesh?.stop();
      h.api.emit('shutdown');
    }
    const sim = new SimulatedMesh();
    sim.addSwitch(52, { properties: { 0x0b: 14, 0x05: 8, 0x06: 20 } });
    const { lines, platform, api, storage } = homebridge({ mesh: { ...MESH, logSensorLevels: true }, panels }, { sim, devices });
    assert.match(lines.join('\n'), /Panels: keeping motion level reporting on while the level log is on \(Family room\)/);
    const client = platform.panelClients[0];
    client.emit('level', 72);
    client.emit('level', null);
    api.emit('shutdown');
    const file = join(storage, 'brilliant-local', 'sensor-levels.csv');
    const end = Date.now() + 3000;
    while (Date.now() < end && !(existsSync(file) && /stopped/.test(readFileSync(file, 'utf8')))) await new Promise((r) => setTimeout(r, 25));
    const text = readFileSync(file, 'utf8');
    assert.match(text, /,Family room Motion,panel,level,72,,,,pushed\n/);
    assert.match(text, /,Family room Motion,panel,level,,,,,stopped\n/);
  });

  test('platform: a rule for a panel light from the last run starts with it known: no "isn\'t the name of a light" warning, and the sunset line once', () => {
    const devices = [{ address: 52, name: 'Hallway Bedroom', role: 'light', motion: true }] as DiscoveredSwitch[];
    const uuid = hap.uuid.generate('homebridge-brilliant-local:panel-light:Family room:gangbox_peripheral_0');
    const cached = Object.assign(new hap.Accessory('Office Light', uuid), { context: { kind: 'panel-light', panel: 'Family room', load: 'gangbox_peripheral_0', name: 'Office Light' } }) as unknown as PlatformAccessory;
    const { lines, platform, api } = homebridge({
      mesh: MESH,
      panels: { enabled: true, devices: [{ name: 'Family room', host: '127.0.0.1', port: 1, token: 'fe'.repeat(32) }] },
      motionRules: { enabled: true, latitude: 40.7, longitude: -74, rules: [{ light: 'Office Light', profiles: [{ sensors: [52], when: 'sun' }] }, { light: 'Hallway Bedroom', profiles: [{ sensors: [52], when: 'sun' }] }] },
    }, { devices, cached: [cached] });
    const log = lines.join('\n');
    assert.doesNotMatch(log, /isn't the name of a light/);
    assert.match(log, /Motion rules: 2 light\(s\): .*Office Light/);
    assert.equal(lines.filter((l) => /sunset to sunrise follows/.test(l)).length, 1, 'the sunset line once');
    platform.mesh?.stop();
    api.emit('shutdown');
  });

  test('platform: motion rules saved in config.json while the plugin runs are picked up without a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-config-'));
    const configFile = join(dir, 'config.json');
    const block = (motionRules: unknown) => ({ platform: PLATFORM_NAME, mesh: MESH, motionRules });
    const rules = { enabled: true, rules: [{ light: 'Main Hallway', holdMinutes: 5, profiles: [{ sensors: [35], when: 'always' }] }] };
    writeFileSync(configFile, JSON.stringify({ platforms: [block({ enabled: false })] }));
    const sim = new SimulatedMesh();
    sim.addSwitch(31);
    sim.addSwitch(34);
    const devices: DiscoveredSwitch[] = [
      { address: 31, name: 'Main Hallway', role: 'light', motion: true },
      { address: 35, name: 'Stairs Top', role: 'light', motion: true },
    ];
    const { platform, lines, storage } = homebridge({ mesh: MESH, motionRules: { enabled: false } }, { sim, configFile, devices });
    const state = join(storage, 'brilliant-local', 'motion-rules.json');
    const ruleLights = (): number[] => (existsSync(state) ? (JSON.parse(readFileSync(state, 'utf8')) as { rules: { light: number }[] }).rules.map((r) => r.light) : []);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(ruleLights(), [], 'no rule yet');
    writeFileSync(configFile, JSON.stringify({ platforms: [block(rules)] }));
    const end = Date.now() + 8000;
    while (Date.now() < end && !ruleLights().includes(31)) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(ruleLights(), [31], lines.join('\n'));
    assert.match(lines.join('\n'), /the settings changed, applying the rules now/);
    platform.mesh?.stop();
  });

  test('platform: every sensor\'s thresholds are read for the Sensors tab (companions too), and a change asked for by the page reaches the switch', async () => {
    const devices: DiscoveredSwitch[] = [
      { address: 52, name: 'Hallway Bedroom', role: 'light', motion: true },
      { address: 54, name: 'Spare', role: 'light', motion: false },
      { address: 55, name: 'Remote', role: 'companion', motion: true },
    ];
    const sim = new SimulatedMesh();
    const bedroom = sim.addSwitch(52, { properties: { 0x05: 36, 0x06: 76 } });
    const remote = sim.addSwitch(55, { properties: { 0x05: 25, 0x06: 63 } });
    sim.addSwitch(31);
    const { platform, storage } = homebridge({ mesh: { ...MESH } }, { sim, devices });
    const file = join(storage, 'brilliant-local', 'sensor-limits.json');
    const end = Date.now() + 5000;
    while (Date.now() < end && !(existsSync(file) && (JSON.parse(readFileSync(file, 'utf8')) as { sensors: { low: number | null }[] }).sensors.every((e) => e.low !== null))) await new Promise((r) => setTimeout(r, 25));
    const state = JSON.parse(readFileSync(file, 'utf8')) as { sensors: { address: number; low: number; high: number; companion: boolean }[] };
    assert.deepEqual(state.sensors.map((e) => [e.address, e.low, e.high, e.companion]), [[52, 36, 76, false], [55, 25, 63, true]], 'not the switch without motion');
    writeFileSync(join(storage, 'brilliant-local', 'limits-request.json'), JSON.stringify({ id: 'abc', at: Date.now(), action: 'set', address: 55, low: 30, high: 70 }));
    const end2 = Date.now() + 5000;
    while (Date.now() < end2 && remote.properties![0x05] !== 30) await new Promise((r) => setTimeout(r, 25));
    platform.mesh?.stop();
    assert.deepEqual([remote.properties![0x05], remote.properties![0x06], bedroom.properties![0x05]], [30, 70, 36]);
    assert.equal(remote.received.filter((a) => a[0] === 0xc1 && a[3] === 0x12).every((a) => a[4] === 0x05 || a[4] === 0x06), true);
  });

  test('platform: the Tuning tab\'s request reaches the switch through the real wiring (read, then set), and the Details file is written', async () => {
    const devices: DiscoveredSwitch[] = [
      { address: 52, name: 'Hallway Bedroom', role: 'light', motion: true },
      { address: 55, name: 'Remote', role: 'companion', motion: true },
    ];
    const sim = new SimulatedMesh();
    sim.addSwitch(52, { properties: { 0x05: 36, 0x06: 76, 0x07: 500, 0x20: 50, 0x50: 1 } });
    const remote = sim.addSwitch(55, { properties: { 0x05: 25, 0x06: 63, 0x07: 500, 0x20: 50, 0x50: 1 } });
    const { platform, storage } = homebridge({ mesh: { ...MESH } }, { sim, devices });
    const dir = join(storage, 'brilliant-local');
    const answered = async (id: string) => {
      const end = Date.now() + 8000;
      const file = join(dir, 'device-tuning.json');
      while (Date.now() < end) {
        try {
          const st = JSON.parse(readFileSync(file, 'utf8')) as { result?: { id: string; ok: boolean; message: string } };
          if (st.result?.id === id) return st.result;
        } catch {
          // not there yet
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.fail('no answer from the Tuning side');
    };
    writeFileSync(join(dir, 'tuning-request.json'), JSON.stringify({ id: 'r1', at: Date.now(), action: 'read' }));
    const read = await answered('r1');
    assert.equal(read.ok, true, read.message);
    writeFileSync(join(dir, 'tuning-request.json'), JSON.stringify({ id: 'r2', at: Date.now(), action: 'set', address: 55, key: 'led', value: 300 }));
    const set = await answered('r2');
    assert.equal(set.ok, true, set.message);
    platform.mesh?.stop();
    assert.equal(remote.properties![0x07], 300);
  });

  test('platform: telling the panels about a light Home changed: one message after a pause, to the panels that are up, a failure logged once', async () => {
    const { platform, lines } = homebridge({});
    const sent: Array<[string, string, unknown]> = [];
    let fail = false;
    const fake = (name: string, up: boolean) => ({ isUp: up, close: () => undefined, meshSet: (light: string, change: unknown) => { sent.push([name, light, change]); return fail ? Promise.reject(new Error('no settable on')) : Promise.resolve(); } });
    const p = platform as unknown as { panelClients: unknown[]; panelNames: string[]; tellPanels: (n: string, s: { on: boolean; level?: number }) => void };
    p.panelClients.push(fake('Hall', true), fake('Away', false));
    p.panelNames.push('Hall', 'Away');
    // A slider sends many values: only the last goes out, once.
    p.tellPanels('Hallway Living', { on: true, level: 100 });
    p.tellPanels('Hallway Living', { on: true, level: 300 });
    p.tellPanels('Hallway Living', { on: true, level: 700 });
    await new Promise((r) => setTimeout(r, 700));
    assert.deepEqual(sent, [['Hall', 'Hallway Living', { on: true, level: 700 }]], 'one message, the last value, only to the panel that is up');
    assert.equal(lines.filter((l) => /accepted the new state of "Hallway Living"/.test(l)).length, 1);
    p.tellPanels('Hallway Living', { on: false });
    await new Promise((r) => setTimeout(r, 700));
    assert.deepEqual(sent[1], ['Hall', 'Hallway Living', { on: false }], 'an off carries no level');
    assert.equal(lines.filter((l) => /accepted the new state/.test(l)).length, 1, 'said once');
    fail = true;
    for (let i = 0; i < 3; i++) {
      p.tellPanels('Hallway Living', { on: true });
      await new Promise((r) => setTimeout(r, 600));
    }
    assert.equal(lines.filter((l) => /Couldn't tell the panel about "Hallway Living": no settable on/.test(l)).length, 1, 'the same problem is logged once');
  });

  test('platform: two switch lights with the same name are both told to the panels (kept apart by address)', async () => {
    const { platform } = homebridge({});
    const sent: Array<[string, unknown, string | undefined]> = [];
    const client = { isUp: true, close: () => undefined, meshSet: async (light: string, change: unknown, switchName?: string) => { sent.push([light, change, switchName]); } };
    const p = platform as unknown as { panelClients: unknown[]; panelNames: string[]; mesh: unknown; tellPanels: (n: string, s: { on: boolean; level?: number }, a?: number) => void };
    p.panelClients.push(client);
    p.panelNames.push('Hall');
    p.mesh = { brilliantNames: new Map([[36, 'Stairs Light Downstairs'], [37, 'Stairs Light Upstairs']]), stop: () => undefined };
    p.tellPanels('Stairs Light', { on: true }, 36);
    p.tellPanels('Stairs Light', { on: false }, 37);
    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual(sent.map((x) => x[2]).sort(), ['Stairs Light Downstairs', 'Stairs Light Upstairs'], 'neither replaced the other');
  });

  test('platform: a switch light is found on the panel by its Brilliant name, or by the light name when there is no address', async () => {
    const { platform } = homebridge({});
    const sent: Array<[string, unknown, string | undefined]> = [];
    const client = { isUp: true, close: () => undefined, meshSet: async (light: string, change: unknown, switchName?: string) => { sent.push([light, change, switchName]); } };
    const p = platform as unknown as { panelClients: unknown[]; panelNames: string[]; mesh: unknown; tellPanels: (n: string, s: { on: boolean; level?: number }, a?: number) => void };
    p.panelClients.push(client);
    p.panelNames.push('Hall');
    p.mesh = { brilliantNames: new Map([[36, 'Stairs Light Downstairs']]), stop: () => undefined };
    p.tellPanels('Stairs Light Downstairs Test', { on: true, level: 700 }, 36);
    await new Promise((r) => setTimeout(r, 700));
    assert.deepEqual(sent, [['Stairs Light Downstairs Test', { on: true, level: 700 }, 'Stairs Light Downstairs']]);
    p.tellPanels('Other Light', { on: true });
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(sent[1], ['Other Light', { on: true }, undefined], 'no address: found by the light name only');
  });

  test('platform: panel updates go one at a time per panel, and a panel that keeps failing is paused', async () => {
    const { platform } = homebridge({});
    let running = 0;
    let overlap = 0;
    let fail = false;
    const order: string[] = [];
    const client = {
      isUp: true,
      close: () => undefined,
      meshSet: async (light: string) => {
        running++;
        overlap = Math.max(overlap, running);
        order.push(light);
        await new Promise((r) => setTimeout(r, 30));
        running--;
        if (fail) throw new Error('did not answer');
      },
    };
    const p = platform as unknown as { panelClients: unknown[]; panelNames: string[]; tellPanels: (n: string, s: { on: boolean; level?: number }) => void };
    p.panelClients.push(client);
    p.panelNames.push('Hall');
    for (const n of ['A', 'B', 'C']) p.tellPanels(n, { on: true, level: 50 });
    await new Promise((r) => setTimeout(r, 700));
    assert.deepEqual(order, ['A', 'B', 'C']);
    assert.equal(overlap, 1, 'never two updates in flight for one panel');
    fail = true;
    order.length = 0;
    for (const n of ['A', 'B', 'C']) p.tellPanels(n, { on: true });
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(order.length, 3, 'three failures');
    p.tellPanels('D', { on: true });
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(order.length, 3, 'the panel is paused: nothing more is sent');
  });

  test('platform: a missing keys file is an error in the log, and the mesh stays off', () => {
    const { lines, calls, platform } = homebridge({ mesh: MESH }, { real: true });
    assert.match(lines.join('\n'), /^error: Mesh: the keys file \/not\/used\/in\/tests\.json doesn't exist\. The switches show as not responding/m);
    assert.equal(calls.registered.length, 0);
    assert.equal(platform.mesh, null);
  });

  test('platform: a made-up name ("Brilliant switch N") never replaces the name a cached accessory already has', () => {
    const uuid = hap.uuid.generate(`${PLUGIN_NAME}:mesh-light:31`);
    const cached = Object.assign(new hap.Accessory('Main Hallway', uuid), { context: { kind: 'light', address: 31, name: 'Main Hallway', givenName: 'Main Hallway' } }) as unknown as PlatformAccessory;
    const { platform } = homebridge({});
    platform.configureAccessory(cached);
    (platform as unknown as { mesh: unknown }).mesh = { brilliantNames: new Map() };
    const steady = (platform as unknown as { steadyName: (k: string, a: number, n: string) => string }).steadyName.bind(platform);
    assert.equal(steady('light', 31, 'Brilliant switch 31'), 'Main Hallway', 'the keys file gave no name this time');
    assert.equal(steady('light', 31, 'Hallway'), 'Hallway', 'a real name is used');
    assert.equal(steady('light', 32, 'Brilliant switch 32'), 'Brilliant switch 32', 'nothing cached: the made-up name stands');
    assert.equal(steady('motion', 31, 'Brilliant switch 31 Motion'), 'Brilliant switch 31 Motion', 'another kind of accessory is not touched');
    (platform as unknown as { mesh: unknown }).mesh = { brilliantNames: new Map([[40, 'Den']]) };
    assert.equal(steady('light', 31, 'Brilliant switch 31'), 'Brilliant switch 31', 'the keys file lists names: a made-up one is real (a name cleared in the settings)');
  });

  test('platform: when the mesh can\'t start, cached switch accessories stay (No Response) instead of being removed', async () => {
    const uuid = hap.uuid.generate(`${PLUGIN_NAME}:mesh-light:31`);
    const cached = Object.assign(new hap.Accessory('Main Hallway', uuid), { context: { kind: 'light', address: 31, name: 'Main Hallway' } }) as unknown as PlatformAccessory;
    (cached as unknown as HapAccessory).addService(hap.Service.Lightbulb, 'Main Hallway');
    const { calls } = homebridge({ mesh: MESH }, { real: true, cached: [cached] });
    assert.deepEqual(calls.unregistered, [], 'kept');
    const on = (cached as unknown as HapAccessory).getService(hap.Service.Lightbulb)!.getCharacteristic(hap.Characteristic.On);
    await assert.rejects(on.handleGetRequest(), noResponse);
  });

  test('platform: with the keys file emptied in the settings, cached switches stay (No Response) instead of being removed', async () => {
    const uuid = hap.uuid.generate(`${PLUGIN_NAME}:mesh-light:31`);
    const cached = Object.assign(new hap.Accessory('Main Hallway', uuid), { context: { kind: 'light', address: 31, name: 'Main Hallway' } }) as unknown as PlatformAccessory;
    (cached as unknown as HapAccessory).addService(hap.Service.Lightbulb, 'Main Hallway');
    const { calls, lines } = homebridge({ mesh: { enabled: true, keysFile: '' } }, { real: true, cached: [cached] });
    assert.deepEqual(calls.unregistered, []);
    assert.match(lines.join('\n'), /Mesh: no keys file is set: set up a panel on the settings page/);
    const on = (cached as unknown as HapAccessory).getService(hap.Service.Lightbulb)!.getCharacteristic(hap.Characteristic.On);
    await assert.rejects(on.handleGetRequest(), noResponse);
  });

  test('platform: a cached motion sensor reports "not active" while the switches can\'t start', () => {
    const uuid = hap.uuid.generate(`${PLUGIN_NAME}:mesh-motion:35`);
    const cached = Object.assign(new hap.Accessory('Motion', uuid), { context: { kind: 'motion', address: 35, name: 'Motion' } }) as unknown as PlatformAccessory;
    const sensor = (cached as unknown as HapAccessory).addService(hap.Service.MotionSensor, 'Motion');
    sensor.updateCharacteristic(hap.Characteristic.StatusActive, true);
    homebridge({ mesh: MESH }, { real: true, cached: [cached] });
    assert.equal(sensor.getCharacteristic(hap.Characteristic.StatusActive).value, false);
  });

  test('platform: lights and motion sensors are registered with their services and names', () => {
    const { calls, accessory, api } = homebridge({ mesh: MESH });
    assert.deepEqual(calls.registered.map((a) => a.displayName).sort(), ['Main Hallway', 'Main Hallway Motion', 'Stairs Top Motion', 'Stairway Pendant']);
    const hall = accessory('Main Hallway');
    assert.ok(light(hall).testCharacteristic(hap.Characteristic.Brightness));
    assert.equal(hall.getService(hap.Service.AccessoryInformation)?.getCharacteristic(hap.Characteristic.Manufacturer).value, 'Brilliant');
    assert.equal(hall.getService(hap.Service.AccessoryInformation)?.getCharacteristic(hap.Characteristic.SerialNumber).value, 'mesh-31');
    assert.ok(accessory('Stairs Top Motion').getService(hap.Service.MotionSensor));
    api.emit('shutdown');
  });

  const FOUND: DiscoveredSwitch[] = [
    { address: 31, name: 'Main Hallway Front', role: 'light' },
    { address: 34, name: 'Stairs Pendant Downstairs', role: 'light' },
    { address: 35, name: 'Stairs Pendant Upstairs', role: 'companion' },
    { address: 50, name: null, role: 'light' },
  ];

  test('platform: the switches listed in the keys file are added, with the settings\' names, hidden ones and companions applied', async () => {
    const sim = new SimulatedMesh();
    const sw = Object.fromEntries([31, 34, 35, 50].map((a) => [a, sim.addSwitch(a, { on: false, level: 1000 })]));
    const { calls, lines, accessory } = homebridge(
      { mesh: { enabled: true, keysFile: '/k', lights: [{ address: 34, name: 'Ceiling Light' }], hide: [31], motionAll: true } },
      { sim, devices: FOUND },
    );
    assert.deepEqual(calls.registered.map((a) => a.displayName).sort(), [
      'Brilliant switch 50',
      'Brilliant switch 50 Motion',
      'Ceiling Light',
      'Ceiling Light Motion',
      'Stairs Pendant Upstairs Motion',
    ]);
    const log = lines.join('\n');
    assert.match(log, /the keys file lists 4 switch\(es\): 3 with a light, 1 companion/);
    assert.match(log, /hidden in the settings: 31/);
    assert.match(log, /Mesh: 2 light\(s\) and 3 motion sensor\(s\)/);
    // Wait for the first reads (slow CI machines need longer than a fixed pause), then check. Lights
    // are read one at a time in address order, so a wrongly-read 31 or 35 would come before 50.
    for (let i = 0; i < 100 && !(sw[34].received.length > 0 && sw[50].received.length > 0); i++) await sleep(20);
    assert.ok(sw[35].received.every((a) => a[0] === 0xc1 && a[3] === 0x11), 'the companion is never sent a command: at most property reads (its thresholds, for the Sensors tab)');
    assert.equal(sw[31].received.length, 0, 'a hidden switch is never read');
    assert.ok(sw[34].received.length > 0 && sw[50].received.length > 0, 'the lights are read');
    assert.ok(accessory('Ceiling Light'));
  });

  test('platform: a light from the settings that the keys file calls a companion is left out', () => {
    const { calls, lines } = homebridge({ mesh: { enabled: true, keysFile: '/k', lights: [{ address: 35, name: 'Upstairs' }], discover: true } }, { devices: FOUND });
    assert.ok(!calls.registered.some((a) => a.displayName === 'Upstairs'));
    assert.match(lines.join('\n'), /Upstairs \(35\) is a companion according to the keys file/);
  });

  test('platform: with discover off, only the switches in the settings are added', () => {
    const { calls } = homebridge({ mesh: { ...MESH, discover: false } }, { devices: FOUND });
    assert.deepEqual(calls.registered.map((a) => a.displayName).sort(), ['Main Hallway', 'Main Hallway Motion', 'Stairs Top Motion', 'Stairway Pendant']);
  });

  test('platform: the first poll reads every light\'s state from the switches', async () => {
    const sim = new SimulatedMesh();
    sim.addSwitch(31, { on: true, level: 780 });
    sim.addSwitch(34, { on: false, level: 1000 });
    const { accessory, api } = homebridge({ mesh: MESH }, { sim });
    await sleep(200);
    assert.equal(char(accessory('Main Hallway'), hap.Service.Lightbulb, hap.Characteristic.On).value, true);
    assert.equal(char(accessory('Main Hallway'), hap.Service.Lightbulb, hap.Characteristic.Brightness).value, 78);
    assert.equal(char(accessory('Stairway Pendant'), hap.Service.Lightbulb, hap.Characteristic.On).value, false);
    api.emit('shutdown');
  });

  test('platform: turning a light on and off in Home switches the real switch', async () => {
    const sim = new SimulatedMesh();
    const sw = sim.addSwitch(31);
    sim.addSwitch(34);
    const { accessory, api } = homebridge({ mesh: MESH }, { sim });
    const on = char(accessory('Main Hallway'), hap.Service.Lightbulb, hap.Characteristic.On);
    await on.handleSetRequest(true);
    assert.equal(sw.on, true);
    assert.equal(await on.handleGetRequest(), true);
    await on.handleSetRequest(false);
    assert.equal(sw.on, false);
    api.emit('shutdown');
  });

  test('platform: a moving brightness slider sends only the value it rests on; 0 % turns the light off', async () => {
    const sim = new SimulatedMesh();
    const sw = sim.addSwitch(31, { on: true });
    sim.addSwitch(34);
    const { accessory, api } = homebridge({ mesh: MESH }, { sim });
    await sleep(150); // the first poll
    const before = sw.received.length;
    const brightness = char(accessory('Main Hallway'), hap.Service.Lightbulb, hap.Characteristic.Brightness);
    await Promise.all([brightness.handleSetRequest(20), brightness.handleSetRequest(45), brightness.handleSetRequest(63)]);
    const sets = sw.received.slice(before).filter((a) => a[0] === 0x82 && a[1] === 0x06);
    assert.equal(sets.length, 1, 'one Level Set');
    assert.equal(sw.level, 630);
    await brightness.handleSetRequest(0);
    assert.equal(sw.on, false);
    api.emit('shutdown');
  });

  test('platform: a slow drag (values seconds apart, replies lost) ends on the last value, with no failures or stale retries', async () => {
    const sim = new SimulatedMesh();
    const sw = sim.addSwitch(31, { on: true, announceOnly: true });
    sim.addSwitch(34);
    const { accessory, api, lines } = homebridge({ mesh: MESH }, { sim });
    await sleep(150);
    const brightness = char(accessory('Main Hallway'), hap.Service.Lightbulb, hap.Characteristic.Brightness);
    const before = sw.received.length;
    // Each value goes out before the previous one is confirmed by a direct reply (there is none).
    const sets = [30, 55, 80].map(async (v, i) => {
      await sleep(i * 300);
      await brightness.handleSetRequest(v);
    });
    await Promise.all(sets);
    await sleep(200);
    assert.equal(sw.level, 800, 'the light ends where the slider stopped');
    const levels = sw.received.slice(before).filter((a) => a[0] === 0x82 && a[1] === 0x06).map((a) => a.readUInt16LE(2));
    assert.deepEqual(levels, [300, 550, 800], 'each value sent once, confirmed by the announcement; nothing re-sent');
    assert.doesNotMatch(lines.join('\n'), /Couldn't/);
    api.emit('shutdown');
  });

  test('platform: a change at the wall or on a panel shows in Home at once', async () => {
    const sim = new SimulatedMesh();
    sim.addSwitch(31);
    sim.addSwitch(34);
    const { accessory, api } = homebridge({ mesh: MESH }, { sim });
    await sleep(150);
    sim.from(34, 41, Buffer.from('8204016b0207', 'hex')); // the switch tells panel 1 it's on
    sim.from(34, 41, Buffer.from('8208f401040029', 'hex')); // at 50 %
    const chandelier = accessory('Stairway Pendant');
    assert.equal(char(chandelier, hap.Service.Lightbulb, hap.Characteristic.On).value, true);
    assert.equal(char(chandelier, hap.Service.Lightbulb, hap.Characteristic.Brightness).value, 50);
    api.emit('shutdown');
  });

  test('platform: motion from a switch\'s broadcast, and its end', () => {
    const { sim, accessory, api } = homebridge({ mesh: MESH });
    const motion = char(accessory('Stairs Top Motion'), hap.Service.MotionSensor, hap.Characteristic.MotionDetected);
    sim.from(35, 0xffff, Buffer.from('c12008130c0100', 'hex'));
    assert.equal(motion.value, true);
    sim.from(35, 0xffff, Buffer.from('c12008130c0000', 'hex'));
    assert.equal(motion.value, false);
    api.emit('shutdown');
  });

  test('platform: with the radio helper down, Home shows "No Response" and commands fail', async () => {
    const sim = new SimulatedMesh();
    sim.addSwitch(31);
    sim.addSwitch(34);
    const { accessory, api } = homebridge({ mesh: MESH }, { sim });
    await sleep(150);
    sim.isUp = false;
    sim.emit('down', 'test');
    const on = char(accessory('Main Hallway'), hap.Service.Lightbulb, hap.Characteristic.On);
    await assert.rejects(on.handleGetRequest(), noResponse);
    await assert.rejects(on.handleSetRequest(true), noResponse);
    assert.equal(char(accessory('Stairs Top Motion'), hap.Service.MotionSensor, hap.Characteristic.StatusActive).value, false);
    api.emit('shutdown');
  });

  test('platform: a switch that doesn\'t answer makes that command fail, not the plugin', async () => {
    const sim = new SimulatedMesh();
    sim.addSwitch(31, { silent: true });
    sim.addSwitch(34);
    const { accessory, api, lines } = homebridge({ mesh: MESH }, { sim });
    const on = char(accessory('Main Hallway'), hap.Service.Lightbulb, hap.Characteristic.On);
    await assert.rejects(on.handleSetRequest(true), noResponse);
    assert.match(lines.join('\n'), /\[Main Hallway\] Couldn't turn on \(after \d+ ms\): switch 31 didn't answer/);
    await char(accessory('Stairway Pendant'), hap.Service.Lightbulb, hap.Characteristic.On).handleSetRequest(true);
    // The debug log's timing lines: Home's request, each try, and the result.
    const log = lines.join('\n');
    assert.match(log, /debug: \[Main Hallway\] Home asked: on\./);
    assert.match(log, /debug: Mesh timing: "Main Hallway" \(31\) on: try 1 of \d, waited \d+ ms, on air \d+ ms, no reply within \d+ ms\./);
    for (let i = 0; i < 100 && !/\[Stairway Pendant\] On, /.test(lines.join('\n')); i++) await new Promise((r) => setTimeout(r, 20));
    assert.match(lines.join('\n'), /debug: \[Stairway Pendant\] On, \d+ ms after Home asked\./);
    assert.match(lines.join('\n'), /debug: Mesh heard: "Stairway Pendant" \(34\) → Homebridge: on, signal -?\d+ dBm\./);
    api.emit('shutdown');
  });

  test('platform: cached accessories are reused; ones no longer configured are removed', () => {
    const uuid = (kind: string, address: number) => hap.uuid.generate(`${PLUGIN_NAME}:mesh-${kind}:${address}`);
    const cachedLight = Object.assign(new hap.Accessory('Old name', uuid('light', 31)), { context: {}, updateDisplayName() {} }) as unknown as PlatformAccessory;
    const gone = Object.assign(new hap.Accessory('Removed', uuid('light', 99)), { context: {} }) as unknown as PlatformAccessory;
    const { calls, api } = homebridge({ mesh: MESH }, { cached: [cachedLight, gone] });
    assert.ok(calls.updated.includes(cachedLight));
    assert.ok(!calls.registered.includes(cachedLight), 'not registered twice');
    assert.deepEqual(cachedLight.context, { kind: 'light', address: 31, name: 'Main Hallway', givenName: 'Main Hallway', givenNames: ['Main Hallway'] });
    assert.deepEqual(calls.unregistered, [gone]);
    api.emit('shutdown');
  });

  test('platform: shutdown closes the radio connection', () => {
    const { sim, api } = homebridge({ mesh: MESH });
    api.emit('shutdown');
    assert.equal(sim.isUp, false);
  });

  test('motion sensor: cleared after a while if the switch\'s "motion ended" is never heard', async () => {
    const sim = new SimulatedMesh();
    const fakeLink = { isUp: true, radio: sim, client: new EventEmitter() } as unknown as ConstructorParameters<typeof MeshMotionSensor>[1];
    const accessory = new hap.Accessory('Motion', hap.uuid.generate('m')) as unknown as PlatformAccessory;
    const sensor = new MeshMotionSensor({ hap } as unknown as API, fakeLink, accessory, { address: 35, name: 'Motion' }, 30);
    const detected = (accessory as unknown as HapAccessory).getService(hap.Service.MotionSensor)!.getCharacteristic(hap.Characteristic.MotionDetected);
    (fakeLink.client as unknown as EventEmitter).emit('motion', 35, true);
    assert.equal(detected.value, true);
    await sleep(60);
    assert.equal(detected.value, false);
    sensor.stop();
  });

  test('platform: the radio coming up triggers a read of every light', async () => {
    const sim = new SimulatedMesh();
    const sw = sim.addSwitch(31);
    sim.addSwitch(34);
    sim.isUp = false;
    const { api } = homebridge({ mesh: MESH }, { sim });
    await sleep(50);
    assert.equal(sw.received.length, 0, 'nothing sent while down');
    sim.isUp = true;
    sim.emit('up');
    await once(sim, 'pdu');
    await sleep(100);
    assert.ok(sw.received.length >= 2, 'on/off and level read');
    api.emit('shutdown');
  });
}
