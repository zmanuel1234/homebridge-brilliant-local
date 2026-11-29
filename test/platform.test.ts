// The settings checks and the platform's start-up, on Homebridge's own HAP library.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import type { API, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';
import type * as HapNodejs from '@homebridge/hap-nodejs';
import { DEFAULT_NAME, DEFAULT_PANEL_PORT, isMeshAddress, parseSettings } from '../src/config.js';
import { BrilliantLocalPlatform } from '../src/platform.js';
import { PLATFORM_NAME, PLUGIN_NAME } from '../src/settings.js';

test('settings: nothing configured means both parts off, with no errors', () => {
  const { settings, errors } = parseSettings({ platform: PLATFORM_NAME });
  assert.deepEqual(errors, []);
  assert.equal(settings.name, DEFAULT_NAME);
  assert.equal(settings.mesh.enabled, false);
  assert.equal(settings.panels.enabled, false);
});

test('settings: a full mesh section is read as given', () => {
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
  });
});

test('settings: the mesh stays off without a keys file', () => {
  const { settings, errors } = parseSettings({ mesh: { enabled: true } });
  assert.equal(settings.mesh.enabled, false);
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
        { name: 'Living room', host: '192.0.2.10', token: 'secret' },
        { name: 'No token', host: '192.0.2.11' },
        { name: 'Bad port', host: '192.0.2.12', token: 'x', port: 70000 },
      ],
    },
  });
  assert.equal(settings.panels.enabled, true);
  assert.deepEqual(settings.panels.devices, [{ name: 'Living room', host: '192.0.2.10', port: DEFAULT_PANEL_PORT, token: 'secret' }]);
  assert.equal(errors.length, 2);
});

type Hap = typeof HapNodejs;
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

function definePlatformTests(hap: Hap): void {
  function homebridge(config: Record<string, unknown>) {
    const api = new EventEmitter() as EventEmitter & Record<string, unknown>;
    const unregistered: PlatformAccessory[] = [];
    const lines: string[] = [];
    api.hap = hap;
    api.unregisterPlatformAccessories = (plugin: string, platform: string, list: PlatformAccessory[]) => {
      assert.equal(plugin, PLUGIN_NAME);
      assert.equal(platform, PLATFORM_NAME);
      unregistered.push(...list);
    };
    const log = Object.fromEntries(
      ['info', 'warn', 'error', 'debug'].map((level) => [level, (...args: unknown[]) => lines.push(`${level}: ${args.join(' ')}`)]),
    ) as unknown as Logging;
    const platform = new BrilliantLocalPlatform(log, { platform: PLATFORM_NAME, ...config } as PlatformConfig, api as unknown as API);
    return { api, platform, unregistered, lines };
  }

  test('platform: reports what is configured, and never logs a panel token', () => {
    const { api, lines } = homebridge({
      mesh: { enabled: true, keysFile: '/k.json', lights: [{ address: 12, name: 'Hallway' }] },
      panels: { enabled: true, devices: [{ name: 'Living room', host: '192.0.2.10', token: 'very-secret-token' }] },
    });
    api.emit('didFinishLaunching');
    const log = lines.join('\n');
    assert.match(log, /Mesh: 1 light\(s\) and 0 motion sensor\(s\)/);
    assert.match(log, /Panels \(experimental\): 1 configured \(Living room\)/);
    assert.doesNotMatch(log, /very-secret-token/);
  });

  test('platform: settings problems are logged as errors', () => {
    const { lines } = homebridge({ mesh: { enabled: true } });
    assert.match(lines.join('\n'), /^error: Settings: mesh\.keysFile is required/m);
  });

  test('platform: accessories left in the cache are removed', () => {
    const { api, platform, unregistered } = homebridge({});
    const old = Object.assign(new hap.Accessory('Old', hap.uuid.generate('old')), { context: {} }) as unknown as PlatformAccessory;
    platform.configureAccessory(old);
    api.emit('didFinishLaunching');
    assert.deepEqual(unregistered, [old]);
    assert.equal(platform.accessories.size, 0);
  });
}
