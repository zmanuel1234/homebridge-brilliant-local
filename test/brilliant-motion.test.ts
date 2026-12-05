// What the panels say about Brilliant's own motion lighting, matched to the plugin's lights.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { brilliantMotionFor } from '../src/rules/brilliant.js';
import { parsePanelDetails } from '../src/panels/client.js';
import { MotionRulesRunner, type RulesLink } from '../src/rules/runner.js';
import { parseMotionRules } from '../src/rules/settings.js';

// Shaped after one real panel's answer (names changed): some records are the app's stored default (both false).
const records = [
  { switch: 'Corridor', light: 'Corridor', on: true, off: true, seconds: 300, limited: false },
  { switch: 'Entrance (Line)', light: 'Hall', on: true, off: true, seconds: 600, limited: false },
  { switch: 'Hall', light: 'Hall', on: false, off: false, seconds: 600, limited: false },
  { switch: 'Chandelier (Line)', light: 'Chandelier', on: true, off: true, seconds: 300, limited: true },
  { switch: 'Chandelier', light: 'Chandelier', on: false, off: false, seconds: 600, limited: false },
  { switch: 'Landing', light: 'Landing', on: false, off: false, seconds: 600, limited: false },
];
const switches = [
  { address: 1, brilliant: 'Corridor' },
  { address: 2, brilliant: ' hall ' },
  { address: 3, brilliant: 'Chandelier' },
  { address: 4, brilliant: 'Landing' },
  { address: 5, brilliant: 'Porch' }, // no record on any panel
  { address: 6, brilliant: null },
];

test('brilliant motion: active only when motion turns it on or off; a light controlled from two switches counts both; default records are off', () => {
  const m = brilliantMotionFor([{ details: { lightMotion: records } }], switches);
  assert.deepEqual(m.get(1), { active: true, on: true, off: true, seconds: 300, limited: false, windows: [] });
  assert.deepEqual(m.get(2), { active: true, on: true, off: true, seconds: 600, limited: false, windows: [] }, 'Hall: the Entrance switch controls it');
  assert.deepEqual(m.get(3), { active: true, on: true, off: true, seconds: 300, limited: true, windows: [] });
  assert.deepEqual(m.get(4), { active: false, on: false, off: false, seconds: null, limited: false, windows: [] });
});

test('brilliant motion: no record, no name or an unclear name is unknown, never "off"', () => {
  const m = brilliantMotionFor([{ details: { lightMotion: records } }], switches);
  assert.equal(m.has(5), false);
  assert.equal(m.has(6), false);
  assert.equal(brilliantMotionFor([{ details: { lightMotion: null } }, {}], switches).size, 0);
  assert.equal(brilliantMotionFor([], switches).size, 0);
  const twins = brilliantMotionFor([{ details: { lightMotion: records } }], [{ address: 1, brilliant: 'Corridor' }, { address: 9, brilliant: 'corridor' }]);
  assert.equal(twins.size, 0, 'two switches with one name: which is meant is unknown');
  const two = brilliantMotionFor([{ details: { lightMotion: [records[2]] } }, { details: { lightMotion: [records[1]] } }], [{ address: 2, brilliant: 'Hall' }]);
  assert.equal(two.get(2)?.active, true, 'any panel saying it is on counts');
});

