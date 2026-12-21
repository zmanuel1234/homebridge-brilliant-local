// Gradual change: when the time line that fits a sensor changes to one with another brightness, a light that is on
// moves to the new brightness over the rule's minutes (never past the end of the new line), a light switched on
// during the change starts part-way through it, and a level someone else set is left alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MotionRules, type LightRule, type Profile, type RulesEnv } from '../src/rules/engine.js';
import { parseMotionRules } from '../src/rules/settings.js';

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
};
const SEC = 1000;
const MIN = 60 * SEC;

function fake(start = '2026-12-04T17:50:00Z') {
  const clock = { ms: Date.parse(start) };
  const lightState = { level: 0 };
  const commands: string[] = [];
  const steps: number[] = [];
  const env: RulesEnv = {
    now: () => clock.ms,
    localMinutes: (ms) => Math.floor(ms / MIN) % 1440,
    isDark: () => true,
    turnOn: async (light, brightness) => {
      lightState.level = brightness;
      commands.push(`on ${light} ${brightness}`);
    },
    turnOff: async (light) => void commands.push(`off ${light}`),
    readLevel: async () => lightState.level,
    setLevel: async (_light, percent) => {
      lightState.level = percent;
      steps.push(percent);
    },
    sleep: async (ms) => void (clock.ms += ms),
    log: { debug: () => {}, info: () => {}, warn: () => {} },
  };
  return { env, clock, commands, steps, lightState };
}

const line = (name: string, from: string, to: string, brightness: number): Profile => ({ name, sensors: [10], when: { kind: 'clock', from, to }, brightness });
const rule = (over: Partial<LightRule> = {}): LightRule => ({
  light: 1,
  name: 'Hall',
  mode: 'auto',
  holdSeconds: 600,
  offAfterManual: false,
  rampMinutes: 10,
  profiles: [line('Evening', '18:00', '23:00', 70), line('Day', '06:00', '18:00', 50)],
  ...over,
});

/** Runs the clock forward in 30-second steps, motion every step so the light stays on. */
async function run(f: ReturnType<typeof fake>, rules: MotionRules, minutes: number, motion = true): Promise<void> {
  for (let i = 0; i < minutes * 2; i++) {
    f.clock.ms += 30 * SEC;
    if (motion) rules.onMotion(10);
    rules.tick();
    await flush();
  }
}

test('a light that is on when the line changes brightens over the rule\'s minutes, in steps, and ends at the new level', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  assert.deepEqual(f.commands, ['on 1 50']);
  await run(f, rules, 9); // 17:59:30
  assert.deepEqual(f.steps, []);
  await run(f, rules, 12); // to 18:11:30
  assert.ok(f.steps.length >= 6, `several steps, got ${f.steps.join(',')}`);
  assert.deepEqual([...f.steps].sort((a, b) => a - b), f.steps, 'only upwards');
  assert.ok(f.steps[0] > 50 && f.steps[0] < 60);
  assert.equal(f.steps[f.steps.length - 1], 70);
  assert.equal(f.lightState.level, 70);
});

test('the new brightness is there by the moment the change ends (18:10), even with a tick every second', async () => {
  const f = fake('2026-12-04T17:59:00Z');
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  assert.equal(f.lightState.level, 50);
  const at = (m: number) => Date.parse('2026-12-04T18:00:00Z') + m * MIN;
  const seen: Record<string, number> = {};
  while (f.clock.ms < at(11)) {
    f.clock.ms += SEC;
    if (f.clock.ms % (20 * SEC) === 0) rules.onMotion(10);
    rules.tick();
    await flush();
    const label = new Date(f.clock.ms).toISOString().slice(11, 19);
    if (['18:00:00', '18:05:00', '18:09:59', '18:10:02', '18:10:30'].includes(label)) seen[label] = f.lightState.level;
  }
  assert.equal(seen['18:00:00'], 50);
  assert.ok(seen['18:05:00'] >= 58 && seen['18:05:00'] <= 62, `about 60 at 18:05, got ${seen['18:05:00']}`);
  assert.equal(seen['18:10:02'], 70, 'full 70 % by 18:10');
  assert.equal(seen['18:10:30'], 70);
});

