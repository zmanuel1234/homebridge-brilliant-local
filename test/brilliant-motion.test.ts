// What the panels say about Brilliant's own motion lighting, matched to the plugin's lights.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { brilliantMotionFor, brilliantRecordsOf } from '../src/rules/brilliant.js';
import { parsePanelDetails } from '../src/panels/client.js';
import { MotionRulesRunner, type RulesLink } from '../src/rules/runner.js';
import { parseMotionRules } from '../src/rules/settings.js';

// Shaped after one real panel's answer (names changed): the record is stored under the switch whose
// sensor it is, for a light that a (hosting) switch carries; some records are the app's stored default.
const rec = (switchName: string, light: string, host: string, on: boolean, seconds = 600, extra: object = {}) => ({ switch: switchName, light, host, on, off: on, seconds, limited: false, ...extra });
const records = [
  rec('Hall Switch', 'Hall Light', 'Hall Switch', true, 300),
  rec('Entry Switch', 'Porch Light', 'Porch Switch', true, 600),
  rec('Porch Switch', 'Porch Light', 'Porch Switch', false),
  rec('Stairs Upper Switch', 'Stairs Chandelier', 'Stairs Lower Switch', true, 300, { limited: true }),
  rec('Stairs Lower Switch', 'Stairs Chandelier', 'Stairs Lower Switch', false),
  rec('Landing', 'Landing Light', 'Landing', false),
];
const devices = [
  { address: 1, brilliant: 'Hall Switch' },
  { address: 2, brilliant: ' porch  switch ' },
  { address: 3, brilliant: 'Stairs Lower Switch' },
  { address: 4, brilliant: 'Landing' },
  { address: 5, brilliant: 'Porch' }, // no record on any panel
  { address: 6, brilliant: null },
  { address: 7, brilliant: 'Entry Switch' }, // a companion: it holds a record, but hosts no light
];

test('brilliant motion: matched by the switch that hosts the light; active only when motion turns it on or off; default records are off', () => {
  const m = brilliantMotionFor([{ details: { lightMotion: records } }], devices);
  assert.deepEqual(m.get(1), { active: true, on: true, off: true, seconds: 300, limited: false, windows: [] });
  assert.deepEqual(m.get(2), { active: true, on: true, off: true, seconds: 600, limited: false, windows: [] }, 'the light on Porch Switch is switched by the Entry Switch sensor');
  assert.deepEqual(m.get(3), { active: true, on: true, off: true, seconds: 300, limited: true, windows: [] });
  assert.deepEqual(m.get(4), { active: false, on: false, off: false, seconds: null, limited: false, windows: [] });
});

test('brilliant motion: no record, no name, an unclear name or an older panel helper is unknown, never "off"', () => {
  const m = brilliantMotionFor([{ details: { lightMotion: records } }], devices);
  assert.equal(m.has(5), false);
  assert.equal(m.has(6), false);
  assert.equal(m.has(7), false, 'a companion hosts no light');
  assert.equal(brilliantMotionFor([{ details: { lightMotion: null } }, {}], devices).size, 0);
  assert.equal(brilliantMotionFor([], devices).size, 0);
  const twins = brilliantMotionFor([{ details: { lightMotion: records } }], [{ address: 1, brilliant: 'Hall Switch' }, { address: 9, brilliant: 'hall switch' }]);
  assert.equal(twins.size, 0, 'two switches with one name: which is meant is unknown');
  const old = records.map(({ host: _host, ...r }) => r);
  assert.equal(brilliantMotionFor([{ details: { lightMotion: old } }], devices).size, 0, 'records without a host switch (older helper) say nothing');
  const two = brilliantMotionFor([{ details: { lightMotion: [records[2]] } }, { details: { lightMotion: [records[1]] } }], [{ address: 2, brilliant: 'Porch Switch' }]);
  assert.equal(two.get(2)?.active, true, 'any panel saying it is on counts');
});

