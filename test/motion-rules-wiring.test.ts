// Motion rules settings, and the runner with a fake mesh link.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { parseMotionRules, resolveRules, NO_RULES } from '../src/rules/settings.js';
import { MotionRulesRunner, type RulesLink } from '../src/rules/runner.js';
import { parseSettings } from '../src/config.js';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = {
  lights: [
    { address: 5, name: 'Hallway' },
    { address: 6, name: 'Stairs' },
  ],
  sensors: [
    { address: 5, name: 'Hallway motion', brilliant: 'Hall' },
    { address: 7, name: 'Entrance motion', brilliant: null },
  ],
};

test('settings: nothing configured means nothing runs', () => {
  const errors: string[] = [];
  assert.equal(parseMotionRules(undefined, errors), NO_RULES);
  assert.equal(parseSettings({}).settings.motionRules.enabled, false);
  assert.deepEqual(errors, []);
});

test('settings: a good rule is read, blank rows are skipped, mistakes are reported not thrown', () => {
  const errors: string[] = [];
  const s = parseMotionRules(
    {
      enabled: true,
      rules: [
        {},
        { light: 'Hallway', holdMinutes: 2, profiles: [{ sensors: ['Entrance motion', '5'], when: 'sun', brightness: 40 }] },
        { light: 'Stairs', mode: 'sideways', holdMinutes: 9000, profiles: [{ sensors: [], when: 'always' }] },
        { light: 'Stairs', profiles: [{ sensors: ['x'], when: 'clock', from: '7pm', to: '06:00' }] },
      ],
    },
    errors,
  );
  assert.equal(s.enabled, true);
  assert.equal(s.rules.length, 1);
  assert.equal(s.rules[0].holdMinutes, 2);
  assert.equal(s.rules[0].profiles[0].brightness, 40);
  assert.ok(errors.length >= 3, errors.join('; '));
});

test('settings: latitude and longitude only count together', () => {
  const errors: string[] = [];
  const s = parseMotionRules({ enabled: true, latitude: 40 }, errors);
  assert.equal(s.latitude, null);
  assert.equal(errors.length, 1);
  assert.deepEqual(
    [parseMotionRules({ latitude: 40, longitude: -74 }, []).latitude, parseMotionRules({ latitude: 40, longitude: -74 }, []).longitude],
    [40, -74],
  );
});

test('resolve: names (any capitals) and addresses find lights and sensors; unknown or doubled ones are left out with a reason', () => {
  const errors: string[] = [];
  const settings = parseMotionRules(
    {
      enabled: true,
      rules: [
        { light: 'hallway', profiles: [{ sensors: ['ENTRANCE MOTION', 5, 'nobody'], when: 'always' }] },
        { light: 'Hallway', profiles: [{ sensors: [7], when: 'always' }] },
        { light: 'Garage', profiles: [{ sensors: [7], when: 'always' }] },
      ],
    },
    errors,
  );
  const { rules, problems } = resolveRules(settings, dir);
  assert.equal(rules.length, 1);
  assert.deepEqual(rules[0].profiles[0].sensors, [7, 5]);
  assert.equal(problems.length, 3, problems.join('; '));
});

test('settings: "preview" is read from a rule and carried to the resolved rule; anything but true means live', () => {
  const errors: string[] = [];
  const settings = parseMotionRules(
    {
      enabled: true,
      rules: [
        { light: 'Hallway', preview: true, profiles: [{ sensors: [7], when: 'always' }] },
        { light: 'Garage', preview: 'yes', profiles: [{ sensors: [7], when: 'always' }] },
      ],
    },
    errors,
  );
  assert.deepEqual(settings.rules.map((r) => r.preview), [true, false]);
  assert.equal(resolveRules(settings, dir).rules[0].preview, true);
});

