// The Sensors tab's side of the plugin: reading the sensors' thresholds, changing and undoing
// them (read back, put back when it doesn't take), the request file, and the page's routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Logging } from 'homebridge';
import { MeshClient, RefusedTargetError } from '../src/mesh/client.js';
import { LIMITS_FOLDER, REQUEST_FILE, STATE_FILE, SensorLimits, limitsProblem, parseRequest, postRequest, takeRequestText, type LimitsState, type SensorLimitsOptions } from '../src/limits.js';
import { SetupRoutes, type Deps } from '../src/homebridge-ui/routes.js';
import { SimulatedMesh } from './helpers/simulated-mesh.js';

const PLUGIN = 0x7f01;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 4000): Promise<void> {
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

function setup(opts: { companions?: number[]; copies?: SensorLimitsOptions['copies']; mirror?: SensorLimitsOptions['mirror'] } = {}) {
  const mesh = new SimulatedMesh();
  const infos: string[] = [];
  const warns: string[] = [];
  const log = { debug: () => undefined, warn: (m: string) => warns.push(m), info: (m: string) => infos.push(m), error: () => undefined } as unknown as Logging;
  const dir = join(mkdtempSync(join(tmpdir(), 'limits-')), LIMITS_FOLDER);
  mkdirSync(dir, { recursive: true });
  const client = new MeshClient(mesh.creds, mesh, new Counter(), { address: PLUGIN, replyTimeoutMs: 40, attempts: 3, neverSend: opts.companions ?? [] });
  const sensors = [
    { address: 52, name: 'Hallway Bedroom', companion: false },
    { address: 55, name: 'Remote', companion: true },
  ];
  const limits = new SensorLimits({ dir, sensors, client, isUp: () => mesh.isUp, log, pollMs: 10, startDelayMs: 10, copies: opts.copies, mirror: opts.mirror });
  const state = (): LimitsState => JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8')) as LimitsState;
  const request = (r: Record<string, unknown>, at = Date.now()) => writeFileSync(join(dir, REQUEST_FILE), JSON.stringify({ id: `r${Math.random().toString(36).slice(2, 8)}`, at, ...r }));
  const answered = async (id: string) => {
    await until(() => existsSync(join(dir, STATE_FILE)) && state().result?.id === id);
    return state().result!;
  };
  const send = async (r: Record<string, unknown>) => {
    const id = `r${Math.random().toString(36).slice(2, 8)}`;
    writeFileSync(join(dir, REQUEST_FILE), JSON.stringify({ id, at: Date.now(), ...r }));
    return answered(id);
  };
  return { mesh, limits, dir, state, request, send, infos, warns };
}

test('thresholds: whole numbers from 0 to 255, lower below upper', () => {
  assert.equal(limitsProblem(20, 70), null);
  assert.equal(limitsProblem(0, 255), null);
  for (const [l, h] of [[70, 20], [20, 20], [-1, 50], [10, 256], [1.5, 20], ['a', 20], [null, 20], [NaN, 20]]) assert.ok(limitsProblem(l, h), `${l}/${h}`);
});

test('request file: only a valid, recent one is taken', () => {
  const now = 1_000_000;
  const ok = { id: 'abc-1', at: now - 1000, action: 'set', address: 52, low: 10, high: 60 };
  assert.deepEqual(parseRequest(JSON.stringify(ok), now), ok);
  assert.deepEqual(parseRequest(JSON.stringify({ id: 'a', at: now, action: 'read' }), now), { id: 'a', at: now, action: 'read' });
  assert.deepEqual(parseRequest(JSON.stringify({ id: 'a', at: now, action: 'undo', address: 52, expect: { low: 10, high: 60 } }), now), { id: 'a', at: now, action: 'undo', address: 52, expect: { low: 10, high: 60 } });
  const bad: unknown[] = [
    'not json',
    null,
    { ...ok, at: now - 61_000 }, // too old
    { ...ok, at: now + 60_000 }, // from the future
    { ...ok, id: '../x' },
    { ...ok, id: '' },
    { ...ok, action: 'reboot' },
    { ...ok, address: 0 },
    { ...ok, address: 70000 },
    { ...ok, address: 'x' },
    { ...ok, low: 60, high: 10 },
    { ...ok, high: 256 },
    { ...ok, property: 0x27, action: 'write' },
    { id: 'a', at: now, action: 'undo', address: 52 }, // an undo says which values it means to go back to
    { id: 'a', at: now, action: 'undo', address: 52, expect: { low: 60, high: 10 } },
  ];
  for (const r of bad) assert.equal(parseRequest(typeof r === 'string' ? r : JSON.stringify(r), now), null, JSON.stringify(r));
});

test('limits: after the radio comes up it reads every sensor, a companion too, and writes the file privately', async () => {
  const { mesh, limits, state, dir } = setup();
  mesh.addSwitch(52, { properties: { 0x05: 36, 0x06: 76 } });
  mesh.addSwitch(55, { properties: { 0x05: 25, 0x06: 63 } });
  limits.start();
  limits.onRadioUp();
  await until(() => existsSync(join(dir, STATE_FILE)) && state().sensors.every((s) => s.low !== null));
  limits.stop();
  const s = state().sensors;
  assert.deepEqual(s.map((e) => [e.address, e.name, e.companion, e.low, e.high]), [[52, 'Hallway Bedroom', false, 36, 76], [55, 'Remote', true, 25, 63]]);
  assert.equal(statSync(join(dir, STATE_FILE)).mode & 0o777, 0o600);
});

test('limits: the sensors are read again by the hourly refresh, so a change made in the Brilliant app shows up (and is said once)', async () => {
  const { mesh, limits, state, dir, infos } = setup();
  const sw = mesh.addSwitch(52, { properties: { 0x05: 36, 0x06: 76 } });
  mesh.addSwitch(55, { properties: { 0x05: 25, 0x06: 63 } });
  limits.start();
  limits.onRadioUp();
  await until(() => existsSync(join(dir, STATE_FILE)) && state().sensors.every((s) => s.low !== null));
  assert.deepEqual(infos.filter((m) => /changed in the Brilliant app/.test(m)), [], 'the first reading is not a change');
  sw.properties![0x05] = 20;
  sw.properties![0x06] = 70;
  await limits.refresh();
  assert.deepEqual([state().sensors[0].low, state().sensors[0].high], [20, 70]);
  await limits.refresh();
  limits.stop();
  assert.equal(infos.filter((m) => /"Hallway Bedroom" \(52\) now has motion thresholds 20\/70 \(they were 36\/76\): changed in the Brilliant app\?/.test(m)).length, 1);
});

test('limits: a sensor that does not answer is marked, the others still read', async () => {
  const { mesh, limits, state, dir, send } = setup();
  mesh.addSwitch(52, { properties: { 0x05: 36, 0x06: 76 } });
  limits.start();
  const result = await send({ action: 'read' });
  limits.stop();
  assert.equal(result.ok, false);
  assert.match(result.message, /1 of 2 sensors didn't answer/);
  const [a, b] = state().sensors;
  assert.deepEqual([a.low, a.high, a.error], [36, 76, undefined]);
  assert.ok(b.error);
  assert.ok(existsSync(dir));
});

test('limits: a change is written, read back, remembered for undo, logged, and undo puts it back', async () => {
  const { mesh, limits, state, send, infos } = setup();
  const sw = mesh.addSwitch(52, { properties: { 0x05: 36, 0x06: 76 } });
  limits.start();
  const set = await send({ action: 'set', address: 52, low: 20, high: 90 });
  assert.equal(set.ok, true, set.message);
  assert.deepEqual([sw.properties![0x05], sw.properties![0x06]], [20, 90]);
  const entry = state().sensors[0];
  assert.deepEqual([entry.low, entry.high], [20, 90]);
  assert.deepEqual([entry.previous?.low, entry.previous?.high], [36, 76]);
  assert.match(infos.join('\n'), /"Hallway Bedroom" motion thresholds changed from 36\/76 to 20\/90/);
  const undo = await send({ action: 'undo', address: 52, expect: { low: 36, high: 76 } });
  assert.equal(undo.ok, true, undo.message);
  assert.deepEqual([sw.properties![0x05], sw.properties![0x06]], [36, 76]);
  assert.deepEqual([state().sensors[0].previous?.low, state().sensors[0].previous?.high], [20, 90], 'undo can be undone');
  limits.stop();
});

test('limits: after the switch changed, the panels\' copy is changed too; a copy that fails is said and the switch change stands', async () => {
  const calls: Array<[number, number, number]> = [];
  let ok = true;
  const { mesh, limits, send } = setup({ copies: async (a, l, h) => { calls.push([a, l, h]); return { ok, message: ok ? "The panels' copy was changed." : "The panels' copy was not changed (down)." }; } });
  const sw = mesh.addSwitch(52, { properties: { 0x05: 36, 0x06: 76 } });
  limits.start();
  const set = await send({ action: 'set', address: 52, low: 20, high: 90 });
  assert.equal(set.ok, true, set.message);
  assert.match(set.message, /copy was changed/);
  assert.deepEqual(calls, [[52, 20, 90]]);
  ok = false;
  const bad = await send({ action: 'set', address: 52, low: 25, high: 90 });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /The switch was changed\. The panels' copy was not changed/);
  assert.equal(sw.properties![0x05], 25);
  limits.stop();
});

test('limits: only the two thresholds are ever sent, and lower stays below upper all the way', async () => {
  const { mesh, limits, send } = setup();
  const sw = mesh.addSwitch(52, { properties: { 0x05: 20, 0x06: 40 } });
  limits.start();
  // Both up: the upper one first, so lower is never at or above it.
  assert.equal((await send({ action: 'set', address: 52, low: 60, high: 90 })).ok, true);
  // Both down: the lower one first.
  assert.equal((await send({ action: 'set', address: 52, low: 10, high: 30 })).ok, true);
  limits.stop();
  const sets = sw.received.filter((a) => a[0] === 0xc1 && a[3] === 0x12).map((a) => [a[4], a.readUInt16LE(5)]);
  assert.deepEqual(sets, [[0x06, 90], [0x05, 60], [0x05, 10], [0x06, 30]]);
  assert.ok(sets.every(([p]) => p === 0x05 || p === 0x06));
});

test('limits: nothing is written when the switch does not answer, and a value it does not take is put back', async () => {
  const { mesh, limits, send, state, warns } = setup();
  limits.start();
  const quiet = await send({ action: 'set', address: 52, low: 20, high: 90 });
  assert.equal(quiet.ok, false);
  assert.match(quiet.message, /didn't answer, so nothing was changed/);
  const sw = mesh.addSwitch(52, { properties: { 0x05: 36, 0x06: 76 }, ignoreSets: true });
  const stuck = await send({ action: 'set', address: 52, low: 20, high: 90 });
  assert.equal(stuck.ok, false);
  assert.match(stuck.message, /kept 76 for property 0x06 instead of 90/);
  assert.match(stuck.message, /put back/);
  assert.deepEqual([sw.properties![0x05], sw.properties![0x06]], [36, 76]);
  assert.equal(state().sensors[0].previous, undefined, 'a failed change leaves no undo');
  assert.equal(warns.length, 2, 'each refused change is in the log too, not only on the page');
  assert.match(warns[1], /^Settings page: .*kept 76 for property 0x06 instead of 90/);
  limits.stop();
});

test('limits: bad requests change nothing: unknown switch, no undo yet, thresholds out of range', async () => {
  const { mesh, limits, send } = setup();
  const sw = mesh.addSwitch(52, { properties: { 0x05: 36, 0x06: 76 } });
  limits.start();
  assert.match((await send({ action: 'set', address: 31, low: 20, high: 90 })).message, /isn't one of the motion sensors/);
  assert.match((await send({ action: 'undo', address: 52, expect: { low: 10, high: 60 } })).message, /no earlier thresholds/);
  assert.match((await send({ action: 'set', address: 52, low: 70, high: 20 })).message, /not valid, so it was dropped/);
  limits.stop();
  assert.equal(sw.received.filter((a) => a[0] === 0xc1 && a[3] === 0x12).length, 0);
});

test('limits: an old request is dropped, not done; the radio being down is answered', async () => {
  const { mesh, limits, send, request, dir } = setup();
  const sw = mesh.addSwitch(52, { properties: { 0x05: 36, 0x06: 76 } });
  limits.start();
  request({ action: 'set', address: 52, low: 20, high: 90 }, Date.now() - 120_000);
  await until(() => !existsSync(join(dir, REQUEST_FILE)));
  await wait(100);
  assert.match((JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8')) as LimitsState).result?.message ?? '', /too old or not valid/);
  assert.equal(sw.received.filter((a) => a[0] === 0xc1 && a[3] === 0x12).length, 0, 'a stale request is never applied');
  mesh.isUp = false;
  const down = await send({ action: 'set', address: 52, low: 20, high: 90 });
  assert.equal(down.ok, false);
  assert.match(down.message, /radio service isn't connected/);
  limits.stop();
});

test('limits: the undo values survive a restart', async () => {
  const a = setup();
  a.mesh.addSwitch(52, { properties: { 0x05: 36, 0x06: 76 } });
  a.limits.start();
  assert.equal((await a.send({ action: 'set', address: 52, low: 20, high: 90 })).ok, true);
  a.limits.stop();
  const client = new MeshClient(a.mesh.creds, a.mesh, new Counter(), { address: PLUGIN, replyTimeoutMs: 40 });
  const again = new SensorLimits({ dir: a.dir, sensors: [{ address: 52, name: 'Hallway Bedroom', companion: false }], client, isUp: () => true, log: { debug() {}, warn() {}, info() {} }, pollMs: 10 });
  again.start();
  again.stop();
  assert.deepEqual([a.state().sensors[0].previous?.low, a.state().sensors[0].previous?.high], [36, 76]);
});

test('client: a companion is sent the two threshold writes (read back), and nothing else', async () => {
  const mesh = new SimulatedMesh();
  const client = new MeshClient(mesh.creds, mesh, new Counter(), { address: PLUGIN, replyTimeoutMs: 40, neverSend: [60] });
  const sw = mesh.addSwitch(60, { properties: { 0x05: 25, 0x06: 63 } });
  assert.equal(await client.setProperty(60, 0x05, 30), 30);
  assert.equal(sw.properties![0x05], 30);
  await assert.rejects(client.setProperty(60, 0x27, 1), /not allowed/); // reboot
  await assert.rejects(client.setProperty(60, 0x1a, 1), /not allowed/); // load type
  await assert.rejects(client.setProperty(60, 0x05, 256), /outside 0–255/);
  await assert.rejects(client.setOnOff(60, true), RefusedTargetError);
  await assert.rejects(client.setLevel(60, 500), RefusedTargetError);
  assert.deepEqual(sw.received.filter((a) => a[0] === 0xc1 && a[3] === 0x12).map((a) => a[4]), [0x05], 'only the threshold write went out');
});

// ---- the page's routes

function routes() {
  const storagePath = mkdtempSync(join(tmpdir(), 'hb-limits-'));
  const r = new SetupRoutes({ storagePath, versions: () => ({ plugin: '9.9.9', ui: '5.0.0' }) } as unknown as Deps);
  return { r, storagePath, file: join(storagePath, LIMITS_FOLDER, REQUEST_FILE) };
}

test('routes: the thresholds as the plugin wrote them, or none yet', () => {
  const { r, storagePath } = routes();
  assert.deepEqual(r.limits(), { ok: true, message: '', state: null });
  const dir = join(storagePath, LIMITS_FOLDER);
  mkdirSync(dir, { recursive: true });
  const state = { updated: '2026-11-30T17:00:00.000Z', sensors: [{ address: 52, name: 'A', companion: false, low: 1, high: 2, read: null }] };
  writeFileSync(join(dir, STATE_FILE), JSON.stringify(state));
  assert.deepEqual(r.limits().state, state);
});

test('routes: a request is checked, written privately, and only one waits at a time', () => {
  const { r, file } = routes();
  for (const body of [undefined, {}, { action: 'wipe' }, { action: 'set', address: 52, low: 70, high: 20 }, { action: 'set', address: 'x', low: 1, high: 2 }, { action: 'undo' }, { action: 'set', address: 52, low: 1, high: 300 }]) {
    assert.equal(r.limitsRequest(body as never).ok, false, JSON.stringify(body));
  }
  assert.equal(existsSync(file), false);
  const sent = r.limitsRequest({ action: 'set', address: 52, low: 20, high: 90 });
  assert.equal(sent.ok, true);
  const written = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  assert.deepEqual([written.action, written.address, written.low, written.high, written.id], ['set', 52, 20, 90, sent.id]);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(parseRequest(readFileSync(file, 'utf8'), Date.now()), 'the plugin accepts what the page wrote');
  assert.equal(r.limitsRequest({ action: 'undo', address: 52 }).ok, false, 'an undo says which values it means');
  const second = r.limitsRequest({ action: 'read' });
  assert.equal(second.ok, false);
  assert.match(second.message, /still waiting for the plugin/);
});

test('limits: a damaged state file never stops the plugin; it starts empty', () => {
  for (const text of ['null', '[]', '{"sensors":[null]}', '{"sensors":[{"address":52,"previous":{"low":"x"}}]}', '{"sensors":5}', 'not json']) {
    const { dir } = setup();
    writeFileSync(join(dir, STATE_FILE), text);
    const client = { getProperty: async () => 0, setProperty: async () => 0 };
    assert.doesNotThrow(() => new SensorLimits({ dir, sensors: [{ address: 52, name: 'A', companion: false }], client, isUp: () => true, log: { debug() {}, warn() {}, info() {} } }), text);
  }
});

test('limits: the first write taking and the second not puts the first back', async () => {
  const { mesh, limits, send, state } = setup();
  const sw = mesh.addSwitch(52, { properties: { 0x05: 20, 0x06: 40 }, ignoreSets: [0x05] });
  limits.start();
  // Both up: the upper goes first and takes; the lower is refused by the switch; the upper is put back.
  const result = await send({ action: 'set', address: 52, low: 30, high: 60 });
  limits.stop();
  assert.equal(result.ok, false);
  assert.match(result.message, /kept 20 for property 0x05 instead of 30/);
  assert.match(result.message, /put back as it was/);
  assert.deepEqual([sw.properties![0x05], sw.properties![0x06]], [20, 40]);
  assert.equal(state().sensors[0].previous, undefined);
});

test('limits: an undo only goes back to the values the page showed; a second click after the first is refused', async () => {
  const { mesh, limits, send, state } = setup();
  const sw = mesh.addSwitch(52, { properties: { 0x05: 36, 0x06: 76 } });
  limits.start();
  assert.equal((await send({ action: 'set', address: 52, low: 20, high: 90 })).ok, true);
  const first = await send({ action: 'undo', address: 52, expect: { low: 36, high: 76 } });
  assert.equal(first.ok, true);
  // The same click again (the page still showed 36 / 76): previous is now 20 / 90, so it is refused, not "undone twice".
  const second = await send({ action: 'undo', address: 52, expect: { low: 36, high: 76 } });
  assert.equal(second.ok, false);
  assert.match(second.message, /was changed since this page showed it/);
  assert.deepEqual([sw.properties![0x05], sw.properties![0x06]], [36, 76]);
  assert.deepEqual([state().sensors[0].previous?.low, state().sensors[0].previous?.high], [20, 90]);
  limits.stop();
});

test('limits: a switch reporting values this page would never write is left alone', async () => {
  const { mesh, limits, send } = setup();
  const sw = mesh.addSwitch(52, { properties: { 0x05: 80, 0x06: 40 } });
  limits.start();
  const odd = await send({ action: 'set', address: 52, low: 20, high: 60 });
  limits.stop();
  assert.equal(odd.ok, false);
  assert.match(odd.message, /reports thresholds of 80 and 40/);
  assert.equal(sw.received.filter((a) => a[0] === 0xc1 && a[3] === 0x12).length, 0);
});

test('limits: a read the radio cuts short says so, instead of "read"', async () => {
  const { dir, state, request } = setup();
  let up = true;
  const client = { getProperty: async () => { up = false; return 30; }, setProperty: async () => 0 };
  const limits = new SensorLimits({
    dir,
    sensors: [{ address: 52, name: 'A', companion: false }, { address: 55, name: 'B', companion: true }],
    client,
    isUp: () => up,
    log: { debug() {}, warn() {}, info() {} },
    pollMs: 10,
  });
  limits.start();
  request({ id: 'cut1', action: 'read' });
  await until(() => existsSync(join(dir, STATE_FILE)) && state().result?.id === 'cut1');
  limits.stop();
  assert.equal(state().result?.ok, false);
  assert.match(state().result?.message ?? '', /radio went away: 1 of 2 sensors weren't read/);
});

test('limits: a request file that is a link or huge is dropped, never followed', async () => {
  const { mesh, limits, dir, state } = setup();
  const sw = mesh.addSwitch(52, { properties: { 0x05: 36, 0x06: 76 } });
  const real = join(dir, 'elsewhere.json');
  writeFileSync(real, JSON.stringify({ id: 'abc', at: Date.now(), action: 'set', address: 52, low: 10, high: 20 }));
  symlinkSync(real, join(dir, REQUEST_FILE));
  limits.start();
  await until(() => !existsSync(join(dir, REQUEST_FILE)));
  await wait(60);
  assert.ok(existsSync(real), 'the file it pointed at is untouched');
  assert.equal(sw.received.filter((a) => a[0] === 0xc1 && a[3] === 0x12).length, 0);
  writeFileSync(join(dir, REQUEST_FILE), ' '.repeat(10_000));
  await until(() => !existsSync(join(dir, REQUEST_FILE)));
  limits.stop();
  assert.equal(existsSync(join(dir, STATE_FILE)), false, 'no answer was invented');
  void state;
});

test('client: a threshold write goes to one switch only', async () => {
  const mesh = new SimulatedMesh();
  const client = new MeshClient(mesh.creds, mesh, new Counter(), { address: PLUGIN, replyTimeoutMs: 40 });
  for (const target of [0, 0xc000, 0xffff, PLUGIN, 1.5, -1]) await assert.rejects(client.setProperty(target, 0x05, 30), /is not a switch address/, String(target));
});

test('limits: a companion follows its light switch: at start, and when the switch is changed here', async () => {
  const { mesh, limits, state, dir, send, infos } = setup({ mirror: [{ source: 52, followers: [55] }] });
  const light = mesh.addSwitch(52, { properties: { 0x05: 36, 0x06: 76 } });
  const companion = mesh.addSwitch(55, { properties: { 0x05: 25, 0x06: 63 } });
  limits.start();
  limits.onRadioUp();
  await until(() => existsSync(join(dir, STATE_FILE)) && state().sensors.every((s) => s.low === 36 && s.high === 76));
  assert.deepEqual([companion.properties![0x05], companion.properties![0x06]], [36, 76], 'matched after the first reading');
  assert.equal(infos.filter((m) => /"Hallway Bedroom" has the motion thresholds 36\/76: Companions matched: Remote/.test(m)).length, 1);
  const r = await send({ action: 'set', address: 52, low: 30, high: 70 });
  limits.stop();
  assert.equal(r.ok, true, r.message);
  assert.match(r.message, /Companions matched: Remote/);
  assert.deepEqual([light.properties![0x05], light.properties![0x06], companion.properties![0x05], companion.properties![0x06]], [30, 70, 30, 70]);
  assert.deepEqual(state().sensors.map((e) => [e.low, e.high]), [[30, 70], [30, 70]]);
});

test('limits: a companion changed in the Brilliant app is put right by the hourly check; a companion on its own is left alone', async () => {
  const { mesh, limits, state, dir, infos } = setup({ mirror: [{ source: 52, followers: [55] }] });
  mesh.addSwitch(52, { properties: { 0x05: 36, 0x06: 76 } });
  const companion = mesh.addSwitch(55, { properties: { 0x05: 36, 0x06: 76 } });
  limits.start();
  limits.onRadioUp();
  await until(() => existsSync(join(dir, STATE_FILE)) && state().sensors.every((s) => s.low !== null));
  assert.deepEqual(infos.filter((m) => /Companions matched/.test(m)), [], 'already the same: nothing to say');
  companion.properties![0x05] = 20;
  await limits.refresh();
  limits.stop();
  assert.deepEqual([companion.properties![0x05], companion.properties![0x06]], [36, 76]);
  assert.equal(infos.filter((m) => /Companions matched: Remote/.test(m)).length, 1);

  const alone = setup();
  alone.mesh.addSwitch(52, { properties: { 0x05: 36, 0x06: 76 } });
  const other = alone.mesh.addSwitch(55, { properties: { 0x05: 25, 0x06: 63 } });
  alone.limits.start();
  alone.limits.onRadioUp();
  await until(() => existsSync(join(alone.dir, STATE_FILE)) && alone.state().sensors.every((s) => s.low !== null));
  await alone.limits.refresh();
  alone.limits.stop();
  assert.deepEqual([other.properties![0x05], other.properties![0x06]], [25, 63]);
});

test('request files: one is moved aside before it is read, so a new one is never lost; posting is one at a time', () => {
  const dir = mkdtempSync(join(tmpdir(), 'req-'));
  const file = join(dir, 'request.json');
  assert.equal(takeRequestText(file), null, 'none waiting');
  postRequest(file, '{"id":"a"}');
  assert.throws(() => postRequest(file, '{"id":"b"}'), /Another request is still waiting/);
  assert.equal(readFileSync(file, 'utf8'), '{"id":"a"}', 'the first request is untouched');
  assert.equal(takeRequestText(file), '{"id":"a"}');
  assert.equal(existsSync(file), false, 'taken');
  assert.deepEqual(readdirSync(dir), [], 'nothing left behind');
  // A request written after the first was taken is a new file, and is taken in its turn.
  postRequest(file, '{"id":"c"}');
  assert.equal(takeRequestText(file), '{"id":"c"}');
  // An old request waiting is replaced; one that may be replaced is too.
  writeFileSync(file, '{"id":"old"}');
  utimesSync(file, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
  postRequest(file, '{"id":"d"}');
  assert.equal(takeRequestText(file), '{"id":"d"}');
  postRequest(file, '{"id":"e"}');
  postRequest(file, '{"id":"f"}', () => true);
  assert.equal(takeRequestText(file), '{"id":"f"}');
  // Something that is not a plain small file is removed, and nothing is read from it.
  writeFileSync(file, 'x'.repeat(5000));
  assert.equal(takeRequestText(file), null);
  assert.deepEqual(readdirSync(dir), []);
});

test('limits: changing a companion by hand while mirroring is on says it will be put back, and logs it', async () => {
  const { mesh, limits, state, dir, send, infos } = setup({ mirror: [{ source: 52, followers: [55] }] });
  mesh.addSwitch(52, { properties: { 0x05: 36, 0x06: 76 } });
  const companion = mesh.addSwitch(55, { properties: { 0x05: 36, 0x06: 76 } });
  limits.start();
  limits.onRadioUp();
  await until(() => existsSync(join(dir, STATE_FILE)) && state().sensors.every((s) => s.low !== null));
  const r = await send({ action: 'set', address: 55, low: 40, high: 150 });
  limits.stop();
  assert.equal(r.ok, true, r.message);
  assert.deepEqual([companion.properties![0x05], companion.properties![0x06]], [40, 150], 'the value was written');
  assert.match(r.message, /follows "Hallway Bedroom" \(36 \/ 76\), so the hourly check will put it back/);
  assert.match(r.message, /turn off "Keep a companion's motion sensitivity the same as its light's switch"/);
  assert.equal(infos.filter((m) => /will put it back/.test(m)).length, 1);
  // Changing the switch with the light says nothing of the kind.
  const other = setup({ mirror: [{ source: 52, followers: [55] }] });
  other.mesh.addSwitch(52, { properties: { 0x05: 36, 0x06: 76 } });
  other.mesh.addSwitch(55, { properties: { 0x05: 36, 0x06: 76 } });
  other.limits.start();
  other.limits.onRadioUp();
  await until(() => existsSync(join(other.dir, STATE_FILE)) && other.state().sensors.every((s) => s.low !== null));
  const r2 = await other.send({ action: 'set', address: 52, low: 30, high: 70 });
  other.limits.stop();
  assert.doesNotMatch(r2.message, /will put it back/);
});