test('on and off during the change, by sensor and by hand: the change follows the light, never the other way round', async () => {
  const f = fake('2026-12-04T17:55:00Z');
  const rules = new MotionRules(f.env, [rule({ holdSeconds: 120 })]);
  const upTo = async (h: number, m: number, s = 0, motion = false) => {
    const until = Date.parse(`2026-12-04T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}Z`);
    while (f.clock.ms < until) {
      f.clock.ms += SEC;
      if (motion && f.clock.ms % (20 * SEC) === 0) rules.onMotion(10);
      rules.tick();
      await flush();
    }
  };
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  assert.deepEqual(f.commands, ['on 1 50']);
  await upTo(18, 1, 0, true); // change under way
  const during = f.lightState.level;
  assert.ok(during > 50 && during < 60, `rising, got ${during}`);
  // Quiet: off by itself after the quiet time, and the change stops with it.
  await upTo(18, 4, 0);
  assert.equal(f.commands[f.commands.length - 1], 'off 1');
  const stepsWhenOff = f.steps.length;
  await upTo(18, 4, 50);
  assert.equal(f.steps.length, stepsWhenOff, 'nothing sent to a light that is off');
  // Motion at 18:05: back on, part-way.
  f.clock.ms = Date.parse('2026-12-04T18:05:00Z');
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands[f.commands.length - 1], 'on 1 59');
  await upTo(18, 6, 0, true);
  // Switched off by hand: the change stops, and motion alone doesn't bring it back at once.
  rules.onLightState(1, false);
  const handOffCommands = f.commands.length;
  const handOffSteps = f.steps.length;
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.length, handOffCommands, 'waiting for quiet after a hand switch-off');
  await upTo(18, 9, 0); // quiet for longer than the quiet time
  rules.tick();
  f.clock.ms = Date.parse('2026-12-04T18:09:30Z');
  rules.tick();
  rules.onMotion(10);
  await flush();
  assert.equal(f.steps.length, handOffSteps, 'no steps while it was off');
  assert.equal(f.commands[f.commands.length - 1], 'on 1 69', 'back on by sensor, nearly at the end of the change');
  await upTo(18, 11, 0, true);
  assert.equal(f.lightState.level, 70);
  // Off, then on by hand: never changed gradually, whatever the time line does.
  rules.onLightState(1, false);
  rules.onLightState(1, true);
  const handOnSteps = f.steps.length;
  await upTo(19, 0, 0, true);
  assert.equal(f.steps.length, handOnSteps);
});

test('no gradual change without the setting, and none when both lines have the same brightness', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ rampMinutes: undefined })]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await run(f, rules, 25);
  assert.deepEqual(f.steps, []);
  const g = fake();
  const same = new MotionRules(g.env, [rule({ profiles: [line('Evening', '18:00', '23:00', 50), line('Day', '06:00', '18:00', 50)] })]);
  same.onLightState(1, false);
  same.onMotion(10);
  await run(g, same, 25);
  assert.deepEqual(g.steps, []);
});

test('it goes down as well as up', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ profiles: [line('Evening', '18:00', '23:00', 30), line('Day', '06:00', '18:00', 80)] })]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await run(f, rules, 22);
  assert.ok(f.steps.length >= 8);
  assert.deepEqual([...f.steps].sort((a, b) => b - a), f.steps);
  assert.equal(f.steps[f.steps.length - 1], 30);
});

test('a light switched on part-way through the change starts at the level the change has reached', async () => {
  const f = fake('2026-12-04T18:05:00Z');
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  assert.deepEqual(f.commands, ['on 1 59']); // halfway between 50 and 70
  const g = fake('2026-12-04T18:20:00Z');
  const later = new MotionRules(g.env, [rule()]);
  later.onLightState(1, false);
  later.onMotion(10);
  await flush();
  assert.deepEqual(g.commands, ['on 1 70'], 'after the change it is just the new line');
});

test('the change never outlasts the new line: a short line gets a shorter, faster change', async () => {
  const profiles = [line('Brief', '18:00', '18:04', 70), line('Day', '06:00', '18:00', 50), line('After', '18:04', '23:00', 70)];
  const f = fake('2026-12-04T18:03:00Z');
  const rules = new MotionRules(f.env, [rule({ rampMinutes: 30, profiles })]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  assert.deepEqual(f.commands, ['on 1 64'], 'three quarters of the way through a 4-minute change, not 30');
});

test('a light switched off meanwhile stops the change', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await run(f, rules, 12);
  const before = f.steps.length;
  assert.ok(before > 0);
  rules.onLightState(1, false);
  await run(f, rules, 6, false);
  assert.equal(f.steps.length, before);
});