function fakeLink() {
  const client = Object.assign(new EventEmitter(), {
    calls: [] as string[],
    setLevel: async function (this: { calls: string[] }, a: number, level: number) {
      this.calls.push(`level ${a} ${level}`);
      return level;
    },
    setOnOff: async function (this: { calls: string[] }, a: number, on: boolean) {
      this.calls.push(`onoff ${a} ${on}`);
    },
    getOnOff: async () => true,
  });
  const link = { client, isUp: true, onHomeChange: undefined, resolved: { lights: dir.lights, motionSensors: [] }, sensors: dir.sensors } as unknown as RulesLink & { client: typeof client };
  return link;
}
const logger = () => {
  const lines: string[] = [];
  const push = (m: string) => void lines.push(m);
  return { lines, log: { debug: push, info: push, warn: push, error: push, success: push, log: push, prefix: '' } as never };
};

test('runner: off unless enabled; with a rule, motion switches the light on and stop() disconnects it', async () => {
  const off = fakeLink();
  const a = logger();
  new MotionRulesRunner({ link: off, settings: NO_RULES, log: a.log }).start();
  assert.equal(off.client.listenerCount('motion'), 0);

  const link = fakeLink();
  const b = logger();
  const settings = parseMotionRules({ enabled: true, rules: [{ light: 'Hallway', profiles: [{ sensors: [5], when: 'always', brightness: 50 }] }] }, []);
  const runner = new MotionRulesRunner({ link, settings, log: b.log, tickMs: 5 });
  runner.start();
  assert.equal(link.client.listenerCount('motion'), 1);
  link.client.emit('onoff', 5, false);
  link.client.emit('motion', 5, true);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(link.client.calls.length > 0, b.lines.join(' / '));
  assert.match(link.client.calls[0], /^level 5 /);
  assert.ok(b.lines.some((l) => /own motion lighting should be off/.test(l)));
  runner.stop();
  assert.equal(link.client.listenerCount('motion'), 0);
  assert.equal(link.client.listenerCount('onoff'), 0);
});

test('runner: with the radio down nothing is sent, and the failure is not thrown', async () => {
  const link = fakeLink();
  (link as { isUp: boolean }).isUp = false;
  const settings = parseMotionRules({ enabled: true, rules: [{ light: 'Hallway', profiles: [{ sensors: [5], when: 'always' }] }] }, []);
  const runner = new MotionRulesRunner({ link, settings, log: logger().log, tickMs: 5, retryPausesMs: [1, 1] });
  runner.start();
  link.client.emit('onoff', 5, false);
  link.client.emit('motion', 5, true);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(link.client.calls, []);
  runner.stop();
});

test('settings: a cleared form field means its default, not a mistake', () => {
  const errors: string[] = [];
  const s = parseMotionRules({ enabled: true, rules: [{ light: 'Hallway', mode: '', holdMinutes: null, profiles: [{ sensors: ['5'], when: '', brightness: '' }] }] }, errors);
  assert.deepEqual(errors, []);
  assert.equal(s.rules[0].profiles[0].when, 'always');
  assert.equal(s.rules[0].profiles[0].brightness, 100);
  assert.equal(s.rules[0].mode, 'auto');
});

test('runner: publishes the lights, sensors and what each rule did for the Rules tab, even while the rules are off, and never a place', async () => {
  const dirOff = mkdtempSync(join(tmpdir(), 'hb-rules-'));
  const off = new MotionRulesRunner({ link: fakeLink(), settings: NO_RULES, log: logger().log, stateDir: dirOff });
  off.start();
  const offState = JSON.parse(readFileSync(join(dirOff, 'motion-rules.json'), 'utf8')) as { enabled: boolean; lights: unknown[]; sensors: unknown[] };
  assert.equal(offState.enabled, false);
  assert.equal(offState.lights.length, 2);
  assert.equal(offState.sensors.length, 2);
  off.stop();

  const dir = mkdtempSync(join(tmpdir(), 'hb-rules-'));
  const link = fakeLink();
  const settings = parseMotionRules({ enabled: true, latitude: 12.3456, longitude: 65.4321, rules: [{ light: 'Hallway', profiles: [{ sensors: [5], when: 'sun' }] }, { light: 'Nowhere', profiles: [{ sensors: [5] }] }] }, []);
  const runner = new MotionRulesRunner({ link, settings, log: logger().log, stateDir: dir, tickMs: 5 });
  runner.start();
  link.client.emit('onoff', 5, false);
  link.client.emit('motion', 5, true);
  await new Promise((r) => setTimeout(r, 40));
  runner.stop();
  const text = readFileSync(join(dir, 'motion-rules.json'), 'utf8');
  const state = JSON.parse(text) as { enabled: boolean; problems: string[]; sun: string; rules: Array<{ name: string }> };
  assert.equal(state.enabled, true);
  assert.equal(state.rules[0].name, 'Hallway');
  assert.equal(state.problems.length, 1);
  assert.match(state.sun, /latitude and longitude/);
  assert.doesNotMatch(text, /12\.3456|65\.4321/, 'the place is never written out');
});

