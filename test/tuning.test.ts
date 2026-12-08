// The Tuning tab's side of the plugin: the experimental per-switch settings (status light
// brightness, motion filtering): bounded, read first, read back, put back, undone; and the page's routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Logging } from 'homebridge';
import { MeshClient } from '../src/mesh/client.js';
import { LIMITS_FOLDER } from '../src/limits.js';
import { DeviceTuning, TUNING_FILE, TUNING_REQUEST_FILE, parseTuningRequest, tuningProblem, type TuningState } from '../src/tuning.js';
import { SetupRoutes, type Deps } from '../src/homebridge-ui/routes.js';
import { SimulatedMesh } from './helpers/simulated-mesh.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 6000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) assert.fail('timed out waiting');
    await wait(5);
  }
}
class Counter {
  n = 1;
  take(count = 1): number {
    const first = this.n;
    this.n += count;
    return first;
  }
}

function setup() {
  const mesh = new SimulatedMesh();
  const warns: string[] = [];
  const log = { debug: () => undefined, warn: (m: string) => warns.push(m), info: () => undefined, error: () => undefined } as unknown as Logging;
  const dir = join(mkdtempSync(join(tmpdir(), 'tuning-')), LIMITS_FOLDER);
  mkdirSync(dir, { recursive: true });
  const client = new MeshClient(mesh.creds, mesh, new Counter(), { address: 0x7f01, replyTimeoutMs: 40, attempts: 3 });
  const tuning = new DeviceTuning({ dir, switches: [{ address: 52, name: 'Hallway Bedroom', companion: false }], client, isUp: () => mesh.isUp, log, pollMs: 10 });
  const state = (): TuningState => JSON.parse(readFileSync(join(dir, TUNING_FILE), 'utf8')) as TuningState;
  const send = async (r: Record<string, unknown>) => {
    const id = `r${Math.random().toString(36).slice(2, 8)}`;
    writeFileSync(join(dir, TUNING_REQUEST_FILE), JSON.stringify({ id, at: Date.now(), ...r }));
    await until(() => state().result?.id === id);
    return state().result!;
  };
  return { mesh, tuning, dir, state, send, warns };
}

test('tuning: only the status light, within its range (the motion filter numbers are not changed any more)', () => {
  assert.equal(tuningProblem('led', 500), null);
  for (const [k, v] of [['led', 1001], ['led', -1], ['motionMinSamples', 5], ['motionFilter', 3], ['led', 'x'], ['doubleTap', 1], ['reboot', 1]]) assert.ok(tuningProblem(k, v), `${k}=${v}`);
});

test('tuning request: only a valid, recent one is taken', () => {
  const now = 1_000_000;
  const ok = { id: 'a-1', at: now, action: 'set', address: 52, key: 'led', value: 300 };
  assert.deepEqual(parseTuningRequest(JSON.stringify(ok), now), ok);
  const bad: unknown[] = ['nope', null, { ...ok, at: now - 61_000 }, { ...ok, id: '../x' }, { ...ok, key: 'doubleTap' }, { ...ok, key: 'motionFilter', value: 3 }, { ...ok, key: 'motionMinSamples', value: 5 }, { ...ok, value: 5000 }, { ...ok, address: 0 }, { ...ok, action: 'write' }, { id: 'a', at: now, action: 'undo', address: 52, key: 'led' }];
  for (const r of bad) assert.equal(parseTuningRequest(typeof r === 'string' ? r : JSON.stringify(r), now), null, JSON.stringify(r));
});

test('tuning: read, set (read back), and undo to the value before', async () => {
  const { mesh, tuning, state, send, dir } = setup();
  mesh.addSwitch(52, { properties: { 0x07: 500, 0x20: 50, 0x50: 1 } });
  tuning.start();
  assert.equal((await send({ action: 'read' })).ok, true);
  assert.deepEqual(state().switches[0].values, { led: 500 });
  const set = await send({ action: 'set', address: 52, key: 'led', value: 200 });
  assert.equal(set.ok, true, set.message);
  assert.equal(mesh.switches.get(52)!.properties![0x07], 200);
  assert.equal(state().switches[0].previous.led?.value, 500);
  const undo = await send({ action: 'undo', address: 52, key: 'led', expect: 200 });
  assert.equal(undo.ok, true, undo.message);
  assert.equal(mesh.switches.get(52)!.properties![0x07], 500);
  assert.equal(statSync(join(dir, TUNING_FILE)).mode & 0o777, 0o600);
  tuning.stop();
});