test('a level someone else set (wall dimmer) is left alone for the rest of the change, and says so', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await run(f, rules, 9);
  f.lightState.level = 20; // moved at the wall
  await run(f, rules, 12);
  assert.deepEqual(f.steps, []);
  assert.equal(f.lightState.level, 20);
  assert.ok(rules.status()[0].activity.some((a) => /left alone: the level was changed by someone else/.test(a)));
});

test('a level chosen in Home\'s slider during the change is left alone', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await run(f, rules, 11); // 18:01:30, change under way
  rules.noteHomeLevel(1);
  await run(f, rules, 4);
  const stepsAfter = f.steps.length;
  await run(f, rules, 8);
  assert.equal(f.steps.length, stepsAfter);
});

test('a preview rule, a vacancy rule and a light switched on by hand are never changed gradually', async () => {
  for (const over of [{ preview: true }, { mode: 'vacancy' as const }]) {
    const f = fake();
    const rules = new MotionRules(f.env, [rule(over)]);
    rules.onLightState(1, false);
    rules.onMotion(10);
    await run(f, rules, 25);
    assert.deepEqual(f.steps, [], JSON.stringify(over));
  }
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ offAfterManual: true })]);
  rules.onLightState(1, false);
  rules.onLightState(1, true); // by hand
  await run(f, rules, 25);
  assert.deepEqual(f.steps, []);
});

test('rampMinutes in the settings: whole minutes from 1 to 60, else left out with a message', () => {
  const errors: string[] = [];
  const ok = parseMotionRules({ enabled: true, rules: [{ light: 'Hall', rampMinutes: 10, profiles: [{ sensors: [7] }] }] }, errors);
  assert.equal(ok.rules[0]?.rampMinutes, 10);
  assert.deepEqual(errors, []);
  for (const bad of [0, 61, 2.5, 'x']) {
    const e: string[] = [];
    const s = parseMotionRules({ enabled: true, rules: [{ light: 'Hall', rampMinutes: bad, profiles: [{ sensors: [7] }] }] }, e);
    assert.equal(s.rules[0]?.rampMinutes, undefined, String(bad));
    assert.ok(e.some((m) => /rampMinutes/.test(m)), String(bad));
  }
  const e2: string[] = [];
  const none = parseMotionRules({ enabled: true, rules: [{ light: 'Hall', profiles: [{ sensors: [7] }] }] }, e2);
  assert.equal(none.rules[0]?.rampMinutes, undefined);
  assert.deepEqual(e2, []);
});

