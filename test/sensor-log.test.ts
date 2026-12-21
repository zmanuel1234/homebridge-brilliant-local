// The motion sensor level log: what it writes, when it reads, and that it stays out of the way.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Logging } from 'homebridge';
import { MeshClient } from '../src/mesh/client.js';
import { HEADER, SensorLog, stamp, type Sensor, type SensorLogOptions } from '../src/sensorLog.js';
import { SimulatedMesh } from './helpers/simulated-mesh.js';

const PLUGIN = 0x7f01;
const EVERYONE = 0xffff;
const PANEL = 41;
const MOTION = (on: boolean) => Buffer.from([0xc1, 0x20, 0x08, 0x13, 0x0c, on ? 1 : 0, 0x00, 0x00]);
const REPORT = (property: number, value: number) => {
  const b = Buffer.from([0xc1, 0x20, 0x08, 0x13, property, 0, 0, 0x00]);
  b.writeUInt16LE(value, 5);
  return b;
};
const ONOFF = (on: boolean) => Buffer.from([0x82, 0x04, on ? 1 : 0]);

class Counter {
  n = 1;
  take(count = 1): number {
    const first = this.n;
    this.n += count;
    return first;
  }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) assert.fail('timed out waiting');
    await wait(5);
  }
}

function rows(file: string): Record<string, string>[] {
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines[0], HEADER);
  const cols = HEADER.split(',');
  return lines.slice(1).map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i], v])));
}

function setup(extra: Partial<SensorLogOptions> = {}, sensors: Sensor[] = [{ address: 52, name: 'Hallway Bedroom' }]) {
  const mesh = new SimulatedMesh();
  const warnings: string[] = [];
  const debugs: string[] = [];
  const log = { debug: (m: string) => debugs.push(m), warn: (m: string) => warnings.push(m), info: () => undefined, error: () => undefined } as unknown as Logging;
  const file = join(mkdtempSync(join(tmpdir(), 'sensor-log-')), 'brilliant-local', 'sensor-levels.csv');
  const hook: { sl?: SensorLog } = {};
  const client = new MeshClient(mesh.creds, mesh, new Counter(), { address: PLUGIN, replyTimeoutMs: 40, attempts: 4, trace: (e) => hook.sl?.onTrace(e) });
  const sl = new SensorLog({ file, sensors, plugin: PLUGIN, client, isUp: () => mesh.isUp, log, readGapMs: 5, afterClearMs: 40, burstMaxMs: 400, flushMs: 5, firstReadMs: 5, ...extra });
  hook.sl = sl;
  return { mesh, client, sl, file, warnings, debugs };
}

test('sensor log: motion starts readings of the thresholds and then the level, each row carrying the limits; they stop after it clears', async () => {
  const { mesh, sl, file } = setup();
  mesh.addSwitch(52, { properties: { 0x0b: 12, 0x05: 8, 0x06: 20 } });
  // the switch's message, repeated by the relays
  for (let i = 0; i < 3; i++) mesh.from(52, EVERYONE, MOTION(true));
  await until(() => existsSync(file) && rows(file).filter((r) => r.event === 'level').length >= 3);
  mesh.from(52, EVERYONE, MOTION(false));
  mesh.from(52, EVERYONE, MOTION(false));
  await wait(400);
  sl.stop();
  const all = rows(file);
  assert.equal(all.filter((r) => r.event === 'motion').length, 1, 'the repeats are one row');
  assert.equal(all.filter((r) => r.event === 'cleared').length, 1);
  const limits = all.filter((r) => r.event === 'limits');
  assert.equal(limits.length, 1);
  assert.deepEqual([limits[0].low, limits[0].high, limits[0].why], ['8', '20', 'motion']);
  const levels = all.filter((r) => r.event === 'level');
  assert.ok(levels.length >= 3);
  for (const l of levels) assert.deepEqual([l.switch, l.address, l.level, l.low, l.high, l.why], ['Hallway Bedroom', '52', '12', '8', '20', 'motion']);
  // They stopped: no more after it cleared and the wait ran out.
  const count = all.length;
  await wait(250);
  assert.equal(rows(file).length, count);
  // The rows are in time order and the signal of the plugin's own replies is carried.
  assert.equal(levels[0].signal, '-70');
});