test('runner: the page is told every name a rule may use, and the file is rewritten only when something changed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-rules-'));
  const link = fakeLink();
  let t = Date.parse('2026-12-04T23:00:00Z');
  const runner = new MotionRulesRunner({ link, settings: NO_RULES, log: logger().log, stateDir: dir, now: () => t });
  runner.start();
  const file = join(dir, 'motion-rules.json');
  const first = JSON.parse(readFileSync(file, 'utf8')) as { lights: Array<{ name: string; names: string[] }>; sensors: Array<{ name: string; names: string[] }> };
  assert.deepEqual(first.lights[0].names, ['Hallway', 'Hall']); // its name, and its Brilliant name
  assert.ok(first.sensors.find((s) => s.name === 'Hallway motion')?.names.includes('Hallway'), 'a sensor is also known by its light\'s name');
  const text = readFileSync(file, 'utf8');
  t += 60_000;
  (runner as unknown as { publish(): void }).publish();
  assert.equal(readFileSync(file, 'utf8'), text, 'nothing changed: not rewritten');
  t += 11 * 60_000;
  (runner as unknown as { publish(): void }).publish();
  assert.notEqual(readFileSync(file, 'utf8'), text, 'but now and then, to show the plugin is alive');
  runner.stop();
});

test('runner: a panel\'s own motion sensor can be named in a rule, reaches the engine, and is listed for the Rules tab', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'hb-rules-'));
  const link = fakeLink();
  const b = logger();
  const settings = parseMotionRules({ enabled: true, rules: [{ light: 'Hallway', preview: true, profiles: [{ sensors: ['Bedroom Panel Motion', 'bedroom panel motion'], when: 'always' }] }] }, []);
  const runner = new MotionRulesRunner({ link, settings, log: b.log, stateDir, tickMs: 5, panelSensors: () => [{ id: 'bed', name: 'Bedroom Panel Motion' }] });
  runner.start();
  runner.onPanelMotion('nobody'); // not a panel with a sensor: ignored
  assert.ok(!b.lines.some((l) => /would switch/.test(l)));
  runner.onPanelMotion('bed');
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(b.lines.some((l) => /test mode.*would switch on at 100 %.*motion at Bedroom Panel Motion/.test(l)), b.lines.join(' / '));
  assert.deepEqual(link.client.calls, []);
  const state = JSON.parse(readFileSync(join(stateDir, 'motion-rules.json'), 'utf8')) as { sensors: Array<{ name: string; address: number }>; problems: string[] };
  assert.ok(state.sensors.some((s) => s.name === 'Bedroom Panel Motion' && s.address < 0));
  assert.deepEqual(state.problems, []);
  runner.stop();
});