test('dimming before off in the middle of a change: the change waits, and motion brings back the level it had reached', async () => {
  const f = fake('2026-12-04T17:55:00Z');
  const rules = new MotionRules(f.env, [rule({ holdSeconds: 120, dim: { percent: 20, seconds: 30 } })]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  await run(f, rules, 8); // 18:03: partway
  const reached = f.lightState.level;
  assert.ok(reached > 50 && reached < 70, `partway, got ${reached}`);
  // Quiet: it dims (20 %), and the change sends nothing while it is dimmed.
  for (let i = 0; i < 400 && f.lightState.level !== 20; i++) {
    f.clock.ms += SEC;
    rules.tick();
    await flush();
  }
  assert.equal(f.lightState.level, 20);
  const steps = f.steps.length;
  await run(f, rules, 0.4, false);
  assert.equal(f.lightState.level, 20);
  assert.equal(f.steps.length, steps);
  // Motion while dimmed: back to the level it had, and the change carries on from there.
  rules.onMotion(10);
  rules.tick();
  await flush();
  assert.ok(f.lightState.level >= reached - 2 && f.lightState.level < 70, `back to at least ${reached}, on the way, got ${f.lightState.level}`);
  await run(f, rules, 8);
  assert.equal(f.lightState.level, 70);
});

test('two sensors with different lines: a change seen by one sensor stops when the other takes over, without a jump', async () => {
  const f = fake('2026-12-04T17:55:00Z');
  const other: Profile = { name: 'Other', sensors: [11], when: { kind: 'clock', from: '00:00', to: '23:59' }, brightness: 40 };
  const rules = new MotionRules(f.env, [rule({ profiles: [...rule().profiles, other] })]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  await run(f, rules, 8); // 18:03
  const reached = f.lightState.level;
  assert.ok(reached > 50 && reached < 70);
  const commands = f.commands.length;
  // The other sensor sees motion from now on: its line has no recent change, so the light stays where it is.
  for (let i = 0; i < 20; i++) {
    f.clock.ms += 30 * SEC;
    rules.onMotion(11);
    rules.tick();
    await flush();
  }
  assert.equal(f.lightState.level, reached);
  assert.equal(f.commands.length, commands);
});

test('lights that change at the same moment send their steps at different seconds', async () => {
  const clock = { ms: Date.parse('2026-12-04T17:59:00Z') };
  const levels = new Map<number, number>();
  const stepAt = new Map<number, number[]>();
  const env: RulesEnv = {
    now: () => clock.ms,
    localMinutes: (ms) => Math.floor(ms / MIN) % 1440,
    isDark: () => true,
    turnOn: async (light, b) => void levels.set(light, b),
    turnOff: async () => {},
    readLevel: async (light) => levels.get(light) ?? 0,
    setLevel: async (light, p) => {
      levels.set(light, p);
      stepAt.set(light, [...(stepAt.get(light) ?? []), clock.ms]);
    },
    sleep: async (ms) => void (clock.ms += ms),
    log: { debug: () => {}, info: () => {}, warn: () => {} },
  };
  const lights = [1, 2, 3, 4, 5, 6];
  const rules = new MotionRules(env, lights.map((light) => rule({ light, name: `L${light}` })));
  for (const l of lights) rules.onLightState(l, false);
  rules.onMotion(10);
  await flush();
  while (clock.ms < Date.parse('2026-12-04T18:12:00Z')) {
    clock.ms += SEC;
    if (clock.ms % (20 * SEC) === 0) rules.onMotion(10);
    rules.tick();
    await flush();
  }
  const perSecond = new Map<number, number>();
  // (the last step of every light lands at the end of the change, by design, so it isn't counted)
  for (const l of lights) for (const at of (stepAt.get(l) ?? []).slice(0, -1)) perSecond.set(at, (perSecond.get(at) ?? 0) + 1);
  assert.ok(perSecond.size > 0);
  assert.ok(Math.max(...perSecond.values()) <= 3, `no burst: most steps in one second ${Math.max(...perSecond.values())}`);
  for (const l of lights) assert.equal(levels.get(l), 70, `light ${l} ends at 70`);
});

test('the change is smooth: small steps every few seconds, each a similar percentage, ending exactly on the new level', async () => {
  const f = fake('2026-12-04T17:59:00Z');
  const rules = new MotionRules(f.env, [rule({ profiles: [line('Night', '18:00', '23:00', 20), line('Day', '06:00', '18:00', 100)] })]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  assert.equal(f.lightState.level, 100);
  const times: number[] = [];
  const before = f.steps.length;
  while (f.clock.ms < Date.parse('2026-12-04T18:11:00Z')) {
    f.clock.ms += SEC;
    if (f.clock.ms % (20 * SEC) === 0) rules.onMotion(10);
    rules.tick();
    const n = f.steps.length;
    await flush();
    if (f.steps.length > n) times.push(f.clock.ms);
  }
  const steps = f.steps.slice(before);
  assert.equal(steps[steps.length - 1], 20);
  assert.ok(steps.length >= 40, `many small steps, got ${steps.length}`);
  const ratios = steps.map((s, i) => (i === 0 ? 100 : steps[i - 1]) / s);
  assert.ok(Math.max(...ratios) <= 1.12, `no step bigger than about 12 % of the level, got ${Math.max(...ratios)}`);
  const gaps = times.slice(1).map((t, i) => t - times[i]);
  assert.ok(Math.max(...gaps.slice(0, -1)) <= 30 * SEC, `a step every few seconds (more at the dim end, where one whole percent is a bigger share), longest gap ${Math.max(...gaps.slice(0, -1)) / SEC} s`);
});

test('a light switched on outside the rules at the old line\'s brightness follows the change; one at another level stays', async () => {
  for (const [startLevel, follows] of [[50, true], [35, false]] as const) {
    const f = fake('2026-12-04T17:55:00Z');
    const rules = new MotionRules(f.env, [rule({ offAfterManual: true })]);
    rules.onLightState(1, false);
    f.lightState.level = startLevel;
    rules.onLightState(1, true); // switched on by hand (or by Home)
    await flush();
    rules.onMotion(10); // someone is there, so the light stays on and the line is known
    await run(f, rules, 17);
    if (follows) assert.equal(f.lightState.level, 70, 'moved to the new line');
    else {
      assert.equal(f.lightState.level, 35, 'a level someone chose is left alone');
      assert.equal(f.steps.length, 0);
    }
  }
});

test('a light found on with no known origin is written down as switched on by something else, once, and not re-noted', async () => {
  const f = fake('2026-12-04T17:55:00Z');
  const rules = new MotionRules(f.env, [rule()]);
  // The state the heal is for: on, but nothing says who switched it on.
  const internal = (rules as unknown as { states: Map<number, { on: boolean | null; origin: string | null }> }).states.get(1)!;
  internal.on = true;
  internal.origin = null;
  rules.tick();
  await flush();
  const first = rules.status().find((s) => s.light === 1);
  assert.match(String(first?.lastDecision ?? ''), /found on, not switched on by the rules/);
  const count = (first?.activity ?? []).length;
  rules.tick();
  rules.tick();
  assert.equal((rules.status().find((s) => s.light === 1)?.activity ?? []).length, count, 'noted once');
});

test('a wall-dimmer change between two steps is noticed, not overwritten, and the note is written once', async () => {
  const f = fake('2026-12-04T17:55:00Z');
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  while (f.clock.ms < Date.parse('2026-12-04T18:03:00Z')) {
    f.clock.ms += SEC;
    if (f.clock.ms % (20 * SEC) === 0) rules.onMotion(10);
    rules.tick();
    await flush();
  }
  f.lightState.level = 30; // someone uses the wall dimmer
  const steps = f.steps.length;
  while (f.clock.ms < Date.parse('2026-12-04T18:12:00Z')) {
    f.clock.ms += SEC;
    if (f.clock.ms % (20 * SEC) === 0) rules.onMotion(10);
    rules.tick();
    await flush();
  }
  assert.equal(f.lightState.level, 30);
  assert.equal(f.steps.length, steps, 'nothing sent after the dimmer was used');
  const notes = (rules.status().find((s) => s.light === 1)?.activity ?? []).filter((n) => /left alone/.test(n));
  assert.equal(notes.length, 1, `one note, got ${notes.length}`);
});

test('a false "off" followed at once by "on" is undone: the rules still own the light and nothing is blocked', async () => {
  const f = fake('2026-12-04T17:55:00Z');
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  assert.deepEqual(f.commands, ['on 1 50']);
  const notes = (rules.status().find((s) => s.light === 1)?.activity ?? []).length;
  rules.onLightState(1, false); // a report with nobody at the switch...
  f.clock.ms += 1500;
  rules.onLightState(1, true); // ...and the light is on again
  await flush();
  const st = rules.status().find((s) => s.light === 1);
  assert.equal((st?.activity ?? []).length, notes, 'no note left behind');
  rules.onMotion(10);
  await run(f, rules, 17);
  assert.equal(f.lightState.level, 70, 'still ours: the change goes on');
  assert.deepEqual(f.commands, ['on 1 50'], 'nothing was switched again');
});

test('a real switch-off by hand (no "on" within seconds) still blocks and is noted', async () => {
  const f = fake('2026-12-04T17:55:00Z');
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  rules.onLightState(1, false);
  f.clock.ms += 10 * SEC;
  rules.onLightState(1, true);
  await flush();
  const st = rules.status().find((s) => s.light === 1);
  assert.match(String(st?.lastDecision ?? ''), /on, not switched on by the rules/);
  assert.ok((st?.activity ?? []).some((n) => /switched off, not by the rules/.test(n)), 'the switch-off is on the card');
});

test('a late "on" echo does not end the wait for the "off" echo that follows the rules\' own switch-off', async () => {
  const f = fake('2026-12-04T17:55:00Z');
  const rules = new MotionRules(f.env, [rule({ holdSeconds: 60 })]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush(); // the rules switched it on; its echo has not come yet
  f.clock.ms += 61 * SEC;
  rules.tick(); // quiet: the rules switch it off
  await flush();
  assert.equal(f.commands[f.commands.length - 1], 'off 1');
  rules.onLightState(1, true); // the late echo of the first command
  rules.onLightState(1, false); // the echo of the switch-off
  await flush();
  const notes = (rules.status().find((s) => s.light === 1)?.activity ?? []).filter((n) => /switched off, not by the rules/.test(n));
  assert.equal(notes.length, 0, 'the rules own switch-off is not taken for someone else\'s');
});

test('a step whose read is still out when the light is switched off sends nothing (it must not switch the light back on)', async () => {
  const f = fake('2026-12-04T17:55:00Z');
  let release: (() => void) | null = null;
  let hold = false;
  const read = f.env.readLevel!;
  f.env.readLevel = async (light) => {
    if (hold) await new Promise<void>((r) => (release = r));
    return read(light);
  };
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  while (f.clock.ms < Date.parse('2026-12-04T18:02:00Z')) {
    f.clock.ms += SEC;
    if (f.clock.ms % (20 * SEC) === 0) rules.onMotion(10);
    rules.tick();
    await flush();
  }
  const steps = f.steps.length;
  hold = true; // the next step's read will wait
  while (!release && f.clock.ms < Date.parse('2026-12-04T18:03:00Z')) {
    f.clock.ms += SEC;
    rules.onMotion(10);
    rules.tick();
    await flush();
  }
  assert.ok(release, 'a step is waiting for its read');
  rules.onLightState(1, false); // switched off at the wall meanwhile
  (release as unknown as () => void)();
  await flush();
  assert.equal(f.steps.length, steps, 'nothing sent after the switch-off');
});

test('a level chosen in Home while a step is reading the light is not overwritten', async () => {
  const f = fake('2026-12-04T17:55:00Z');
  let release: (() => void) | null = null;
  let hold = false;
  const read = f.env.readLevel!;
  f.env.readLevel = async (light) => {
    if (hold) await new Promise<void>((r) => (release = r));
    return read(light);
  };
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  while (f.clock.ms < Date.parse('2026-12-04T18:02:00Z')) {
    f.clock.ms += SEC;
    if (f.clock.ms % (20 * SEC) === 0) rules.onMotion(10);
    rules.tick();
    await flush();
  }
  const steps = f.steps.length;
  hold = true;
  while (!release && f.clock.ms < Date.parse('2026-12-04T18:03:00Z')) {
    f.clock.ms += SEC;
    rules.onMotion(10);
    rules.tick();
    await flush();
  }
  assert.ok(release, 'a step is waiting for its read');
  rules.noteHomeLevel(1); // the slider, during the read; the read itself still returns the level the rules set
  (release as unknown as () => void)();
  await flush();
  assert.equal(f.steps.length, steps, 'the step sends nothing');
  assert.ok(rules.status()[0].activity.some((a) => /a level was chosen in Home/.test(a)));
});

test('a light that is really off (its off message was lost) is not switched on by a step of the change', async () => {
  const f = fake('2026-12-04T17:55:00Z');
  const rules = new MotionRules(f.env, [rule()]);
  const asked: number[] = [];
  f.env.readLight = async (light) => {
    asked.push(light);
    rules.onLightState(light, false); // it was off all along
  };
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  while (f.clock.ms < Date.parse('2026-12-04T18:04:00Z')) {
    f.clock.ms += SEC;
    if (f.clock.ms % (20 * SEC) === 0) rules.onMotion(10);
    rules.tick();
    await flush();
  }
  assert.ok(asked.length >= 1, 'the light was asked');
  assert.deepEqual(f.steps, [], 'no level was set on a light that is off');
  assert.equal(rules.status()[0].on, false);
});

test('a light that answers "on" keeps getting its steps, and is asked about once a minute at most', async () => {
  const f = fake('2026-12-04T17:55:00Z');
  const rules = new MotionRules(f.env, [rule({ holdSeconds: 3600 })]);
  let asked = 0;
  f.env.readLight = async (light) => {
    asked++;
    rules.onLightState(light, true);
  };
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  while (f.clock.ms < Date.parse('2026-12-04T18:12:00Z')) {
    f.clock.ms += SEC;
    rules.tick();
    await flush();
  }
  assert.equal(f.lightState.level, 70);
  assert.ok(f.steps.length >= 20, `many steps, got ${f.steps.length}`);
  assert.ok(asked >= 1 && asked <= 9, `about once a minute, not every step, got ${asked}`);
});

// "Also when I set the level myself" (rampHand): a light follows each change of the time line from wherever it is.
const lateLine = line('Late', '23:00', '06:00', 20);

test('rampHand: a level set at the wall before the change is the starting point, and the light ends exactly on the new line', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ rampHand: true })]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await run(f, rules, 5); // 17:55, on at 50
  f.lightState.level = 40; // dimmed at the wall, well before the change
  await run(f, rules, 7); // 18:01:30: the change is under way
  assert.ok(f.steps.length >= 2, `steps from 40, got ${f.steps.join(',')}`);
  assert.ok(f.steps[0] > 40 && f.steps[0] < 45, `starts from 40, got ${f.steps[0]}`);
  await run(f, rules, 11);
  assert.equal(f.lightState.level, 70);
  assert.deepEqual([...f.steps].sort((a, b) => a - b), f.steps, 'only upwards');
});