test('sensor log: thresholds handed over by the Sensors & tuning reads are not read again; with none handed over it still reads them itself', async () => {
  // Handed over: the thresholds are logged from it, and nothing is asked for them at start-up.
  const asked: number[] = [];
  const client = { pending: 0, getProperty: async (_a: number, p: number) => (asked.push(p), p === 0x05 ? 8 : p === 0x06 ? 20 : 5) } as unknown as MeshClient;
  const file = join(mkdtempSync(join(tmpdir(), 'sensor-log-')), 'x.csv');
  const log = { debug: () => undefined, warn: () => undefined } as unknown as Logging;
  const sl = new SensorLog({ file, sensors: [{ address: 52, name: 'A' }], plugin: PLUGIN, client, isUp: () => true, log, firstReadMs: 5, flushMs: 5, restEveryMs: 50, limitsFromElsewhere: true, limitsFallbackMs: 400 });
  sl.start();
  sl.noteLimits(52, 8, 20);
  sl.noteLimits(52, 8, 20); // the same again (the hourly read) is not news
  await wait(150);
  sl.stop();
  assert.ok(!asked.includes(0x05) && !asked.includes(0x06), `no threshold reads of its own, asked ${asked.join(',')}`);
  const limits = rows(file).filter((r) => r.event === 'limits');
  assert.deepEqual(limits.map((r) => [r.low, r.high, r.why]), [['8', '20', 'start']]);
  // Nothing handed over: after the fallback wait it reads them itself.
  const asked2: number[] = [];
  const client2 = { pending: 0, getProperty: async (_a: number, p: number) => (asked2.push(p), p === 0x05 ? 8 : p === 0x06 ? 20 : 5) } as unknown as MeshClient;
  const file2 = join(mkdtempSync(join(tmpdir(), 'sensor-log-')), 'x.csv');
  const sl2 = new SensorLog({ file: file2, sensors: [{ address: 52, name: 'A' }], plugin: PLUGIN, client: client2, isUp: () => true, log, firstReadMs: 5, flushMs: 5, restEveryMs: 50, limitsFromElsewhere: true, limitsFallbackMs: 100 });
  sl2.start();
  await until(() => asked2.includes(0x06));
  sl2.stop();
  assert.ok(asked2.includes(0x05));
});

test('sensor log: a command waiting for its answer holds the readings back (Home comes first)', async () => {
  const asked: number[] = [];
  const client = { pending: 1, getProperty: async (a: number, p: number) => void asked.push(p) } as unknown as MeshClient;
  const file = join(mkdtempSync(join(tmpdir(), 'sensor-log-')), 'x.csv');
  const log = { debug: () => undefined, warn: () => undefined } as unknown as Logging;
  const sl = new SensorLog({ file, sensors: [{ address: 52, name: 'A' }], plugin: PLUGIN, client, isUp: () => true, log, readGapMs: 5, afterClearMs: 20, burstMaxMs: 60, flushMs: 5 });
  sl.onTrace({ kind: 'heard', src: 52, dst: EVERYONE, rssi: -70, status: { kind: 'property', property: 0x0c, value: 1 }, access: Buffer.alloc(0) });
  await wait(120);
  assert.deepEqual(asked, [], 'nothing was asked while a command was pending');
  sl.stop();
  assert.equal(rows(file).filter((r) => r.event === 'motion').length, 1, 'the motion itself is still logged');
});

test('sensor log: resting readings every so often, thresholds when first read and when they change, not when they stay', async () => {
  const { mesh, sl, file } = setup({ restEveryMs: 40, limitsEveryMs: 40 });
  const sw = mesh.addSwitch(52, { properties: { 0x0b: 3, 0x05: 8, 0x06: 20 } });
  sl.start();
  await until(() => existsSync(file) && rows(file).filter((r) => r.why === 'rest').length >= 2, 12_000);
  sw.properties![0x06] = 25;
  await until(() => existsSync(file) && rows(file).some((r) => r.event === 'limits' && r.why === 'changed'), 12_000);
  sl.stop();
  const all = rows(file);
  const limits = all.filter((r) => r.event === 'limits');
  assert.deepEqual(limits.map((r) => [r.low, r.high, r.why]), [['8', '20', 'start'], ['8', '25', 'changed']]);
  assert.ok(all.filter((r) => r.why === 'rest').every((r) => r.event === 'level' && r.level === '3'));
});

test('sensor log: no resting reading is taken while motion is being read', async () => {
  const { mesh, sl, file } = setup({ restEveryMs: 20, limitsEveryMs: 600_000, readGapMs: 10, afterClearMs: 60, burstMaxMs: 300 });
  mesh.addSwitch(52, { properties: { 0x0b: 3, 0x05: 8, 0x06: 20 } });
  sl.start();
  await until(() => existsSync(file) && rows(file).some((r) => r.why === 'rest'), 5000);
  mesh.from(52, EVERYONE, MOTION(true));
  await until(() => rows(file).some((r) => r.why === 'motion' && r.event === 'level'), 5000);
  const motionAt = Date.now();
  // keep it in motion for a while: the resting readings wait until it's over
  await wait(150);
  const during = rows(file).filter((r) => r.why === 'rest' && Date.parse(r.time) >= motionAt);
  assert.deepEqual(during, [], 'no resting row during the motion burst');
  mesh.from(52, EVERYONE, MOTION(false));
  await wait(250);
  sl.stop();
});