test('runner: a panel sensor keeps its place when the rules are changed while running, and cannot be named by its stand-in number', async () => {
  const link = fakeLink();
  const b = logger();
  const mk = (sensors: Array<string | number>) => parseMotionRules({ enabled: true, rules: [{ light: 'Hallway', preview: true, profiles: [{ sensors, when: 'always' }] }] }, []);
  const runner = new MotionRulesRunner({ link, settings: mk(['Bedroom Panel Motion']), log: b.log, tickMs: 5, panelSensors: () => [{ id: 'bed', name: 'Bedroom Panel Motion' }] });
  runner.start();
  runner.update(mk(['Bedroom Panel Motion', 5]));
  runner.onPanelMotion('bed');
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(b.lines.some((l) => /would switch on/.test(l)), b.lines.join(' / '));
  runner.update(mk([-1]));
  assert.ok(b.lines.some((l) => /no rule to run/.test(l)), b.lines.join(' / ')); // -1 was not taken for the panel's sensor
  runner.stop();
});

test('rules settings: the stay-off time is read in minutes, an empty box means none, and a wrong value is reported and ignored', () => {
  const errors: string[] = [];
  const mk = (stayOffMinutes: unknown) => parseMotionRules({ enabled: true, rules: [{ light: 'Hallway', stayOffMinutes, profiles: [{ sensors: [5] }] }] }, errors).rules[0];
  assert.equal(mk(2).stayOffMinutes, 2);
  assert.equal(mk('').stayOffMinutes, undefined);
  assert.equal(mk(undefined).stayOffMinutes, undefined);
  assert.equal(errors.length, 0, errors.join(' | '));
  assert.equal(mk(0.1).stayOffMinutes, undefined);
  assert.equal(mk('soon').stayOffMinutes, undefined);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /stayOffMinutes must be from 0\.5 to 720/);
});

test('rules settings: a profile\'s quiet time is read in minutes, and a value outside the limits is reported and falls back to the rule\'s', () => {
  const errors: string[] = [];
  const parsed = parseMotionRules({ enabled: true, rules: [{ light: 'Hallway', holdMinutes: 5, profiles: [{ sensors: [5], holdMinutes: 20 }, { sensors: [6], holdMinutes: 0.1 }, { sensors: [7], holdMinutes: '' }, { sensors: [8] }] }] }, errors);
  assert.equal(errors.length, 1, errors.join(' | '));
  assert.match(errors[0], /holdMinutes must be from 0\.5 to 720/);
  assert.deepEqual(parsed.rules[0].profiles.map((p) => p.holdMinutes), [20, undefined, undefined, undefined]);
});

test('settings: one rule can cover several lights, and a profile can name days of the week', () => {
  const errors: string[] = [];
  const s = parseMotionRules(
    { enabled: true, rules: [{ light: 'Hallway', alsoLights: ['Stairs', 'Nowhere'], profiles: [{ sensors: ['Entrance motion'], days: [6, 0, 6, 9] }] }] },
    errors,
  );
  assert.equal(errors.length, 1, 'day 9 is reported');
  assert.deepEqual(s.rules[0].profiles[0].days, [0, 6]);
  const r = resolveRules(s, dir);
  assert.deepEqual(r.rules.map((x) => x.light), [5, 6]);
  assert.deepEqual(r.rules[1].profiles[0].days, [0, 6]);
  assert.equal(r.problems.length, 1, '"Nowhere" is left out, the rest stays');
  r.rules[0].profiles[0].sensors.push(99);
  assert.deepEqual(r.rules[1].profiles[0].sensors, [7], 'each light has its own copy');
  const all = parseMotionRules({ enabled: true, rules: [{ light: 'Hallway', profiles: [{ sensors: [7], days: [0, 1, 2, 3, 4, 5, 6] }] }] }, []);
  assert.equal(all.rules[0].profiles[0].days, undefined, 'all seven days is every day');
});

test('settings: dim before off is read, checked and carried into the rule', () => {
  const errors: string[] = [];
  const s = parseMotionRules({ enabled: true, rules: [{ light: 'Hallway', dimPercent: 20, profiles: [{ sensors: [7] }] }, { light: 'Stairs', dimPercent: 150, dimSeconds: 1, profiles: [{ sensors: [7] }] }] }, errors);
  assert.equal(errors.length, 1, 'a dim level over 99 is reported and dimming is left out');
  const r = resolveRules(s, dir);
  assert.deepEqual(r.rules[0].dim, { percent: 20, seconds: 30 });
  assert.equal(r.rules[1]?.dim, undefined);
});