test('brilliant motion: a record that could not be read makes it unknown unless another says ON; one with no host makes every light unknown', () => {
  const bad = rec('Entry Switch', 'Porch Light', 'Porch Switch', false, 0, { seconds: null, unreadable: true });
  const dflt = records[2];
  const dev = [{ address: 2, brilliant: 'Porch Switch' }];
  assert.equal(brilliantMotionFor([{ details: { lightMotion: [dflt, bad] } }], dev).has(2), false, 'default + unreadable: unknown');
  assert.equal(brilliantMotionFor([{ details: { lightMotion: [dflt] } }], dev).get(2)?.active, false, 'default alone: off');
  assert.equal(brilliantMotionFor([{ details: { lightMotion: [bad, records[1]] } }], dev).get(2)?.active, true, 'a readable ON record still counts');
  assert.equal(brilliantMotionFor([{ details: { lightMotion: [dflt, { ...bad, host: '' }] } }], dev).size, 0, 'nothing says which light the unreadable one is for');
  const two = brilliantMotionFor([{ details: { lightMotion: [{ ...records[1], seconds: 900 }, { ...records[1], seconds: 300 }] } }], dev);
  assert.equal(two.get(2)?.seconds, 300, 'the shortest of the active timeouts');
});

test('brilliant motion: one panel unable to place a record makes every light unknown, whatever another panel says', () => {
  const lost = rec('Entry Switch', '(a light this panel does not list)', '', false, 0, { seconds: null, unreadable: true });
  const m = brilliantMotionFor([{ details: { lightMotion: [lost] } }, { details: { lightMotion: records } }], devices);
  assert.equal(m.size, 0);
});

test('brilliant motion: the panel\'s answer is checked', () => {
  const base = { sensor: { low: 1, high: 2, level: 3 }, temps: { modules: [] } };
  const d = parsePanelDetails({ ...base, lightMotion: [...records, { light: '' }, { light: 'x', on: 'yes', off: true }, 7, null, { light: 'Z', on: true, off: false, seconds: 1e9, limited: 'x' }] });
  assert.equal(d?.lightMotion?.length, records.length + 1);
  assert.deepEqual(d?.lightMotion?.at(-1), { switch: '', light: 'Z', host: '', on: true, off: false, seconds: null, limited: false, window: null });
  assert.equal(parsePanelDetails(base)?.lightMotion, null, 'an older agent: not read');
});

function fakeLink() {
  const client = Object.assign(new EventEmitter(), { setLevel: async () => 0, setOnOff: async () => undefined, getOnOff: async () => true });
  return { client, isUp: true, onHomeChange: undefined, resolved: { lights: [{ address: 1, name: 'Hall' }, { address: 4, name: 'Landing' }], motionSensors: [] }, sensors: [{ address: 1, name: 'Hall motion', brilliant: 'Hall' }] } as unknown as RulesLink;
}

