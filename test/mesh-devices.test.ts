// The keys file's list of switches, and how the settings rename, hide and add to it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSettings } from '../src/config.js';
import { parseDevices, resolveMesh, type DiscoveredSwitch } from '../src/mesh/devices.js';
import { loadKeysFile } from '../src/mesh/keys.js';

const KEYS = { net_key: '11'.repeat(16), app_key: '22'.repeat(16), iv_index: 0 };
const mesh = (m: Record<string, unknown>) => parseSettings({ mesh: { keysFile: '/k', ...m } }).settings.mesh;
const FOUND: DiscoveredSwitch[] = [
  { address: 31, name: 'Hall', role: 'light' },
  { address: 35, name: 'Upstairs', role: 'companion' },
  { address: 50, name: null, role: 'light' },
];

test('devices: a keys file without a list has no switches; bad entries are left out with a reason', () => {
  assert.deepEqual(parseDevices(KEYS), { devices: [], problems: [] });
  assert.match(parseDevices({ devices: 'x' }).problems[0], /not a list/);
  const { devices, problems } = parseDevices({
    devices: [
      { address: 31, name: ' Hall ', role: 'light' },
      { address: 31, name: 'Again', role: 'light' },
      { address: 0, role: 'light' },
      { address: 40, role: 'panel' },
      { address: 41, name: '', role: 'companion' },
      7,
    ],
  });
  assert.deepEqual(devices, [{ address: 31, name: 'Hall', role: 'light' }, { address: 41, name: null, role: 'companion' }]);
  assert.equal(problems.length, 4);
  assert.ok(problems.every((p) => !p.includes('11111111')));
});

test('devices: the keys file\'s list is read with the keys', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'keys-')), 'mesh.json');
  writeFileSync(file, JSON.stringify({ ...KEYS, devices: FOUND }), { mode: 0o600 });
  const loaded = loadKeysFile(file);
  assert.deepEqual(loaded.devices, FOUND);
  assert.deepEqual(loaded.deviceProblems, []);
  assert.equal(loaded.warning, undefined);
});

test('resolve: lights from the keys file, companions never lights, default names for unnamed switches', () => {
  const r = resolveMesh(mesh({}), FOUND);
  assert.deepEqual(r.lights, [{ address: 31, name: 'Hall' }, { address: 50, name: 'Brilliant switch 50' }]);
  assert.deepEqual(r.motionSensors, []);
  assert.deepEqual(r.companions, [35]);
  assert.deepEqual(r.notes, []);
  assert.deepEqual(r.problems, []);
});

test('resolve: the settings rename by address, hide, and add motion sensors', () => {
  const r = resolveMesh(mesh({ lights: [{ address: 50, name: 'Family' }, { address: 60, name: 'By hand' }], motionSensors: [{ address: 35, name: 'Stairs' }], hide: [31], motionAll: true }), FOUND);
  assert.deepEqual(r.lights, [{ address: 50, name: 'Family' }, { address: 60, name: 'By hand' }]);
  assert.deepEqual(r.motionSensors, [{ address: 35, name: 'Stairs' }, { address: 50, name: 'Family Motion' }]);
  assert.deepEqual(r.notes, ['hidden in the settings: 31']);
});

test('resolve: a switch the settings call a companion stays one, even if the keys file says light', () => {
  const r = resolveMesh(mesh({ companions: [50] }), FOUND);
  assert.deepEqual(r.lights, [{ address: 31, name: 'Hall' }]);
  assert.deepEqual(r.companions, [35, 50]);
});

test('resolve: with discover off only the settings\' lights are added, and the keys file\'s companions still can\'t be lights', () => {
  const r = resolveMesh(mesh({ discover: false, lights: [{ address: 35, name: 'Up' }, { address: 60, name: 'By hand' }] }), FOUND);
  assert.deepEqual(r.lights, [{ address: 60, name: 'By hand' }]);
  assert.deepEqual(r.companions, [35]);
  assert.match(r.problems[0], /Up \(35\) is a companion according to the keys file/);
});

test('resolve: a switch at the plugin\'s own address is left out and reported; a companion there stays a companion', () => {
  const r = resolveMesh(mesh({ address: 31 }), FOUND);
  assert.ok(!r.lights.some((l) => l.address === 31));
  assert.match(r.problems[0], /also a switch's address in the keys file/);
  assert.deepEqual(resolveMesh(mesh({ address: 35 }), FOUND).companions, [35]);
});
