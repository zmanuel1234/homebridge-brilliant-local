// The Details tab's side of the plugin: reading the switches' and panels' extras (read-only),
// the request file, and the page's routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Logging } from 'homebridge';
import { MeshClient } from '../src/mesh/client.js';
import { DETAILS_FILE, DETAILS_REQUEST_FILE, DeviceDetails, parseDetailsRequest, type DetailsState } from '../src/details.js';
import { LIMITS_FOLDER, takeRequestText } from '../src/limits.js';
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

const PANEL = {
  sensor: { low: 14, high: 25, level: 7, levelOn: false, screen: true, lights: true },
  temps: { cpu: 39, faceplateMin: 34.4, faceplateMax: 41.9, modules: [{ name: 'Test Light', c: 44.3 }] },
  meshLights: [{ name: 'Test Mesh', low: 20, high: 70, lowSet: true, highSet: true }],
  lightMotion: null,
  meshAll: null,
  panelAll: null,
};

function setup(panelBehaviour: 'ok' | 'fail' = 'ok') {
  const mesh = new SimulatedMesh();
  const log = { debug: () => undefined, warn: () => undefined, info: () => undefined, error: () => undefined } as unknown as Logging;
  const dir = join(mkdtempSync(join(tmpdir(), 'details-')), LIMITS_FOLDER);
  mkdirSync(dir, { recursive: true });
  const client = new MeshClient(mesh.creds, mesh, new Counter(), { address: 0x7f01, replyTimeoutMs: 40, attempts: 2 });
  const asked: number[] = [];
  const details = new DeviceDetails({
    dir,
    panels: () => [{ name: 'Hall', client: { isUp: true, details: async () => (panelBehaviour === 'ok' ? PANEL : Promise.reject(new Error('the panel did not answer'))) } }],
    switches: [{ address: 52, name: 'Hallway Bedroom', companion: false }, { address: 55, name: 'Remote', companion: true }],
    client: { getProperty: (a: number, p: number, n?: number) => (asked.push(p), client.getProperty(a, p, n)) },
    isUp: () => mesh.isUp,
    log,
    pollMs: 10,
    startDelayMs: 10,
    panelDelayMs: 10,
  });
  const state = (): DetailsState => JSON.parse(readFileSync(join(dir, DETAILS_FILE), 'utf8')) as DetailsState;
  const send = async (): Promise<NonNullable<DetailsState['result']>> => {
    const id = `r${Math.random().toString(36).slice(2, 8)}`;
    writeFileSync(join(dir, DETAILS_REQUEST_FILE), JSON.stringify({ id, at: Date.now(), action: 'read' }));
    await until(() => existsSync(join(dir, DETAILS_FILE)) && state().result?.id === id);
    return state().result!;
  };
  return { mesh, details, dir, state, send, asked };
}

test('details request: only a valid, recent read request is taken', () => {
  const now = 1_000_000;
  assert.deepEqual(parseDetailsRequest(JSON.stringify({ id: 'a-1', at: now, action: 'read' }), now), { id: 'a-1', action: 'read' });
  assert.deepEqual(parseDetailsRequest(JSON.stringify({ id: 'a-2', at: now, action: 'panels' }), now), { id: 'a-2', action: 'panels' });
  const bad: unknown[] = [
    'not json', null, { id: 'a', at: now - 61_000, action: 'read' }, { id: 'a', at: now + 60_000, action: 'read' },
    { id: '../x', at: now, action: 'read' }, { id: 'a', at: now, action: 'set' }, { id: 'a', at: now, action: 'write', property: 0x27 },
  ];
  for (const r of bad) assert.equal(parseDetailsRequest(typeof r === 'string' ? r : JSON.stringify(r), now), null, JSON.stringify(r));
});