test('tuning: the read from the page tries a switch three times, so two dropped messages do not count as no answer', async () => {
  const { mesh, tuning, state, send } = setup();
  const sw = mesh.addSwitch(52, { properties: { 0x07: 500, 0x20: 50, 0x50: 1 } });
  sw.drop = 2;
  tuning.start();
  const r = await send({ action: 'read' });
  assert.equal(r.ok, true, r.message);
  assert.equal(state().switches[0].values.led, 500);
  assert.equal(state().switches[0].error, undefined);
  tuning.stop();
});

test('tuning: a switch that never answers is named in the message and marked on its row until it answers', async () => {
  const { mesh, tuning, state, send } = setup();
  const sw = mesh.addSwitch(52, { silent: true, properties: { 0x07: 500, 0x20: 50, 0x50: 1 } });
  tuning.start();
  const r = await send({ action: 'read' });
  assert.equal(r.ok, false);
  assert.equal(r.message, "1 of 1 switches didn't answer: Hallway Bedroom.");
  assert.equal(state().switches[0].error, "didn't answer");
  sw.silent = false;
  assert.equal((await send({ action: 'read' })).ok, true);
  assert.equal(state().switches[0].error, undefined, 'the mark goes when it answers');
  tuning.stop();
});

test('tuning: with more than three switches silent the message gives the count only, and every row is marked', async () => {
  const { dir } = setup();
  const names = ['A', 'B', 'C', 'D'];
  const tuning = new DeviceTuning({ dir, switches: names.map((name, i) => ({ address: 60 + i, name, companion: false })), client: { getProperty: async () => Promise.reject(new Error('no reply')), setProperty: async () => 1 }, isUp: () => true, log: { debug() {}, warn() {}, info() {} } as never, pollMs: 10 });
  tuning.start();
  const id = 'r-many';
  writeFileSync(join(dir, TUNING_REQUEST_FILE), JSON.stringify({ id, at: Date.now(), action: 'read' }));
  const read = () => JSON.parse(readFileSync(join(dir, TUNING_FILE), 'utf8')) as TuningState;
  await until(() => read().result?.id === id);
  assert.equal(read().result!.message, "4 of 4 switches didn't answer.");
  assert.ok(read().switches.every((s) => s.error === "didn't answer"));
  tuning.stop();
});

test('tuning: the status light is read again by the hourly refresh, so a change made in the Brilliant app shows up', async () => {
  const { mesh, tuning, state, send } = setup();
  const sw = mesh.addSwitch(52, { properties: { 0x07: 500, 0x20: 50, 0x50: 1 } });
  tuning.start();
  assert.equal((await send({ action: 'read' })).ok, true);
  assert.equal(state().switches[0].values.led, 500);
  sw.properties![0x07] = 300;
  await tuning.refresh();
  assert.equal(state().switches[0].values.led, 300);
  sw.properties = {};
  await tuning.refresh();
  assert.equal(state().switches[0].values.led, 300, 'a switch that does not answer keeps its last reading');
  assert.equal(state().switches[0].error, undefined, 'and no error is shown for a quiet read');
  tuning.stop();
});