test('brilliant motion: a record that could not be read, or a twin name anywhere, makes it unknown, never off', () => {
  const bad = { switch: 'Entrance (Line)', light: 'Hall', on: false, off: false, seconds: null, limited: false, unreadable: true };
  const dflt = { switch: 'Hall', light: 'Hall', on: false, off: false, seconds: 600, limited: false };
  const sw = [{ address: 2, brilliant: 'Hall' }];
  assert.equal(brilliantMotionFor([{ details: { lightMotion: [dflt, bad] } }], sw).has(2), false, 'default + unreadable: unknown');
  assert.equal(brilliantMotionFor([{ details: { lightMotion: [dflt] } }], sw).get(2)?.active, false, 'default alone: off');
  assert.equal(brilliantMotionFor([{ details: { lightMotion: [bad, { ...dflt, on: true, off: true }] } }], sw).get(2)?.active, true, 'a readable ON record still counts');
  assert.equal(brilliantMotionFor([{ details: { lightMotion: [dflt] } }], sw, ['Hall', 'hall ']).has(2), false, 'a hidden twin with the same name');
  const two = brilliantMotionFor([{ details: { lightMotion: [{ ...dflt, on: true, seconds: 900 }, { ...dflt, on: true, seconds: 300 }] } }], sw);
  assert.equal(two.get(2)?.seconds, 300, 'the shortest of the active timeouts');
});

test('brilliant motion: the panel\'s answer is checked', () => {
  const base = { sensor: { low: 1, high: 2, level: 3 }, temps: { modules: [] } };
  const d = parsePanelDetails({ ...base, lightMotion: [...records, { light: '' }, { light: 'x', on: 'yes', off: true }, 7, null, { light: 'Z', on: true, off: false, seconds: 1e9, limited: 'x' }] });
  assert.equal(d?.lightMotion?.length, records.length + 1);
  assert.deepEqual(d?.lightMotion?.at(-1), { switch: '', light: 'Z', on: true, off: false, seconds: null, limited: false, window: null });
  assert.equal(parsePanelDetails(base)?.lightMotion, null, 'an older agent: not read');
});

function fakeLink() {
  const client = Object.assign(new EventEmitter(), { setLevel: async () => 0, setOnOff: async () => undefined, getOnOff: async () => true });
  return { client, isUp: true, onHomeChange: undefined, resolved: { lights: [{ address: 1, name: 'Corridor' }, { address: 4, name: 'Landing' }], motionSensors: [] }, sensors: [{ address: 1, name: 'Corridor motion', brilliant: 'Corridor' }] } as unknown as RulesLink;
}

test('runner: warns once when Brilliant\'s own motion lighting is on for a light with a rule, and tells the page what the panels say', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-rules-'));
  const lines: string[] = [];
  const log = { debug: () => undefined, info: () => undefined, warn: (m: string) => void lines.push(m), error: () => undefined, success: () => undefined, log: () => undefined, prefix: '' } as never;
  let known = new Map<number, ReturnType<typeof brilliantMotionFor> extends Map<number, infer V> ? V : never>();
  const settings = parseMotionRules({ enabled: true, rules: [{ light: 'Corridor', profiles: [{ sensors: [1] }] }, { light: 'Landing', profiles: [{ sensors: [1] }] }] }, []);
  const runner = new MotionRulesRunner({ link: fakeLink(), settings, log, stateDir: dir, brilliantMotion: () => known });
  runner.start();
  const publish = () => (runner as unknown as { publish(): void }).publish();
  publish();
  assert.equal(lines.filter((l) => /Brilliant's own motion lighting/.test(l)).length, 0, 'nothing known: no claim');
  known = brilliantMotionFor([{ details: { lightMotion: records } }], switches);
  publish();
  publish();
  const warned = lines.filter((l) => /Brilliant's own motion lighting is still on for "Corridor"/.test(l));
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
  const m = brilliantMotionFor([{ details: { lightMotion: [{ ...records[3], window: w }] } }], [{ address: 3, brilliant: 'Chandelier' }]);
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
  assert.equal(state.records[1].switch, 'Entrance (Line)');
  good.stop();
  const dir2 = mkdtempSync(join(tmpdir(), 'hb-rules-'));
  const bad = new MotionRulesRunner({ link: fakeLink(), settings, log, stateDir: dir2, brilliantRecords: () => { throw new Error('x'); } });
  bad.start();
  (bad as unknown as { publish(): void }).publish();
  assert.deepEqual((JSON.parse(readFileSync(join(dir2, 'motion-rules.json'), 'utf8')) as { records: unknown[] }).records, []);
  bad.stop();
});