test('without rampHand the same hand-set level is left alone', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await run(f, rules, 5);
  f.lightState.level = 40;
  await run(f, rules, 18);
  assert.deepEqual(f.steps, []);
  assert.equal(f.lightState.level, 40);
});

test('rampHand: a light switched on outside the rules, at any level, follows too', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ rampHand: true })]);
  rules.onLightState(1, false);
  f.lightState.level = 35;
  rules.onLightState(1, true); // switched on at the wall
  await flush();
  assert.equal(rules.status()[0].origin, 'manual');
  await run(f, rules, 23);
  assert.equal(f.lightState.level, 70);
  assert.ok(f.steps.length >= 6);
});

test('rampHand: a level set during a change stops that change; between changes it stays; the next change takes it along again', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ rampHand: true, holdSeconds: 43200, profiles: [line('Evening', '18:00', '23:00', 70), line('Day', '06:00', '18:00', 50), lateLine] })]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await run(f, rules, 13, false); // 18:03:30
  f.lightState.level = 30; // wall dimmer during the change
  await run(f, rules, 10, false);
  assert.equal(f.lightState.level, 30, 'left alone for the rest of that change');
  const steps = f.steps.length;
  await run(f, rules, 60 * 4, false); // to about 22:13: your level stays between changes
  assert.equal(f.steps.length, steps);
  assert.equal(f.lightState.level, 30);
  await run(f, rules, 60, false); // through the change at 23:00 (70 to 20)
  assert.equal(f.lightState.level, 20, 'the next change takes it along, ending on the new line');
  assert.ok(f.steps.some((x) => x < 30 && x > 20), 'smoothly');
});