test('sensor log: a repeat of motion after it cleared does not restart the burst; the thresholds are read at a motion only if they are not recent', async () => {
  const { mesh, sl, file } = setup();
  const sw = mesh.addSwitch(52, { properties: { 0x0b: 12, 0x05: 8, 0x06: 20 } });
  mesh.from(52, EVERYONE, MOTION(true));
  await until(() => existsSync(file) && rows(file).filter((r) => r.event === 'level').length >= 2);
  mesh.from(52, EVERYONE, MOTION(false));
  await wait(200);
  const asked = sw.received.length;
  mesh.from(52, EVERYONE, MOTION(true)); // after a while: a new motion, but the limits were read a moment ago
  await until(() => sw.received.length > asked + 1);
  await wait(30);
  sl.stop();
  const all = rows(file);
  assert.equal(all.filter((r) => r.event === 'limits').length, 1, 'read once, not again at the second motion');
  assert.equal(all.filter((r) => r.event === 'motion').length, 2);
});

test('sensor log: nothing is written after stop()', async () => {
  const { mesh, sl, file } = setup();
  mesh.addSwitch(52, { properties: { 0x0b: 12, 0x05: 8, 0x06: 20 } });
  mesh.from(52, EVERYONE, MOTION(true));
  await until(() => existsSync(file) && rows(file).length >= 3);
  sl.stop();
  const count = rows(file).length;
  await wait(200);
  mesh.from(52, EVERYONE, MOTION(false));
  await wait(100);
  assert.equal(rows(file).length, count);
});

test('sensor log: what other nodes say is logged once, replies to the plugin and its own on/off reads are not events', async () => {
  const { mesh, sl, file } = setup();
  mesh.addSwitch(52);
  mesh.from(52, PANEL, REPORT(0x0b, 17));
  mesh.from(52, PANEL, REPORT(0x0b, 17));
  mesh.from(52, PANEL, REPORT(0x0b, 12));
  mesh.from(52, PLUGIN, ONOFF(false)); // the plugin's own poll
  mesh.from(52, EVERYONE, ONOFF(true));
  mesh.from(52, PANEL, REPORT(0x06, 30));
  mesh.from(99, EVERYONE, MOTION(true)); // not a logged sensor
  await wait(30);
  sl.stop();
  const all = rows(file);
  assert.deepEqual(all.map((r) => [r.event, r.level, r.why]), [['level', '17', 'heard'], ['level', '12', 'heard'], ['on', '', ''], ['limits', '', 'heard']]);
  assert.equal(all[3].high, '30', 'the threshold heard is the one in force');
});

test("sensor log: a companion's on/off isn't logged (it isn't the light's); its motion still is", async () => {
  const { mesh, sl, file } = setup({}, [{ address: 52, name: 'Light Switch' }, { address: 53, name: 'Companion', companion: true }]);
  mesh.addSwitch(52);
  mesh.addSwitch(53);
  mesh.from(52, EVERYONE, ONOFF(false));
  mesh.from(53, EVERYONE, ONOFF(true)); // a companion saying "on" while the light is off
  mesh.from(53, EVERYONE, MOTION(true));
  await wait(30);
  sl.stop();
  const all = rows(file).filter((r) => r.event !== 'level' && r.event !== 'limits');
  assert.deepEqual(all.map((r) => [r.switch, r.event]), [['Light Switch', 'off'], ['Companion', 'motion']]);
});

test('sensor log: the file is private and capped: past the limit it becomes the one older copy, with a fresh header', async () => {
  const { mesh, sl, file } = setup({ maxBytes: 600 });
  mesh.addSwitch(52);
  for (let i = 0; i < 12; i++) {
    mesh.from(52, PANEL, REPORT(0x0b, 100 + i));
    sl.flush();
  }
  sl.stop();
  assert.ok(existsSync(`${file}.1`));
  assert.ok(statSync(file).size <= 600 + 200);
  assert.equal(readFileSync(file, 'utf8').split('\n')[0], HEADER);
  assert.equal(readFileSync(`${file}.1`, 'utf8').split('\n')[0], HEADER);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  const levels = [...rows(file), ...rows(`${file}.1`)].map((r) => Number(r.level));
  assert.ok(levels.includes(111), 'the newest rows are kept');
});

