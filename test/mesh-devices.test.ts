// The keys file's list of switches, and how the settings rename, hide and add to it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSettings } from '../src/config.js';
import { appName, companionGroups, parseDevices, resolveMesh, type DiscoveredSwitch } from '../src/mesh/devices.js';
import { loadKeysFile } from '../src/mesh/keys.js';

const KEYS = { net_key: '11'.repeat(16), app_key: '22'.repeat(16), iv_index: 0 };
const mesh = (m: Record<string, unknown>) => {
  const { nameSuffix, ...rest } = m;
  return parseSettings({ nameSuffix, mesh: { keysFile: '/k', ...rest } }).settings.mesh;
};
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

test('resolve: a motion sensor without a name is named after its light (or the companion\'s Brilliant name) and follows a rename', () => {
  const r = resolveMesh(mesh({ lights: [{ address: 31, name: 'Hallway' }], motionSensors: [{ address: 31 }, { address: 35 }, { address: 50 }, { address: 77 }] }), FOUND);
  assert.deepEqual(r.motionSensors, [
    { address: 31, name: 'Hallway Motion' },
    { address: 35, name: 'Upstairs Motion' },
    { address: 50, name: 'Brilliant switch 50 Motion' },
    { address: 77, name: 'Brilliant switch 77 Motion' },
  ]);
  // The switches aren't added (discover off): the keys file's names still name the sensors, as the Setup tab shows
  const off = resolveMesh(mesh({ discover: false, motionSensors: [{ address: 35 }, { address: 31 }] }), FOUND);
  assert.deepEqual(off.motionSensors, [{ address: 31, name: 'Hall Motion' }, { address: 35, name: 'Upstairs Motion' }]);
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

test('devices: "motion" from the keys file is kept when it\'s true or false, left out otherwise', () => {
  const { devices } = parseDevices({
    devices: [
      { address: 31, name: 'Hall', role: 'light', motion: true },
      { address: 35, name: 'Up', role: 'companion', motion: false },
      { address: 50, role: 'light', motion: 'yes' },
    ],
  });
  assert.deepEqual(devices, [
    { address: 31, name: 'Hall', role: 'light', motion: true },
    { address: 35, name: 'Up', role: 'companion', motion: false },
    { address: 50, name: null, role: 'light' },
  ]);
});

test('resolve: "a motion sensor for every switch" leaves out switches whose motion isn\'t set up in Brilliant; one added by hand stays, with a note', () => {
  const found: DiscoveredSwitch[] = [
    { address: 31, name: 'Hall', role: 'light', motion: true },
    { address: 35, name: 'Upstairs', role: 'companion', motion: false },
    { address: 50, name: 'Den', role: 'light' },
  ];
  const all = resolveMesh(mesh({ motionAll: true }), found);
  assert.deepEqual(all.motionSensors.map((m) => m.address), [31, 50], 'unknown (older keys file) still gets one');
  assert.equal(all.notes.some((n) => /motion isn't set up/.test(n)), false);
  const byHand = resolveMesh(mesh({ motionSensors: [{ address: 35, name: 'Stairs Motion' }] }), found);
  assert.deepEqual(byHand.motionSensors, [{ address: 35, name: 'Stairs Motion' }]);
  assert.ok(byHand.notes.some((n) => /^Stairs Motion: motion isn't set up for this switch in Brilliant, so it stays clear until its motion controls a light there$/.test(n)), byHand.notes.join(' | '));
});


test('resolve: a name suffix goes on the names from the keys file, not on names typed in the settings', () => {
  const r = resolveMesh(mesh({ nameSuffix: 'Test', lights: [{ address: 50, name: 'Family' }], motionAll: true }), FOUND);
  assert.deepEqual(r.lights, [{ address: 31, name: 'Hall Test' }, { address: 50, name: 'Family' }]);
  assert.deepEqual(r.motionSensors.map((m) => m.name), ['Hall Motion Test', 'Upstairs Motion Test', 'Family Motion Test']);
  const own = resolveMesh(mesh({ nameSuffix: 'Test', motionSensors: [{ address: 31 }, { address: 35, name: 'Typed' }] }), FOUND);
  assert.deepEqual(own.motionSensors, [{ address: 31, name: 'Hall Motion Test' }, { address: 35, name: 'Typed' }]);
  // No suffix: nothing changes.
  assert.deepEqual(resolveMesh(mesh({}), FOUND).lights, [{ address: 31, name: 'Hall' }, { address: 50, name: 'Brilliant switch 50' }]);
});

test('resolve: a motion sensor is named after its switch, a light after its light', () => {
  const found: DiscoveredSwitch[] = [
    { address: 50, name: 'Hallway Ceiling Lights', switchName: 'Hallway Living Switch', role: 'light' },
    { address: 52, name: 'Hallway Ceiling Lights', switchName: 'Hallway Bedroom Switch', role: 'companion' },
    { address: 53, name: 'Hallway Ceiling Lights - (Line)', switchName: 'Hallway Entrance Switch', role: 'companion' },
  ];
  const r = resolveMesh(mesh({ motionAll: true, nameSuffix: 'Test' }), found);
  assert.deepEqual(r.lights, [{ address: 50, name: 'Hallway Ceiling Lights Test' }]);
  assert.deepEqual(r.motionSensors.map((m) => m.name), ['Hallway Living Motion Test', 'Hallway Bedroom Motion Test', 'Hallway Entrance Motion Test']);
  assert.equal(appName(found[0]), 'Hallway Living Switch');
  assert.equal(appName({ address: 1, name: 'Hall', role: 'light' }), 'Hall');
});

test('companions: each one belongs to the one switch with a light of its name, with or without " - (Line)"', () => {
  const found: DiscoveredSwitch[] = [
    { address: 34, name: 'Stairway Chandelier Light', role: 'light' },
    { address: 35, name: 'Stairway Chandelier Light - (Line)', role: 'companion' },
    { address: 50, name: 'Hallway Ceiling Lights', role: 'light' },
    { address: 53, name: 'Hallway Ceiling Lights - (Line)', role: 'companion' },
    { address: 52, name: 'Hallway Ceiling Lights', role: 'companion' },
    { address: 60, name: 'Nobody Light - (Line)', role: 'companion' },
    { address: 61, name: 'Twin Light', role: 'light' },
    { address: 62, name: 'Twin Light', role: 'light' },
    { address: 63, name: 'Twin Light - (Line)', role: 'companion' },
    { address: 70, name: 'Quiet Light', role: 'light', motion: false },
    { address: 71, name: 'Quiet Light - (Line)', role: 'companion' },
  ];
  assert.deepEqual(companionGroups(found), [{ source: 34, followers: [35] }, { source: 50, followers: [52, 53] }]);
});