test('rampHand in the settings: only with a change time', () => {
  const errors: string[] = [];
  const on = parseMotionRules({ enabled: true, rules: [{ light: 'Hall', rampMinutes: 10, rampHand: true, profiles: [{ sensors: [7] }] }] }, errors);
  assert.equal(on.rules[0]?.rampHand, true);
  const none = parseMotionRules({ enabled: true, rules: [{ light: 'Hall', rampHand: true, profiles: [{ sensors: [7] }] }] }, errors);
  assert.equal(none.rules[0]?.rampHand, undefined);
});

test('rampHand: with a real, unaligned clock (a tick every 1.03 s) the change is smooth, never jumps back, and ends on the new level', async () => {
  const f = fake('2026-12-04T17:50:00.123Z');
  const rules = new MotionRules(f.env, [rule({ rampHand: true, holdSeconds: 43200 })]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  f.lightState.level = 40; // dimmed at the wall before the change
  const until = Date.parse('2026-12-04T18:13:00Z');
  while (f.clock.ms < until) {
    f.clock.ms += 1030;
    rules.tick();
    await flush();
  }
  assert.ok(f.steps.length >= 25, `many steps, got ${f.steps.length}`);
  assert.deepEqual([...f.steps].sort((a, b) => a - b), f.steps, 'never back down');
  assert.ok(f.steps.every((x, i) => i === 0 || x - f.steps[i - 1] <= 4), `no jumps: ${f.steps.join(',')}`);
  assert.equal(f.lightState.level, 70);
});

test('rampHand: a light switched on by the rules part-way through the change carries on from the level it started at, with no jump', async () => {
  const f = fake('2026-12-04T17:55:00Z');
  const rules = new MotionRules(f.env, [rule({ rampHand: true })]);
  rules.onLightState(1, false);
  await run(f, rules, 6, false); // 18:01, nothing on
  rules.onMotion(10); // switched on part-way: starts where the change has got to
  await flush();
  const first = f.lightState.level;
  assert.ok(first > 50 && first < 60, `part-way, got ${first}`);
  await run(f, rules, 12);
  assert.ok(f.steps.every((x) => x >= first), `no step below its start: ${f.steps.join(',')}`);
  assert.ok(f.steps.every((x, i) => i === 0 || x - f.steps[i - 1] <= 3), `no jump: ${f.steps.join(',')}`);
  assert.equal(f.lightState.level, 70);
});

test('rampHand: a change downwards from a hand-set level ends on the new line', async () => {
  const f = fake('2026-12-04T22:50:00Z');
  const rules = new MotionRules(f.env, [rule({ rampHand: true, holdSeconds: 43200, profiles: [line('Evening', '18:00', '23:00', 70), lateLine] })]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  f.lightState.level = 90; // pushed up at the wall
  await run(f, rules, 25, false);
  assert.equal(f.lightState.level, 20);
  assert.deepEqual([...f.steps].sort((a, b) => b - a), f.steps, 'only downwards');
});

test('rampHand: a light that goes off and comes on again in the same change carries on from the level it came on at, with no drop', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ rampHand: true, holdSeconds: 120 })]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await run(f, rules, 5); // 17:55, on at 50
  f.lightState.level = 20; // dimmed at the wall
  await run(f, rules, 7); // 18:01:30: the change adopted 20 and is under way
  await run(f, rules, 4, false); // no motion: off
  assert.equal(rules.status()[0].on, false);
  f.steps.length = 0;
  rules.onMotion(10); // on again, part-way through the same change
  await flush();
  const first = f.lightState.level;
  await run(f, rules, 3);
  assert.ok(f.steps.every((x) => x >= first - 1), `no drop after switch-on at ${first}: ${f.steps.join(',')}`);
});