test('runner: warns once when Brilliant\'s own motion lighting is on for a light with a rule, and tells the page what the panels say', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-rules-'));
  const lines: string[] = [];
  const log = { debug: () => undefined, info: () => undefined, warn: (m: string) => void lines.push(m), error: () => undefined, success: () => undefined, log: () => undefined, prefix: '' } as never;
  let known = new Map<number, ReturnType<typeof brilliantMotionFor> extends Map<number, infer V> ? V : never>();
  const settings = parseMotionRules({ enabled: true, rules: [{ light: 'Hall', profiles: [{ sensors: [1] }] }, { light: 'Landing', profiles: [{ sensors: [1] }] }] }, []);
  const runner = new MotionRulesRunner({ link: fakeLink(), settings, log, stateDir: dir, brilliantMotion: () => known });
  runner.start();
  const publish = () => (runner as unknown as { publish(): void }).publish();
  publish();
  assert.equal(lines.filter((l) => /Brilliant's own motion lighting/.test(l)).length, 0, 'nothing known: no claim');
  known = brilliantMotionFor([{ details: { lightMotion: records } }], devices);
  publish();
  publish();
  const warned = lines.filter((l) => /Brilliant's own motion lighting is still on for "Hall"/.test(l));
  assert.equal(warned.length, 1, 'once');
  assert.match(warned[0], /on and off, off after 5 min/);
  assert.equal(lines.some((l) => /"Landing"/.test(l)), false, 'a light where it is off: no warning');
  const state = JSON.parse(readFileSync(join(dir, 'motion-rules.json'), 'utf8')) as { brilliant: Array<{ light: number; active: boolean }> };
  assert.equal(state.brilliant.find((b) => b.light === 1)?.active, true);
  assert.equal(state.brilliant.find((b) => b.light === 4)?.active, false);
  runner.stop();
});

test('brilliant motion: the stored time window is passed on as stored, and checked', () => {
  const w = { days: [0, 1, 2, 3, 4, 5, 6], ranges: [{ start: 64800, end: 25200, startType: 1, endType: 2 }] };
  const m = brilliantMotionFor([{ details: { lightMotion: [{ ...records[3], window: w }] } }], [{ address: 3, brilliant: 'Stairs Lower Switch' }]);
  assert.deepEqual(m.get(3)?.windows, [w]);
  const d = parsePanelDetails({ sensor: { low: 1, high: 2, level: 3 }, temps: { modules: [] }, lightMotion: [{ ...records[3], window: { days: [1, 9, 'x'], ranges: [{ start: 1, end: 1e9, startType: 0, endType: 3 }, 5] } }] });
  assert.deepEqual(d?.lightMotion?.[0].window, { days: [1], ranges: [{ start: 1, end: null, startType: 0, endType: 3 }, { start: null, end: null, startType: null, endType: null }] });
});

test('brilliant motion: every record is listed once, with the switch it is stored under', async () => {
  const { brilliantRecordsOf } = await import('../src/rules/brilliant.js');
  const a = { switch: 'Entrance (Line)', light: 'Hall', on: true, off: true, seconds: 600, limited: false, window: null };
  const out = brilliantRecordsOf([{ details: { lightMotion: [a, { ...a, switch: 'Hall', on: false, off: false }] } }, { details: { lightMotion: [a] } }, {}]);
  assert.equal(out.length, 2, 'the same record on two panels counts once');
  assert.equal(out[0].switch, 'Entrance (Line)');
});

test('runner: the records the panels hold reach the page\'s state file, and a failing source is tolerated', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-rules-'));
  const log = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined, success: () => undefined, log: () => undefined, prefix: '' } as never;
  const settings = parseMotionRules({ enabled: true, rules: [] }, []);
  const good = new MotionRulesRunner({ link: fakeLink(), settings, log, stateDir: dir, brilliantRecords: () => records });
  good.start();
  (good as unknown as { publish(): void }).publish();
  const state = JSON.parse(readFileSync(join(dir, 'motion-rules.json'), 'utf8')) as { records: Array<{ switch: string }> };
  assert.equal(state.records.length, records.length);
  assert.equal(state.records[1].switch, 'Entry Switch');
  good.stop();
  const dir2 = mkdtempSync(join(tmpdir(), 'hb-rules-'));
  const bad = new MotionRulesRunner({ link: fakeLink(), settings, log, stateDir: dir2, brilliantRecords: () => { throw new Error('x'); } });
  bad.start();
  (bad as unknown as { publish(): void }).publish();
  assert.deepEqual((JSON.parse(readFileSync(join(dir2, 'motion-rules.json'), 'utf8')) as { records: unknown[] }).records, []);
  bad.stop();
});

test('brilliant motion: a record under a panel\'s own sensor is named after the panel; a panel\'s own light never matches a mesh light, even by name', () => {
  const own = [
    { switch: '', light: 'Dining Light', host: '', on: true, off: true, seconds: 300, limited: false, window: null, panelSensor: true, panelLight: true },
    { switch: '', light: 'Hall Light', host: 'Hall Switch', on: true, off: true, seconds: 120, limited: false, window: null, panelSensor: true },
  ];
  // The panel is named like a mesh switch: still no mix-up.
  const panels = [{ name: 'Hall Switch', details: { lightMotion: own } }];
  assert.deepEqual(brilliantRecordsOf(panels).map((r) => [r.switch, r.light, r.host]), [['Hall Switch Motion', 'Dining Light', ''], ['Hall Switch Motion', 'Hall Light', 'Hall Switch']]);
  const m = brilliantMotionFor(panels, devices);
  assert.equal(m.get(1)?.seconds, 120, 'only the record for the mesh light counts');
  assert.equal(m.size, 1);
  assert.equal(brilliantMotionFor([{ name: 'Hall Switch', details: { lightMotion: [own[0]] } }], devices).size, 0);
});