test('details: reads the switches (signed temperature, flags) and the panels, and writes the file privately', async () => {
  const { mesh, details, state, dir, asked } = setup();
  mesh.addSwitch(52, { properties: { 0x05: 36, 0x06: 76, 0x0b: 9, 0x0c: 0, 0x0d: 0xfff6, 0x07: 80, 0x19: 1, 0x1b: 2 } });
  mesh.addSwitch(55, { properties: { 0x05: 25, 0x06: 63 } });
  details.start();
  details.onRadioUp();
  details.onPanelUp();
  await until(() => existsSync(join(dir, DETAILS_FILE)) && state().switches.every((s) => s.read) && state().panels.length === 1);
  details.stop();
  const s = state();
  assert.deepEqual(s.panels[0].details, PANEL);
  const hall = s.switches[0];
  assert.equal(hall.values.motionLow, 36);
  assert.equal(hall.values.temperature, -10, 'signed 16-bit');
  assert.equal(hall.values.motionDetected, false);
  assert.equal('doubleTap' in hall.values, false, 'read-only touch settings are not read at all');
  assert.equal(hall.values.led, 80);
  assert.equal(hall.values.motionMinSamples, null, 'a property the switch does not answer');
  assert.ok(hall.valuesAt && typeof hall.valuesAt.motionScore === 'string' && typeof hall.valuesAt.led === 'string', 'each value read has its time');
  assert.equal(hall.valuesAt?.motionMinSamples, undefined, 'no time for a property that never answered');
  assert.equal(hall.valuesAt?.motionScore, hall.read, 'one time for the whole read');
  assert.equal(hall.valuesAt?.led, hall.read);
  assert.ok(!asked.includes(0x19) && !asked.includes(0x1b) && !asked.includes(0x57) && !asked.includes(0x1f));
  assert.equal(statSync(join(dir, DETAILS_FILE)).mode & 0o777, 0o600);
  // Only gets: nothing the plugin sends for details is ever a set.
  assert.ok(asked.length > 0);
  assert.ok(mesh.sent.every((m) => m.length > 0));
  for (const sw of mesh.switches.values()) assert.equal(sw.properties?.[0x27], undefined);
});

test('details: the switches are read again by the hourly refresh, so a change made in the Brilliant app shows up', async () => {
  const { mesh, details, state, dir } = setup();
  const sw = mesh.addSwitch(52, { properties: { 0x05: 36, 0x06: 76, 0x07: 80 } });
  mesh.addSwitch(55, { properties: { 0x05: 25, 0x06: 63 } });
  details.start();
  details.onRadioUp();
  await until(() => existsSync(join(dir, DETAILS_FILE)) && state().switches.every((e) => e.read));
  assert.equal(state().switches[0].values.led, 80);
  sw.properties![0x07] = 300;
  await details.refresh();
  assert.equal(state().switches[0].values.led, 300);
  // A switch that drops one answer keeps its last reading, without an error
  mesh.isUp = true;
  sw.properties = {};
  await details.refresh();
  assert.equal(state().switches[0].values.led, 300);
  assert.equal(state().switches[0].error, undefined);
  details.stop();
});