test('rampHand and smoothing without a change time are reported, not dropped silently', () => {
  const errors: string[] = [];
  parseMotionRules({ enabled: true, rules: [{ light: 'Hall', rampHand: true, profiles: [{ sensors: [7] }] }] }, errors);
  assert.ok(errors.some((e) => /rampMinutes/.test(e)), errors.join(' | '));
});

test('a step whose answer is lost but which reached the light is read back and counted: the change carries on to the end', async () => {
  const f = fake();
  const notes: string[] = [];
  f.env.log = { debug: (m: string) => void notes.push(m), info: () => {}, warn: () => {} };
  let lose = 2; // the answers to the first two steps are lost, though the light takes the level
  const setLevel = f.env.setLevel!;
  f.env.setLevel = async (light, percent) => {
    await setLevel(light, percent);
    if (lose > 0) {
      lose--;
      throw new Error('no answer');
    }
  };
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  await run(f, rules, 21); // to 18:11:30
  assert.equal(f.lightState.level, 70, 'the change ends on the new level');
  assert.ok(!notes.some((m) => /step failed/.test(m)), notes.join('\n'));
  assert.ok(!notes.some((m) => /changed by someone else/.test(m)));
  assert.equal(notes.filter((m) => /its answer was lost; read back/.test(m)).length, 2);
});