test('sensor log: names with commas or quotes stay one field; time has the offset; failures to write are reported once, not thrown', async () => {
  const { mesh, sl, file } = setup({}, [{ address: 52, name: 'Hall, "Bedroom"' }]);
  mesh.addSwitch(52);
  mesh.from(52, EVERYONE, ONOFF(true));
  sl.stop();
  const line = readFileSync(file, 'utf8').split('\n')[1];
  assert.ok(line.includes('"Hall, ""Bedroom"""'));
  assert.match(line, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}[+-]\d\d:\d\d,/);
  assert.match(stamp(Date.UTC(2026, 10, 30, 15, 48, 2, 314)), /^2026-11-30T\d\d:48:02\.314[+-]\d\d:\d\d$/);

  // A file that can't be written (its folder is a file): one warning, and the logger carries on quietly.
  const bad = setup();
  const blocker = join(mkdtempSync(join(tmpdir(), 'sensor-log-')), 'blocker');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(blocker, '');
  const sl2 = new SensorLog({ file: join(blocker, 'x', 'y.csv'), sensors: [{ address: 52, name: 'A' }], plugin: PLUGIN, client: bad.client, isUp: () => true, log: { debug: () => undefined, warn: (m: string) => bad.warnings.push(m) } as unknown as Logging, flushMs: 1000 });
  for (let i = 0; i < 3; i++) {
    sl2.onTrace({ kind: 'heard', src: 52, dst: EVERYONE, rssi: -70, status: { kind: 'onoff', on: i % 2 === 0 }, access: Buffer.alloc(0) });
    await wait(MERGE_PAUSE);
    sl2.flush();
  }
  assert.equal(bad.warnings.length, 1);
  assert.match(bad.warnings[0], /couldn't write the sensor level log/);
});

test("sensor log: a panel's own motion sensor gets rows from what it pushes, marked as a panel; nothing is read for it", async () => {
  const { mesh, sl, file } = setup();
  mesh.addSwitch(52);
  const sent = mesh.sent.length;
  sl.panelRow('Living Room Panel Motion', 'motion', 72, 20, 60);
  sl.panelRow('Living Room Panel Motion', 'level', 89, 20, 60);
  sl.panelRow('Living Room Panel Motion', 'cleared', null, null, null);
  sl.panelRow('Living Room Panel Motion', 'stopped', null, 20, 60);
  sl.panelRow('Living Room Panel Motion', 'connected', null, 20, 60);
  sl.stop();
  const r = rows(file).filter((x) => x.address === 'panel');
  assert.deepEqual(r.map((x) => [x.switch, x.event, x.level, x.low, x.high, x.signal, x.why]), [
    ['Living Room Panel Motion', 'motion', '72', '20', '60', '', ''],
    ['Living Room Panel Motion', 'level', '89', '20', '60', '', 'pushed'],
    ['Living Room Panel Motion', 'cleared', '', '', '', '', ''],
    ['Living Room Panel Motion', 'level', '', '20', '60', '', 'stopped'],
    ['Living Room Panel Motion', 'level', '', '20', '60', '', 'connected'],
  ]);
  assert.equal(mesh.sent.length, sent, 'nothing sent on the mesh for a panel');
  sl.panelRow('Living Room Panel Motion', 'level', 5, 20, 60);
  assert.equal(rows(file).filter((x) => x.address === 'panel').length, 5, 'nothing after stop()');
});

test('sensor log: a motion input gets rows with "input" as its address, no level and nothing read for it', () => {
  const { mesh, sl, file } = setup();
  mesh.addSwitch(52);
  const sent = mesh.sent.length;
  sl.inputRow('Stairway Ring Motion', 'connected', 'connected');
  sl.inputRow('Stairway Ring Motion', 'motion', 'socket');
  sl.inputRow('Stairway Ring Motion', 'cleared', 'socket');
  sl.inputRow('Stairway Ring Motion', 'motion', 'home');
  sl.stop();
  const r = rows(file).filter((x) => x.address === 'input');
  assert.deepEqual(r.map((x) => [x.switch, x.event, x.level, x.low, x.high, x.signal, x.why]), [
    ['Stairway Ring Motion', 'level', '', '', '', '', 'connected'],
    ['Stairway Ring Motion', 'motion', '', '', '', '', 'socket'],
    ['Stairway Ring Motion', 'cleared', '', '', '', '', 'socket'],
    ['Stairway Ring Motion', 'motion', '', '', '', '', 'home'],
  ]);
  assert.equal(mesh.sent.length, sent, 'nothing sent on the mesh for an input');
  sl.inputRow('Stairway Ring Motion', 'motion', 'socket');
  assert.equal(rows(file).filter((x) => x.address === 'input').length, 4, 'nothing after stop()');
});

const MERGE_PAUSE = 2;