test('brilliant motion: an unreadable record of a panel\'s own light does not make the mesh lights unknown, but one for an unknown mesh light does', () => {
  const badOwn = { switch: '', light: '(a light on this panel)', host: '', on: false, off: false, seconds: null, limited: false, window: null, panelSensor: true, panelLight: true, unreadable: true };
  assert.equal(brilliantMotionFor([{ name: 'Living Panel', details: { lightMotion: [badOwn, ...records] } }], devices).get(1)?.active, true);
  const badMesh = { ...badOwn, light: '(a light this panel does not list)', panelLight: undefined };
  assert.equal(brilliantMotionFor([{ name: 'Living Panel', details: { lightMotion: [badMesh, ...records] } }], devices).size, 0);
});

test('brilliant motion: the panel-sensor flag survives the agent\'s answer being checked', () => {
  const d = parsePanelDetails({ sensor: {}, temps: {}, lightMotion: [{ switch: '', light: 'Dining Light', host: '', on: true, off: false, seconds: 60, limited: false, panelSensor: true, panelLight: true }] });
  assert.deepEqual([d?.lightMotion?.[0].panelSensor, d?.lightMotion?.[0].panelLight], [true, true]);
});

test('the agent release in the details is kept only when it looks like a version', () => {
  const base = { sensor: {}, temps: {} };
  assert.equal(parsePanelDetails({ ...base, agent: '0.2.0-beta.67' })?.agent, '0.2.0-beta.67');
  assert.equal(parsePanelDetails({ ...base, agent: 'x; rm -rf /' })?.agent, null);
  assert.equal(parsePanelDetails({ ...base })?.agent, null);
});

test('brilliant motion: a companion named after its light does not make the light ambiguous', () => {
  const hall = [rec('Hallway Ceiling Lights', 'Hallway Ceiling Lights', 'Hallway Ceiling Lights', true, 300)];
  const withCompanion = [
    { address: 50, brilliant: 'Hallway Ceiling Lights', companion: false },
    { address: 52, brilliant: 'Hallway Ceiling Lights', companion: true }, // Brilliant names a companion after the light it forwards to
  ];
  const m = brilliantMotionFor([{ details: { lightMotion: hall } }], withCompanion);
  assert.deepEqual(m.get(50), { active: true, on: true, off: true, seconds: 300, limited: false, windows: [] });
  assert.equal(m.has(52), false, 'the companion hosts no light');
  // Two lights (not companions) with one name are still unclear.
  const twoLights = [{ address: 50, brilliant: 'Same', companion: false }, { address: 51, brilliant: 'Same', companion: false }];
  assert.equal(brilliantMotionFor([{ details: { lightMotion: [rec('Same', 'Same', 'Same', true)] } }], twoLights).size, 0);
});

test('details: the panel\'s own lights with their dim range are read, anything else is dropped', () => {
  const base = { sensor: { low: 1, high: 2, level: 3 }, temps: { modules: [] } };
  const d = parsePanelDetails({ ...base, loads: [
    { id: 'gangbox_peripheral_0', name: 'Dining Wall Lights', dimmable: true, dimMin: 0, dimMax: 1000, dimMinSet: true, dimMaxSet: true },
    { id: 'hardware_peripheral', name: 'x', dimMin: 1 }, { id: 'gangbox_peripheral_1', name: 'B', dimMin: 5000, dimMax: 'x' }, 7, null] });
  assert.deepEqual(d?.loads, [
    { id: 'gangbox_peripheral_0', name: 'Dining Wall Lights', dimmable: true, dimMin: 0, dimMax: 1000, dimMinSet: true, dimMaxSet: true },
    { id: 'gangbox_peripheral_1', name: 'B', dimmable: null, dimMin: null, dimMax: null, dimMinSet: false, dimMaxSet: false },
  ]);
  assert.equal(parsePanelDetails(base)?.loads, null, 'an older agent: not reported');
});