test('details: a request reads everything again; what fails is told, and the last reading kept', async () => {
  const { mesh, details, state, send } = setup('fail');
  mesh.addSwitch(52, { properties: { 0x05: 36, 0x06: 76 } });
  details.start();
  const result = await send();
  details.stop();
  assert.equal(result.ok, false);
  assert.match(result.message, /1 of 1 panels didn't answer/);
  assert.match(result.message, /1 of 2 switches didn't answer/);
  assert.equal(state().panels[0].error, 'the panel did not answer');
  assert.equal(state().switches[0].values.motionHigh, 76);
  assert.equal(state().switches[1].error, "didn't answer");
});

test('routes: the details as the plugin wrote them, or none yet; a read request is written privately, one at a time', () => {
  const storagePath = mkdtempSync(join(tmpdir(), 'hb-details-'));
  const r = new SetupRoutes({ storagePath, versions: () => ({ plugin: '9.9.9', ui: '5.0.0' }) } as unknown as Deps);
  assert.deepEqual(r.details(), { ok: true, message: '', state: null });
  const dir = join(storagePath, LIMITS_FOLDER);
  mkdirSync(dir, { recursive: true });
  const state = { updated: '2026-11-30T17:00:00.000Z', panels: [], switches: [] };
  writeFileSync(join(dir, DETAILS_FILE), JSON.stringify(state));
  assert.deepEqual(r.details().state, { ...state, pluginVersion: '9.9.9' }, 'the page also gets this plugin\'s version, to compare with each panel\'s agent');
  const first = r.detailsRequest();
  assert.equal(first.ok, true);
  const file = join(dir, DETAILS_REQUEST_FILE);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const body = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  assert.deepEqual([body.id, body.action], [first.id, 'read']);
  assert.equal(r.detailsRequest().ok, false);
  rmSync(file);
  assert.equal(r.detailsRequest({ action: 'panels' }).ok, true);
  assert.equal((JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>).action, 'panels');
  // A person's full read replaces the page's own quick refresh that is still waiting, but not the other way round or another full read.
  assert.equal(r.detailsRequest({ action: 'panels' }).ok, false);
  assert.equal(r.detailsRequest().ok, true);
  assert.equal((JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>).action, 'read');
  assert.equal(r.detailsRequest().ok, false);
  rmSync(file);
  assert.equal(r.detailsRequest({ action: 'anything else' } as never).ok, true);
  assert.equal((JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>).action, 'read', 'anything but "panels" is the full read');
});

test("details: the page's panels-only request reads the panels at once, not the switches, and leaves the last answer alone", async () => {
  const { mesh, details, dir, state, asked } = setup();
  mesh.addSwitch(52, { properties: { 0x05: 36 } });
  details.start(); // no radio-up: the switches are not read
  writeFileSync(join(dir, DETAILS_REQUEST_FILE), JSON.stringify({ id: 'p1', at: Date.now(), action: 'panels' }));
  await until(() => existsSync(join(dir, DETAILS_FILE)) && state().panels.length === 1);
  details.stop();
  assert.deepEqual(state().panels[0].details, PANEL);
  assert.equal(state().result, undefined, 'a quiet refresh leaves no answer for a read someone is waiting for');
  assert.deepEqual(asked, [], 'no switch was read');
  assert.equal(existsSync(join(dir, DETAILS_REQUEST_FILE)), false);
});

test('details: a request that arrives while a read is running is taken and answered, not dropped', async () => {
  const { mesh, details, send, state } = setup();
  mesh.addSwitch(52, { properties: { 0x05: 36 } });
  mesh.addSwitch(55, { properties: { 0x05: 25 } });
  details.start();
  details.onRadioUp(); // starts a switch read shortly
  await wait(30);
  const result = await send();
  details.stop();
  assert.equal(typeof result.ok, 'boolean');
  assert.equal(state().result?.id !== undefined, true);
});

test('request file: a link or an oversize file is removed, never read', async () => {
  const { dir } = setup();
  const file = join(dir, DETAILS_REQUEST_FILE);
  const target = join(dir, 'elsewhere.json');
  writeFileSync(target, JSON.stringify({ id: 'x', at: Date.now(), action: 'read' }));
  symlinkSync(target, file);
  assert.equal(takeRequestText(file), null);
  assert.equal(existsSync(file), false, 'the link was removed');
  assert.equal(existsSync(target), true, 'what it pointed at is untouched');
  writeFileSync(file, 'x'.repeat(5000));
  assert.equal(takeRequestText(file), null);
  assert.equal(existsSync(file), false);
  writeFileSync(file, '{"a":1}');
  assert.equal(takeRequestText(file), '{"a":1}');
});

test('details: a panels-only refresh that read the same values does not rewrite the file', async () => {
  const { details, dir } = setup();
  details.start();
  const ask = (id: string) => writeFileSync(join(dir, DETAILS_REQUEST_FILE), JSON.stringify({ id, at: Date.now(), action: 'panels' }));
  ask('q1');
  await until(() => existsSync(join(dir, DETAILS_FILE)) && !existsSync(join(dir, DETAILS_REQUEST_FILE)));
  await new Promise((r) => setTimeout(r, 100));
  const first = statSync(join(dir, DETAILS_FILE)).mtimeMs;
  await new Promise((r) => setTimeout(r, 30));
  ask('q2');
  await until(() => !existsSync(join(dir, DETAILS_REQUEST_FILE)));
  await new Promise((r) => setTimeout(r, 150));
  details.stop();
  assert.equal(statSync(join(dir, DETAILS_FILE)).mtimeMs, first, 'nothing changed, nothing written');
});

test("details: a panel's live motion is kept (now, since, last) and written to the file, at most every few seconds", async () => {
  let t = Date.parse('2026-12-20T10:00:00.000Z');
  const { details, dir, state } = setup();
  const timed = new DeviceDetails({ dir, panels: () => [{ name: 'Hall', client: { isUp: true, details: async () => PANEL } }], switches: [], client: null, isUp: () => false, log: { info() {}, warn() {}, debug() {} }, now: () => t, panelDelayMs: 10 });
  void details;
  timed.onPanelMotion('Hall', true); // before the first read: kept, and put in by the read
  timed.start();
  timed.onPanelUp();
  await until(() => existsSync(join(dir, DETAILS_FILE)) && state().panels.length === 1);
  assert.deepEqual(state().panels[0].motion, { now: true, since: '2026-12-20T10:00:00.000Z', last: '2026-12-20T10:00:00.000Z', level: null, levelAt: null });
  t += 30_000;
  timed.onPanelMotion('Hall', false);
  t += 60_000;
  timed.onPanelMotion('Hall', null); // the panel went away: no answer, but the last motion stays known
  await until(() => state().panels[0].motion?.now === null, 7000);
  assert.deepEqual(state().panels[0].motion, { now: null, since: '2026-12-20T10:01:30.000Z', last: '2026-12-20T10:00:30.000Z', level: null, levelAt: null });
  timed.stop();
});

test("details: a panel's live motion level is kept with when it arrived, beside its motion, and cleared when the panel goes or the plugin stops", async () => {
  let t = Date.parse('2026-12-20T10:00:00.000Z');
  const { dir, state } = setup();
  const d = new DeviceDetails({ dir, panels: () => [{ name: 'Hall', client: { isUp: true, details: async () => PANEL } }], switches: [], client: null, isUp: () => false, log: { info() {}, warn() {}, debug() {} }, now: () => t, panelDelayMs: 10 });
  d.onPanelLevel('Hall', 60); // before the first read: kept, and put in by the read
  d.start();
  d.onPanelUp();
  await until(() => existsSync(join(dir, DETAILS_FILE)) && state().panels.length === 1);
  assert.deepEqual(state().panels[0].motion, { now: null, since: null, last: null, level: 60, levelAt: '2026-12-20T10:00:00.000Z' });
  t += 2000;
  d.onPanelMotion('Hall', true);
  t += 1000;
  d.onPanelLevel('Hall', 89);
  d.onPanelLevel('Hall', 89); // the same again changes nothing (not even its time)
  await until(() => state().panels[0].motion?.level === 89, 7000);
  assert.deepEqual(state().panels[0].motion, { now: true, since: '2026-12-20T10:00:02.000Z', last: '2026-12-20T10:00:02.000Z', level: 89, levelAt: '2026-12-20T10:00:03.000Z' });
  d.stop();
  assert.deepEqual([state().panels[0].motion?.now, state().panels[0].motion?.level, state().panels[0].motion?.levelAt], [null, null, null], 'a clean stop leaves no level behind');
});

test("details: a motion push that comes while another panel is being read is not lost, and a clean stop clears 'now'", async () => {
  let t = Date.parse('2026-12-20T10:00:00.000Z');
  const { dir, state } = setup();
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const panels = [
    { name: 'A', client: { isUp: true, details: async () => PANEL } },
    { name: 'B', client: { isUp: true, details: async () => { await gate; return PANEL; } } },
  ];
  const d = new DeviceDetails({ dir, panels: () => panels, switches: [], client: null, isUp: () => false, log: { info() {}, warn() {}, debug() {} }, now: () => t, panelDelayMs: 10 });
  d.onPanelMotion('A', true);
  d.start();
  d.onPanelUp();
  await wait(100); // A is read, B is waiting
  t += 5000;
  d.onPanelMotion('A', false);
  release();
  await until(() => existsSync(join(dir, DETAILS_FILE)) && state().panels.length === 2);
  assert.equal(state().panels[0].motion?.now, false, 'the push during the read shows');
  d.onPanelMotion('B', true);
  d.stop();
  const b = state().panels.find((p) => p.name === 'B')!;
  assert.equal(b.motion?.now, null, 'a clean stop leaves no "yes" behind');
});

test("details: a first 'no motion' is not a motion, and a clean stop before any panel was read keeps the old file", async () => {
  const { dir, state } = setup();
  const a = new DeviceDetails({ dir, panels: () => [], switches: [], client: null, isUp: () => false, log: { info() {}, warn() {}, debug() {} }, now: () => Date.parse('2026-12-20T10:00:00.000Z'), panelDelayMs: 10 });
  a.onPanelMotion('Hall', false);
  a.onPanelMotion('Hall', null);
  a.onPanelMotion('Hall', false); // after a reconnect
  const p = (a as unknown as { motionOf(n: string): { last: string | null } | null }).motionOf('Hall');
  assert.equal(p?.last, null, 'no motion seen yet');
  writeFileSync(join(dir, DETAILS_FILE), JSON.stringify({ updated: 'x', panels: [{ name: 'Old' }], switches: [] }));
  a.stop();
  assert.equal((state() as { panels: unknown[] }).panels.length, 1, 'the previous panels are not wiped');
});

test("details: a panel's firmware is kept with its reading, and a change of its software (also since the last run) is logged once", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'details-')), LIMITS_FOLDER);
  mkdirSync(dir, { recursive: true });
  // the last run's file: the panel was on v26.11.18.1
  writeFileSync(join(dir, DETAILS_FILE), JSON.stringify({ updated: '', switches: [], panels: [{ name: 'Hall', read: null, firmware: { software: 'v26.11.18.1', since: null, parts: [], switches: [] } }] }));
  let release = 'v26.12.02.1';
  const panel = () => ({ ...PANEL, panelAll: [{ device: 'own', id: 'hardware_peripheral', name: '', vars: [{ k: 'current_release_tag', v: release, s: false }] }] });
  const said: string[] = [];
  const log = { debug: () => undefined, warn: (m: string) => void said.push(m), info: (m: string) => void said.push(m), error: () => undefined } as unknown as Logging;
  const details = new DeviceDetails({
    dir, log, switches: [], client: null, isUp: () => false, pollMs: 10, panelDelayMs: 10,
    panels: () => [{ name: 'Hall', client: { isUp: true, details: async () => panel() } }],
  });
  const state = (): DetailsState => JSON.parse(readFileSync(join(dir, DETAILS_FILE), 'utf8')) as DetailsState;
  details.start();
  details.onPanelUp();
  await until(() => state().panels[0]?.firmware?.software === 'v26.12.02.1');
  assert.deepEqual(said, ['Hall: its software changed from v26.11.18.1 to v26.12.02.1 (an update from Brilliant). If its agent stops answering, install it again on the Setup tab.']);
  // read again, same release: nothing more; then a new one: said again
  details.onPanelUp();
  await wait(60);
  assert.equal(said.length, 1);
  release = 'v27.01.05.1';
  details.onPanelUp();
  await until(() => state().panels[0]?.firmware?.software === 'v27.01.05.1');
  assert.equal(said.length, 2);
  assert.match(said[1] as string, /from v26\.12\.02\.1 to v27\.01\.05\.1/);
  details.stop();
});