test('wiring: the "Test this rule" request is read only when it is fresh, plain and names whole addresses', async () => {
  const { parseRulesTestRequest } = await import('../src/rules/state.js');
  const now = Date.now();
  const ok = JSON.stringify({ id: 'a-1', at: now, lights: [3, 3, 7] });
  assert.deepEqual(parseRulesTestRequest(ok, now), { id: 'a-1', lights: [3, 7] });
  assert.equal(parseRulesTestRequest('nope', now), null);
  assert.equal(parseRulesTestRequest(JSON.stringify({ id: 'a-1', at: now - 120_000, lights: [3] }), now), null, 'too old');
  assert.equal(parseRulesTestRequest(JSON.stringify({ id: 'a b', at: now, lights: [3] }), now), null, 'bad id');
  assert.equal(parseRulesTestRequest(JSON.stringify({ id: 'a-1', at: now, lights: [] }), now), null);
  assert.equal(parseRulesTestRequest(JSON.stringify({ id: 'a-1', at: now, lights: ['3'] }), now), null);
  assert.equal(parseRulesTestRequest(JSON.stringify({ id: 'a-1', at: now, lights: [1.5] }), now), null);
});

test('runner: a "Test this rule" request file switches the named light on at once, and is taken only once', async () => {
  const { writeFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'hb-rules-'));
  const link = fakeLink();
  const b = logger();
  const settings = parseMotionRules({ enabled: true, rules: [{ light: 'Hallway', profiles: [{ sensors: [5], when: 'always', brightness: 50 }] }] }, []);
  const runner = new MotionRulesRunner({ link, settings, log: b.log, stateDir: dir, tickMs: 5 });
  runner.start();
  link.client.emit('onoff', 5, false);
  writeFileSync(join(dir, 'rules-test-request.json'), JSON.stringify({ id: 'x-1', at: Date.now(), lights: [5] }));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(link.client.calls.filter((c) => c.startsWith('level 5')).length, 1, b.lines.join(' / '));
  assert.ok(b.lines.some((l) => /Test this rule/.test(l)));
  runner.stop();
});

test('runner: recent motion is published for the Rules tab, and a repeating sensor does not rewrite the file every few seconds', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'hb-rules-'));
  const link = fakeLink();
  let t = Date.parse('2026-12-04T23:00:00Z');
  const settings = parseMotionRules({ enabled: true, rules: [{ light: 'Hallway', preview: true, profiles: [{ sensors: [5], when: 'always' }] }] }, []);
  const runner = new MotionRulesRunner({ link, settings, log: logger().log, stateDir, tickMs: 1000, now: () => t });
  runner.start();
  link.client.emit('onoff', 5, false);
  const file = join(stateDir, 'motion-rules.json');
  const read = () => JSON.parse(readFileSync(file, 'utf8')) as { motion: Array<{ source: string; light: string; outcome: string; count: number }> };
  assert.deepEqual(read().motion, []);
  link.client.emit('motion', 5, true);
  t += 31_000;
  (runner as unknown as { publish(): void }).publish();
  assert.equal(read().motion.length, 1);
  assert.equal(read().motion[0].light, 'Hallway');
  assert.match(read().motion[0].outcome, /^test mode: would switch on at 100 %/);
  link.client.emit('motion', 5, true); // the preview now pretends the light is on: a new kind of line
  t += 31_000;
  (runner as unknown as { publish(): void }).publish();
  assert.match(read().motion[0].outcome, /counts the light as on/);
  const text = readFileSync(file, 'utf8');
  link.client.emit('motion', 5, true);
  t += 5_000;
  (runner as unknown as { publish(): void }).publish();
  assert.equal(readFileSync(file, 'utf8'), text, 'a repeat within seconds: not rewritten yet');
  t += 31_000;
  (runner as unknown as { publish(): void }).publish();
  assert.equal(read().motion[0].count, 2, 'but it is, once a little time has passed');
  runner.stop();
});