test('a step with no answer and no answer to its read-back is still a failure (and the change tries again later)', async () => {
  const f = fake();
  const notes: string[] = [];
  f.env.log = { debug: (m: string) => void notes.push(m), info: () => {}, warn: () => {} };
  let fail = 1;
  let readFails = 0;
  const setLevel = f.env.setLevel!;
  const readLevel = f.env.readLevel!;
  f.env.setLevel = async (light, percent) => {
    if (fail > 0) {
      fail--;
      readFails = 1; // the read-back gets no answer either
      throw new Error('no answer');
    }
    await setLevel(light, percent);
  };
  f.env.readLevel = async (light) => {
    if (readFails > 0) {
      readFails--;
      throw new Error('no answer');
    }
    return readLevel(light);
  };
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  await run(f, rules, 21);
  assert.equal(notes.filter((m) => /step failed/.test(m)).length, 1);
  assert.equal(f.lightState.level, 70, 'later steps still get there');
});

test('a small step that failed is not taken for one that landed, though the light is within a step of it', async () => {
  const f = fake();
  const notes: string[] = [];
  f.env.log = { debug: (m: string) => void notes.push(m), info: () => {}, warn: () => {} };
  let fail = 1;
  const setLevel = f.env.setLevel!;
  f.env.setLevel = async (light, percent) => {
    if (fail > 0) {
      fail--;
      throw new Error('no answer'); // never reached the light: it stays where it was, a point or two away
    }
    await setLevel(light, percent);
  };
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  await run(f, rules, 21);
  assert.equal(notes.filter((m) => /step failed/.test(m)).length, 1);
  assert.ok(!notes.some((m) => /read back/.test(m)));
  assert.equal(f.lightState.level, 70);
});
