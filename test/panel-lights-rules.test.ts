// A panel's own wired light in a motion rule: switched through the panel, and fed by the panel's reports.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { parseMotionRules, type MotionRulesSettings } from '../src/rules/settings.js';
import { MotionRulesRunner, type RulesLink } from '../src/rules/runner.js';

const sensors = [{ address: 7, name: 'Entrance motion', brilliant: null }];
const logger = () => {
  const lines: string[] = [];
  const push = (m: string) => void lines.push(m);
  return { lines, log: { debug: push, info: push, warn: push, error: push, success: push, log: push, prefix: '' } as never };
};
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const link = () => Object.assign({ client: Object.assign(new EventEmitter(), { setLevel: async () => 0, setOnOff: async () => undefined, getOnOff: async () => true }), isUp: false, onHomeChange: undefined, homeLevelListeners: new Set(), resolved: { lights: [], motionSensors: [] }, sensors }) as unknown as RulesLink & { client: EventEmitter };
const settings = (extra: Record<string, unknown> = {}, holdMinutes = 5): MotionRulesSettings =>
  parseMotionRules({ enabled: true, rules: [{ light: 'Office Ceiling', holdMinutes, ...extra, profiles: [{ name: 'Day', sensors: [7], when: 'always', brightness: 80 }] }] }, []);

function setup(extra: Record<string, unknown> = {}, o: { dimmable?: boolean; present?: boolean; hold?: number; on?: boolean | null } = {}) {
  const sent: Array<{ id: string; change: { on?: boolean; level?: number } }> = [];
  let present = o.present ?? true;
  let now = 1_000_000;
  const l = link();
  const runner = new MotionRulesRunner({
    link: l,
    settings: settings(extra, o.hold),
    log: logger().log,
    tickMs: 5,
    now: () => now,
    panelLights: () => (present ? [{ id: 'p1/load1', name: 'Office Ceiling', dimmable: o.dimmable ?? true, max: 1000, level: 321, on: o.on ?? null }] : []),
    panelSet: async (id, change) => void sent.push({ id, change }),
  });
  runner.start();
  return { runner, sent, l, setPresent: (v: boolean) => (present = v), advance: (ms: number) => (now += ms) };
}

test('panel light: motion switches it on at the profile brightness, in the panel\'s units', async () => {
  const t = setup();
  t.runner.onPanelLight('p1/load1', false, 321);
  t.l.client.emit('motion', 7, true);
  await settle();
  assert.deepEqual(t.sent, [{ id: 'p1/load1', change: { on: true, level: 800 } }]);
  t.runner.stop();
});

test('panel light: a light that can\'t dim is only switched on', async () => {
  const t = setup({}, { dimmable: false });
  t.runner.onPanelLight('p1/load1', false, null);
  t.l.client.emit('motion', 7, true);
  await settle();
  assert.deepEqual(t.sent, [{ id: 'p1/load1', change: { on: true } }]);
  t.runner.stop();
});

test('panel light: switched off after the quiet time', async () => {
  const t = setup({}, { hold: 0.5 });
  t.runner.onPanelLight('p1/load1', false, 321);
  t.l.client.emit('motion', 7, true);
  await settle();
  t.runner.onPanelLight('p1/load1', true, 800); // the panel's report of what the rules did
  t.advance(60_000);
  await settle();
  assert.deepEqual(t.sent.slice(1), [{ id: 'p1/load1', change: { on: false } }]);
  t.runner.stop();
});

test('panel light: a hand switch-on at the stored level is corrected from the report, without a read', async () => {
  const t = setup({ handOnFollowsProfile: true });
  t.runner.onPanelLight('p1/load1', false, 321);
  t.runner.onPanelLight('p1/load1', true, 321);
  await settle();
  assert.deepEqual(t.sent, [{ id: 'p1/load1', change: { on: true, level: 800 } }]);
  t.runner.stop();
});

test('panel light: a level chosen with Home\'s slider is left alone; a light first found on is too', async () => {
  const t = setup({ handOnFollowsProfile: true });
  t.runner.onPanelLight('p1/load1', true, 321); // found on
  await settle();
  t.runner.onPanelLight('p1/load1', false, 321);
  t.runner.noteHomeLevelPanel('p1/load1');
  t.runner.onPanelLight('p1/load1', true, 321);
  await settle();
  assert.deepEqual(t.sent, []);
  t.runner.stop();
});

test('panel light: a rule for a light the panel reports later starts when it appears', async () => {
  const t = setup({}, { present: false });
  t.l.client.emit('motion', 7, true);
  await settle();
  assert.deepEqual(t.runner.status(), []);
  t.setPresent(true);
  t.runner.refreshPanelLights();
  assert.deepEqual(t.runner.status().map((s) => s.name), ['Office Ceiling']);
  t.runner.onPanelLight('p1/load1', false, 321);
  t.l.client.emit('motion', 7, true);
  await settle();
  assert.equal(t.sent.length, 1);
  t.runner.stop();
});

test('panel light: a command that fails is not a crash', async () => {
  const l = link();
  const lg = logger();
  const runner = new MotionRulesRunner({ link: l, settings: settings(), log: lg.log, tickMs: 5, retryPausesMs: [1], panelLights: () => [{ id: 'p1/load1', name: 'Office Ceiling', dimmable: true, max: 1000, level: null, on: null }], panelSet: async () => { throw new Error('the panel did not answer'); } });
  runner.start();
  runner.onPanelLight('p1/load1', false, null);
  l.client.emit('motion', 7, true);
  await settle(80);
  assert.ok(lg.lines.some((x) => /panel did not answer/.test(x)), lg.lines.join(' / '));
  runner.stop();
});

test('panel light: a rule made after the panel reported the light off still switches it on', async () => {
  const t = setup({}, { present: false, on: false });
  t.setPresent(true);
  t.runner.refreshPanelLights(); // the panel had already said "off": no new report will come
  t.l.client.emit('motion', 7, true);
  await settle();
  assert.equal(t.sent.length, 1);
  t.runner.stop();
});

test('panel light: a non-dimmable light is not sent a level by the hand-on correction', async () => {
  const t = setup({ handOnFollowsProfile: true }, { dimmable: false });
  t.runner.onPanelLight('p1/load1', false, null);
  t.runner.onPanelLight('p1/load1', true, null);
  await settle();
  assert.deepEqual(t.sent, []);
  t.runner.stop();
});

test('panel light: stand-in addresses of sensors and lights never meet', async () => {
  const l = link();
  const lg = logger();
  const runner = new MotionRulesRunner({
    link: l,
    settings: parseMotionRules({ enabled: true, rules: [{ light: 'Office Ceiling', profiles: [{ name: 'P', sensors: ['Office Panel Motion'], when: 'always', brightness: 50 }] }] }, []),
    log: lg.log,
    tickMs: 1000,
    panelSensors: () => [{ id: 'panel1', name: 'Office Panel Motion' }],
    panelLights: () => [{ id: 'p1/load1', name: 'Office Ceiling', dimmable: true, max: 1000, level: 321, on: false }],
    panelSet: async () => undefined,
  });
  runner.start();
  assert.deepEqual(runner.status().map((s) => s.name), ['Office Ceiling']);
  assert.ok(!lg.lines.some((x) => /isn't|more than one/.test(x)), lg.lines.join(' / '));
  runner.stop();
});