test('tuning: a switch that does not answer is left alone; one that ignores the change is put back', async () => {
  const { mesh, tuning, send, state, warns } = setup();
  tuning.start();
  mesh.addSwitch(52, { silent: true, properties: { 0x07: 500 } });
  const none = await send({ action: 'set', address: 52, key: 'led', value: 200 });
  assert.equal(none.ok, false);
  assert.match(none.message, /didn't answer, so nothing was changed/);
  mesh.switches.get(52)!.silent = false;
  mesh.switches.get(52)!.properties = { 0x07: 500, 0x20: 50, 0x50: 1 };
  mesh.switches.get(52)!.ignoreSets = true;
  const ignored = await send({ action: 'set', address: 52, key: 'led', value: 300 });
  assert.equal(ignored.ok, false);
  assert.match(ignored.message, /kept 500|put back/);
  assert.equal(mesh.switches.get(52)!.properties![0x07], 500, 'the switch still has what it had');
  assert.equal(state().switches[0].previous.led, undefined, 'a change that did not take is not recorded for undo');
  assert.equal(warns.length, 2, 'each refused change is in the log too, not only on the page');
  assert.match(warns[1], /^Settings page: .*kept 500/);
  tuning.stop();
});

test('tuning: a changed-since undo is refused', async () => {
  const { mesh, tuning, send } = setup();
  mesh.addSwitch(52, { properties: { 0x07: 500, 0x20: 50, 0x50: 1 } });
  tuning.start();
  await send({ action: 'read' });
  await send({ action: 'set', address: 52, key: 'led', value: 200 });
  // Changed elsewhere (the Brilliant app) after the page showed 200: the undo must not write over it.
  mesh.switches.get(52)!.properties![0x07] = 300;
  const stale = await send({ action: 'undo', address: 52, key: 'led', expect: 200 });
  assert.equal(stale.ok, false);
  assert.match(stale.message, /changed since this page showed it \(it is 300 now\)/);
  assert.equal(mesh.switches.get(52)!.properties![0x07], 300, 'left as it was');
  tuning.stop();
});

test('routes: the tuning state, and a checked request written privately, one at a time', () => {
  const storagePath = mkdtempSync(join(tmpdir(), 'hb-tuning-'));
  const r = new SetupRoutes({ storagePath, versions: () => ({ plugin: '9.9.9', ui: '5.0.0' }) } as unknown as Deps);
  assert.deepEqual(r.tuning(), { ok: true, message: '', state: null });
  const dir = join(storagePath, LIMITS_FOLDER);
  mkdirSync(dir, { recursive: true });
  for (const body of [undefined, {}, { action: 'wipe' }, { action: 'set', address: 52, key: 'doubleTap', value: 1 }, { action: 'set', address: 52, key: 'led', value: 9999 }, { action: 'set', address: 0, key: 'led', value: 5 }, { action: 'undo', address: 52, key: 'led' }]) {
    assert.equal(r.tuningRequest(body as never).ok, false, JSON.stringify(body));
  }
  assert.equal(existsSync(join(dir, TUNING_REQUEST_FILE)), false);
  const ok = r.tuningRequest({ action: 'set', address: 52, key: 'led', value: 300 });
  assert.equal(ok.ok, true);
  assert.equal(statSync(join(dir, TUNING_REQUEST_FILE)).mode & 0o777, 0o600);
  assert.equal(r.tuningRequest({ action: 'read' }).ok, false);
});

test('routes: the panels\' copy requests go through the route, checked with their own keys and ranges', () => {
  const storagePath = mkdtempSync(join(tmpdir(), 'hb-tuning-'));
  const r = new SetupRoutes({ storagePath, versions: () => ({ plugin: '9.9.9', ui: '5.0.0' }) } as unknown as Deps);
  const dir = join(storagePath, LIMITS_FOLDER);
  mkdirSync(dir, { recursive: true });
  for (const body of [{ action: 'panel-set', address: 52, key: 'reboot', value: 1 }, { action: 'panel-set', address: 52, key: 'dimMin', value: 1001 }, { action: 'panel-set', address: 52, key: 'dimMin' }, { action: 'panel-set', address: 0, key: 'led', value: 5 }, { action: 'panel-undo', address: 52, key: 'motionFilter' }, { action: 'panel-undo', address: 52 }]) {
    assert.equal(r.tuningRequest(body as never).ok, false, JSON.stringify(body));
  }
  assert.equal(existsSync(join(dir, TUNING_REQUEST_FILE)), false);
  const set = r.tuningRequest({ action: 'panel-set', address: 52, key: 'dimMin', value: 300 });
  assert.equal(set.ok, true, set.message);
  const written = JSON.parse(readFileSync(join(dir, TUNING_REQUEST_FILE), 'utf8')) as Record<string, unknown>;
  assert.deepEqual([written.action, written.address, written.key, written.value], ['panel-set', 52, 'dimMin', 300]);
  assert.ok(parseTuningRequest(JSON.stringify(written), Date.now()), 'the plugin takes what the route wrote');
  rmSync(join(dir, TUNING_REQUEST_FILE));
  const undo = r.tuningRequest({ action: 'panel-undo', address: 52, key: 'led' });
  assert.equal(undo.ok, true, undo.message);
  assert.ok(parseTuningRequest(readFileSync(join(dir, TUNING_REQUEST_FILE), 'utf8'), Date.now()));
});

test('tuning: a request that arrives while the radio is down waits for it, then goes ahead; a radio that stays down is refused', async () => {
  const { mesh, tuning, send } = setup();
  mesh.addSwitch(52, { properties: { 0x07: 500, 0x20: 50, 0x50: 1 } });
  tuning.start();
  mesh.isUp = false;
  setTimeout(() => (mesh.isUp = true), 300);
  const r = await send({ action: 'read' });
  assert.equal(r.ok, true, r.message);
  tuning.stop();
  const t2 = setup();
  t2.mesh.isUp = false;
  const slow = new DeviceTuning({ dir: t2.dir, switches: [{ address: 52, name: 'A', companion: false }], client: { getProperty: async () => 1, setProperty: async () => 1 }, isUp: () => false, log: { debug() {}, warn() {}, info() {} } as never, pollMs: 10, radioWaitMs: 300 });
  slow.start();
  const refused = await t2.send({ action: 'read' });
  slow.stop();
  assert.equal(refused.ok, false);
  assert.match(refused.message, /radio service isn't connected/);
});
