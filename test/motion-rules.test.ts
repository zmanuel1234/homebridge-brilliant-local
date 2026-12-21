// The motion rules engine, with a fake clock and fake lights.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MotionRules, parseClock, type LightRule, type Profile, type RulesEnv } from '../src/rules/engine.js';

const flush = () => new Promise<void>((r) => setImmediate(r));
const SEC = 1000;
const MIN = 60 * SEC;

interface Fake {
  env: RulesEnv;
  clock: { ms: number; minutes: number; dark: boolean | null };
  commands: string[];
  logs: { warn: string[]; debug: string[] };
  failNext: { count: number };
}

function fake(): Fake {
  const f: Fake = {
    clock: { ms: Date.parse('2026-12-04T23:00:00Z'), minutes: 18 * 60, dark: true },
    commands: [],
    logs: { warn: [], debug: [] },
    failNext: { count: 0 },
    env: undefined as unknown as RulesEnv,
  };
  const attempt = async (what: string) => {
    f.commands.push(what);
    if (f.failNext.count > 0) {
      f.failNext.count--;
      throw new Error('no reply');
    }
  };
  f.env = {
    now: () => f.clock.ms,
    localMinutes: () => f.clock.minutes,
    isDark: () => f.clock.dark,
    turnOn: (light, brightness) => attempt(`on ${light} ${brightness}`),
    turnOff: (light) => attempt(`off ${light}`),
    sleep: async (ms) => {
      f.clock.ms += ms;
    },
    log: { debug: (m) => f.logs.debug.push(m), info: () => {}, warn: (m) => f.logs.warn.push(m) },
  };
  return f;
}

const always: Profile = { name: 'any', sensors: [10], when: { kind: 'always' }, brightness: 100 };
const rule = (over: Partial<LightRule> = {}): LightRule => ({
  light: 1,
  name: 'Hall',
  mode: 'auto',
  holdSeconds: 300,
  offAfterManual: false,
  profiles: [always],
  ...over,
});
const advance = (f: Fake, ms: number) => {
  f.clock.ms += ms;
};

test('rules: motion switches an off light on at the profile brightness, and it goes off after the hold time', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  assert.deepEqual(f.commands, ['on 1 100']);
  rules.onLightState(1, true); // the light's own report of the command
  advance(f, 299 * SEC);
  rules.tick();
  await flush();
  assert.deepEqual(f.commands, ['on 1 100'], 'not yet');
  advance(f, 2 * SEC);
  rules.tick();
  await flush();
  assert.deepEqual(f.commands, ['on 1 100', 'off 1']);
});

test('rules: any motion restarts the hold time, from any of the light\'s sensors', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [
    rule({ profiles: [{ ...always, sensors: [10, 11, 12] }] }),
  ]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  rules.onLightState(1, true);
  advance(f, 200 * SEC);
  rules.onMotion(12); // someone in another part of the hallway
  advance(f, 200 * SEC);
  rules.tick();
  await flush();
  assert.equal(f.commands.length, 1, '400 s after the first motion, 200 after the last: stays on');
  advance(f, 101 * SEC);
  rules.tick();
  await flush();
  assert.deepEqual(f.commands, ['on 1 100', 'off 1']);
  rules.onLightState(1, false);
  rules.onMotion(99); // a sensor no profile uses is ignored
  await flush();
  assert.equal(f.commands.length, 2);
});

test('rules: the first profile that fits wins: 50 % in the evening from the bedroom, 100 % otherwise', async () => {
  const f = fake();
  const bedroom: Profile = { name: 'night from bedroom', sensors: [10], when: { kind: 'clock', from: '19:00', to: '06:00' }, brightness: 50 };
  const rules = new MotionRules(f.env, [rule({ profiles: [bedroom, { ...always, sensors: [10, 11], brightness: 100 }] })]);
  rules.onLightState(1, false);
  f.clock.minutes = 20 * 60; // 20:00
  rules.onMotion(10);
  await flush();
  assert.deepEqual(f.commands, ['on 1 50']);
  rules.onLightState(1, true);
  rules.onLightState(1, false); // by hand
  f.clock.minutes = 12 * 60;
  advance(f, 301 * SEC); // quiet
  rules.tick();
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.at(-1), 'on 1 100', 'at noon the second profile applies');
  rules.onLightState(1, true);
  rules.onLightState(1, false);
  f.clock.minutes = 20 * 60;
  advance(f, 301 * SEC);
  rules.tick();
  rules.onMotion(11); // the other sensor only has the all-day profile
  await flush();
  assert.equal(f.commands.at(-1), 'on 1 100');
});

test('rules: clock windows pass midnight; sunset to sunrise follows the sun; an unknown place counts as always, with one warning', async () => {
  const f = fake();
  const night = (when: Profile['when']) => new MotionRules(f.env, [rule({ profiles: [{ ...always, when }] })]);
  let rules = night({ kind: 'clock', from: '19:00', to: '06:00' });
  rules.onLightState(1, false);
  for (const [minutes, expected] of [[18 * 60 + 59, 0], [19 * 60, 1], [2 * 60, 1], [5 * 60 + 59, 1], [6 * 60, 0]] as const) {
    f.commands.length = 0;
    rules.onLightState(1, false);
    f.clock.minutes = minutes;
    advance(f, 1000 * MIN);
    rules.tick();
    rules.onMotion(10);
    await flush();
    assert.equal(f.commands.length, expected, `at ${minutes} minutes`);
  }
  rules = night({ kind: 'sun' });
  rules.onLightState(1, false);
  f.commands.length = 0;
  f.clock.dark = false;
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.length, 0, 'daylight: nothing');
  f.clock.dark = true;
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.length, 1, 'dark: on');
  f.clock.dark = null;
  rules.onLightState(1, true);
  rules.onLightState(1, false);
  advance(f, 1000 * MIN);
  rules.tick();
  rules.onMotion(10);
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.length, 2, 'place unknown: treated as always');
  assert.equal(f.logs.warn.length, 1, 'one warning, however many times');
  assert.equal(parseClock('7:05'), 425);
  assert.equal(parseClock('24:00'), null);
  assert.equal(parseClock('nope'), null);
});

test('rules: a profile can have its own quiet time; motion that fits no profile only restarts the count; the rule\'s applies otherwise', async () => {
  const f = fake();
  const night: Profile = { name: 'night', sensors: [10, 11], when: { kind: 'clock', from: '22:00', to: '06:00' }, brightness: 50, holdSeconds: 20 * 60 };
  const day: Profile = { name: 'day', sensors: [10], when: { kind: 'always' }, brightness: 100 };
  const rules = new MotionRules(f.env, [rule({ holdSeconds: 300, profiles: [night, day] })]);
  const off = async (afterSeconds: number) => {
    advance(f, afterSeconds * SEC);
    rules.tick();
    await flush();
    return f.commands.at(-1) === 'off 1';
  };
  // At night the profile's 20 minutes apply, not the rule's 5.
  f.clock.minutes = 23 * 60;
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.at(-1), 'on 1 50');
  rules.onLightState(1, true);
  assert.equal(await off(10 * 60), false, 'night, 10 minutes: still on');
  assert.equal(await off(10 * 60 + 5), true, 'night, 20 minutes: off');
  rules.onLightState(1, false);
  // By day the profile sets none, so the rule's 5 minutes apply.
  f.clock.minutes = 12 * 60;
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.at(-1), 'on 1 100');
  rules.onLightState(1, true);
  assert.equal(await off(4 * 60), false, 'day, 4 minutes: still on');
  assert.equal(await off(2 * 60), true, 'day, 6 minutes: off');
  rules.onLightState(1, false);
  // Motion from a sensor that fits no profile now (11 is night-only) restarts the count but keeps the quiet time in force.
  f.clock.minutes = 12 * 60;
  rules.onMotion(10);
  await flush();
  rules.onLightState(1, true);
  advance(f, 200 * SEC);
  rules.onMotion(11);
  assert.equal(await off(200), false, '200 s after the last motion: on');
  assert.equal(await off(101), true, '301 s after the last motion: off by the 5 minutes');
});

test('rules: sunrise to sunset is the daylight hours, the opposite of sunset to sunrise; an unknown place counts as always, with one warning', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ profiles: [{ ...always, when: { kind: 'day' } }] })]);
  rules.onLightState(1, false);
  f.commands.length = 0;
  f.clock.dark = true;
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.length, 0, 'dark: nothing');
  f.clock.dark = false;
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.length, 1, 'daylight: on');
  f.clock.dark = null;
  rules.onLightState(1, true);
  rules.onLightState(1, false);
  advance(f, 1000 * MIN);
  rules.tick();
  rules.onMotion(10);
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.length, 2, 'place unknown: treated as always');
  assert.equal(f.logs.warn.length, 1, 'one warning, however many times');
});

test('rules: a light turned on by hand is left alone, unless the rule says otherwise; found on at start counts as by hand', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule(), rule({ light: 2, offAfterManual: true, profiles: [{ ...always, sensors: [20] }] })]);
  rules.onLightState(1, true);
  rules.onLightState(2, true);
  advance(f, 1000 * MIN);
  rules.tick();
  await flush();
  assert.deepEqual(f.commands, ['off 2'], 'only the light that asks for it goes off');
  assert.equal(rules.status()[0].origin, 'manual');
});

test('rules: vacancy mode never switches on and switches off after the hold time, even a light turned on by hand', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ mode: 'vacancy' })]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.length, 0);
  rules.onLightState(1, true);
  advance(f, 301 * SEC);
  rules.tick();
  await flush();
  assert.deepEqual(f.commands, ['off 1']);
});

test('rules: on-only mode switches on and never off', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ mode: 'onOnly' })]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  rules.onLightState(1, true);
  advance(f, 1000 * MIN);
  rules.tick();
  await flush();
  assert.deepEqual(f.commands, ['on 1 100']);
});

test('rules: after a light is switched off by hand the rules wait for the hold time of quiet, then work again', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  rules.onLightState(1, true);
  advance(f, 10 * SEC);
  rules.onLightState(1, false); // someone presses the switch, or the Leave Home scene runs
  assert.equal(rules.status()[0].waitingForQuiet, true);
  for (let i = 0; i < 10; i++) {
    advance(f, 60 * SEC);
    rules.onMotion(10); // still moving about, or walking away
    rules.tick();
  }
  await flush();
  assert.equal(f.commands.length, 1, 'ten minutes of motion: still off');
  advance(f, 301 * SEC);
  rules.tick();
  assert.equal(rules.status()[0].waitingForQuiet, false, 'five quiet minutes: the wait is over');
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.length, 2);
  assert.equal(f.commands[1], 'on 1 100');
});

test('rules: with a stay-off time the wait counts from the hand switch-off, and motion does not extend it', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ stayOffSeconds: 120 })]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  rules.onLightState(1, true);
  advance(f, 10 * SEC);
  rules.onLightState(1, false); // switched off by hand
  assert.equal(rules.status()[0].waitingForQuiet, true);
  assert.match(rules.status()[0].lastDecision ?? '', /after 2 minutes, whatever the motion does/);
  for (let i = 0; i < 3; i++) {
    advance(f, 30 * SEC);
    rules.onMotion(10); // someone keeps moving about
    rules.tick();
  }
  await flush();
  assert.equal(rules.status()[0].waitingForQuiet, true, '90 seconds in: still waiting');
  assert.equal(f.commands.length, 1);
  advance(f, 31 * SEC);
  rules.onMotion(10); // still moving: the wait ends all the same
  rules.tick();
  assert.equal(rules.status()[0].waitingForQuiet, false, 'two minutes after the switch-off: over, though motion never stopped');
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands[1], 'on 1 100');
});

test('rules: a rule without a stay-off time still waits for quiet, and a new hand switch-off starts the stay-off time again', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ stayOffSeconds: 60 })]);
  rules.onLightState(1, true);
  advance(f, 5 * SEC);
  rules.onLightState(1, false);
  advance(f, 61 * SEC);
  rules.tick();
  assert.equal(rules.status()[0].waitingForQuiet, false);
  rules.onLightState(1, true); // on by hand
  advance(f, 5 * SEC);
  rules.onLightState(1, false); // off by hand again
  assert.equal(rules.status()[0].waitingForQuiet, true, 'a new wait');
  advance(f, 30 * SEC);
  rules.tick();
  assert.equal(rules.status()[0].waitingForQuiet, true, 'half of it');
  rules.setRules([rule()]); // the setting removed while waiting
  advance(f, 20 * SEC);
  rules.onMotion(10);
  rules.tick();
  assert.equal(rules.status()[0].waitingForQuiet, true, 'the wait that started keeps its length');
});

test('rules: the rules\' own off does not hold them back, and a light first seen off is not "switched off by hand"', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false); // first report: just the state
  assert.equal(rules.status()[0].waitingForQuiet, false);
  rules.onMotion(10);
  await flush();
  rules.onLightState(1, true);
  advance(f, 301 * SEC);
  rules.tick();
  await flush();
  rules.onLightState(1, false); // the echo of the rules' own off
  assert.equal(rules.status()[0].waitingForQuiet, false);
  rules.onMotion(10);
  await flush();
  assert.deepEqual(f.commands, ['on 1 100', 'off 1', 'on 1 100']);
});

test('rules: a light switched off by hand within moments of the rules switching it on is still by hand', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  rules.onLightState(1, true); // the echo
  rules.onLightState(1, false); // a person's off, straight after
  assert.equal(rules.status()[0].waitingForQuiet, true);
});

test('rules: a light whose state is not known yet is not switched on, and one command at a time is in flight', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.length, 0, 'state unknown');
  rules.onLightState(1, false);
  f.env.turnOn = async (light, b) => {
    f.commands.push(`on ${light} ${b}`);
    await new Promise((r) => setTimeout(r, 20));
  };
  rules.onMotion(10);
  rules.onMotion(10);
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.length, 1, 'motion during a command sends nothing more');
  await new Promise((r) => setTimeout(r, 40));
});

test('rules: a failed command is tried three times; a light that keeps failing is flagged once', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  f.failNext.count = 2;
  const before = f.clock.ms;
  rules.onMotion(10);
  await flush();
  assert.deepEqual(f.commands, ['on 1 100', 'on 1 100', 'on 1 100'], 'two failures, the third try works');
  assert.equal(f.clock.ms - before, 9000, 'about nine seconds of retrying');
  assert.equal(rules.status()[0].recentFailures, 0);
  rules.onLightState(1, true);
  rules.onLightState(1, false);
  for (let i = 0; i < 3; i++) {
    f.failNext.count = 3;
    f.commands.length = 0;
    rules.onLightState(1, false);
    advance(f, 301 * SEC);
    rules.tick();
    rules.onMotion(10);
    await flush();
    assert.equal(f.commands.length, 3, 'gave up after three tries');
    assert.equal(rules.status()[0].on, false, 'still off in the rules\' view');
  }
  assert.equal(rules.status()[0].recentFailures, 3);
  assert.equal(rules.status()[0].warning, true);
  assert.equal(f.logs.warn.length, 1, 'warned once');
  f.failNext.count = 3;
  advance(f, 301 * SEC);
  rules.tick();
  rules.onMotion(10);
  await flush();
  assert.equal(f.logs.warn.length, 1, 'not again for the same run of failures');
});

test('rules: changing the rules applies at once and keeps what is known about each light', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.setRules([rule({ profiles: [{ ...always, sensors: [10, 30], brightness: 40 }] })]);
  rules.onMotion(30);
  await flush();
  assert.deepEqual(f.commands, ['on 1 40']);
  rules.setRules([]);
  rules.onLightState(1, true);
  rules.onMotion(10);
  rules.tick();
  assert.deepEqual(rules.status(), []);
});

test('rules: the light\'s confirmation can arrive before the command finishes, and is still taken as the rules\' own', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  f.env.turnOn = async (light, b) => {
    f.commands.push(`on ${light} ${b}`);
    rules.onLightState(light, true); // the mesh report comes in before the command resolves
  };
  f.env.turnOff = async (light) => {
    f.commands.push(`off ${light}`);
    rules.onLightState(light, false);
  };
  rules.onMotion(10);
  await flush();
  assert.equal(rules.status()[0].origin, 'rule', 'switched on by the rules, not "by hand"');
  advance(f, 301 * SEC);
  rules.tick();
  await flush();
  assert.deepEqual(f.commands, ['on 1 100', 'off 1'], 'so it goes off after the hold time');
  assert.equal(rules.status()[0].waitingForQuiet, false, 'and the rules\' own off is not "switched off by hand"');
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.at(-1), 'on 1 100', 'the next motion switches it on again');
});

test('rules: however the settings were edited, the hold time and brightness stay within safe limits', async () => {
  for (const [hold, secondsToOff] of [[0, 30], [5, 30], [Number.NaN, 300], [1e9, 12 * 3600]] as const) {
    const f = fake();
    const rules = new MotionRules(f.env, [rule({ holdSeconds: hold, profiles: [{ ...always, brightness: hold === 0 ? 0 : 250 }] })]);
    rules.onLightState(1, false);
    rules.onMotion(10);
    await flush();
    assert.equal(f.commands[0], hold === 0 ? 'on 1 1' : 'on 1 100', 'brightness stays between 1 and 100');
    rules.onLightState(1, true);
    advance(f, (secondsToOff - 1) * SEC);
    rules.tick();
    await flush();
    assert.equal(f.commands.length, 1, `hold ${hold}: not off just before ${secondsToOff} s`);
    advance(f, 2 * SEC);
    rules.tick();
    await flush();
    assert.equal(f.commands.length, 2, `hold ${hold}: off after ${secondsToOff} s`);
  }
});

test('rules: every decision can be explained in plain words, naming the sensor and the profile', async () => {
  const f = fake();
  f.env.sensorName = (a) => (a === 10 ? 'Hallway Bedroom' : null);
  const rules = new MotionRules(f.env, [rule({ profiles: [{ ...always, name: 'Evenings' }] })]);
  assert.equal(rules.status()[0].lastDecision, null, 'nothing yet');
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  assert.match(rules.status()[0].lastDecision ?? '', /switched on at 100 %: motion at Hallway Bedroom, profile "Evenings"/);
  assert.ok(f.logs.debug.some((m) => m.includes('Hallway Bedroom') && m.includes('Evenings')), 'the log says why too');
  rules.onLightState(1, true);
  advance(f, 301 * SEC);
  rules.tick();
  await flush();
  assert.match(rules.status()[0].lastDecision ?? '', /switched off: no motion for 5 min/);
  rules.onLightState(1, false);
  rules.onLightState(1, true);
  rules.onLightState(1, false);
  assert.match(rules.status()[0].lastDecision ?? '', /switched off, not by the rules: waiting for 5 quiet minutes/);
  rules.onLightState(1, true);
  assert.match(rules.status()[0].lastDecision ?? '', /not switched on by the rules: left alone/);
});

test('rules: after a failed command the rules wait before trying again, longer each time, and never hammer a light that does not answer', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, true); // found on by hand; the rule also switches it off
  rules.setRules([rule({ offAfterManual: true })]);
  advance(f, 301 * SEC);
  f.failNext.count = 100;
  rules.tick();
  await flush();
  assert.equal(f.commands.length, 3, 'first failure: three tries');
  const waited: number[] = [];
  for (let i = 0; i < 4; i++) {
    const at = f.clock.ms;
    f.commands.length = 0;
    let t = 0;
    while (f.commands.length === 0 && t < 20 * MIN) {
      advance(f, 5 * SEC);
      t += 5 * SEC;
      rules.tick();
      await flush();
    }
    waited.push(Math.round((f.clock.ms - at) / SEC));
  }
  assert.ok(waited[0] >= 30 && waited[0] < 60 + 20, `first wait about 30 s (${waited[0]})`);
  assert.ok(waited[1] >= 60, `then at least a minute (${waited[1]})`);
  assert.ok(waited[2] >= 120, `then at least two (${waited[2]})`);
  assert.ok(waited[3] >= 300, `then at least five (${waited[3]})`);
  // One success clears it.
  f.commands.length = 0;
  f.failNext.count = 0;
  advance(f, 11 * MIN);
  rules.tick();
  await flush();
  assert.deepEqual(f.commands, ['off 1'], 'the wait is over: it tries, and works');
  rules.tick();
  await flush();
  assert.equal(f.commands.length, 1, 'and does not send it again');
});

test('rules: the wait for quiet counts from the moment of the manual off, not from the last motion (a still person who switches the light off and then walks away)', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, true); // on by hand
  advance(f, 30 * MIN); // sitting still: no motion for half an hour
  rules.tick();
  rules.onLightState(1, false); // they switch it off
  advance(f, 1 * SEC);
  rules.tick();
  assert.equal(rules.status()[0].waitingForQuiet, true, 'still waiting: the off was a second ago');
  rules.onMotion(10); // they get up and walk away
  await flush();
  assert.equal(f.commands.length, 0, 'the light does not come back on');
  advance(f, 301 * SEC);
  rules.tick();
  assert.equal(rules.status()[0].waitingForQuiet, false);
});

test('rules: a missing brightness is 100 %, and a stopped engine does nothing more', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ profiles: [{ ...always, brightness: Number.NaN }] })]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands[0], 'on 1 100');
  rules.onLightState(1, true);
  advance(f, 301 * SEC);
  rules.stop();
  rules.tick();
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.length, 1, 'nothing after stop');
});

test('rules: a command that is stopped while it retries gives up at once', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  f.failNext.count = 5;
  rules.onMotion(10);
  rules.stop();
  await flush();
  assert.ok(f.commands.length <= 1, 'no more tries once stopped');
  assert.equal(f.logs.warn.length, 0, 'and no warning for it');
});

test('rules: a command the radio reports as failed, but the light confirmed, counts as done', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  f.env.turnOn = async (light, b) => {
    f.commands.push(`on ${light} ${b}`);
    rules.onLightState(light, true); // the light confirmed...
    throw new Error('no reply'); // ...but the radio lost the answer
  };
  rules.onMotion(10);
  await flush();
  assert.equal(rules.status()[0].origin, 'rule', 'switched on by the rules');
  assert.equal(rules.status()[0].recentFailures, 0, 'not a failure');
  advance(f, 301 * SEC);
  rules.tick();
  await flush();
  assert.equal(f.commands.at(-1), 'off 1', 'so it goes off after the hold time');
});

test('rules: if someone changes the light while a command is running, their change stands', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  f.env.turnOn = async (light, b) => {
    f.commands.push(`on ${light} ${b}`);
    rules.onLightState(light, true); // the rules' own echo
    rules.onLightState(light, false); // and a person's off before the command returns
  };
  rules.onMotion(10);
  await flush();
  assert.equal(rules.status()[0].on, false, 'still off');
  assert.equal(rules.status()[0].waitingForQuiet, true);
  advance(f, 301 * SEC);
  rules.tick();
  await flush();
  assert.equal(f.commands.length, 1, 'and no pointless off command to a light that is already off');
});

test('rules: someone who walks in while the light is being switched off gets the light back', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  rules.onLightState(1, true);
  advance(f, 301 * SEC);
  f.env.turnOff = async (light) => {
    f.commands.push(`off ${light}`);
    rules.onMotion(10); // motion while the off is under way
    rules.onLightState(light, false);
  };
  rules.tick();
  await flush();
  assert.deepEqual(f.commands, ['on 1 100', 'off 1', 'on 1 100'], 'off, then on again');
});

test('rules: a clock window that is not two valid times counts as always, with one warning', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ profiles: [{ ...always, when: { kind: 'clock', from: '7pm', to: '06:00' } }] })]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.length, 1);
  assert.equal(f.logs.warn.length, 1);
  assert.match(f.logs.warn[0], /7pm/);
});

test('rules: a preview rule switches nothing, says what it would do, and keeps its own pretend state', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ preview: true })]);
  rules.onLightState(1, true); // the real light is on: a preview rule doesn't look
  rules.onMotion(10);
  await flush();
  assert.deepEqual(f.commands, []);
  let s = rules.status()[0];
  assert.equal(s.preview, true);
  assert.equal(s.on, true);
  assert.match(s.lastDecision ?? '', /would have switched on at 100 %/);
  advance(f, 299 * SEC);
  rules.tick();
  await flush();
  assert.equal(rules.status()[0].on, true);
  advance(f, 2 * SEC);
  rules.tick();
  await flush();
  assert.deepEqual(f.commands, []);
  s = rules.status()[0];
  assert.equal(s.on, false);
  assert.match(s.lastDecision ?? '', /would have switched off/);
  assert.equal(s.activity.length, 2);
  assert.match(s.activity[0], /switched off/);
});

test('rules: changing a rule between preview and live starts its state again and keeps the activity list', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ preview: true })]);
  rules.onMotion(10);
  await flush();
  rules.setRules([rule()]);
  const s = rules.status()[0];
  assert.equal(s.preview, false);
  assert.equal(s.on, null);
  assert.match(s.activity[0], /now live/);
  assert.equal(s.activity.length, 2);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  assert.deepEqual(f.commands, ['on 1 100']);
});

test('rules: only the last few decisions are kept', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ preview: true, holdSeconds: 30 })]);
  for (let i = 0; i < 8; i++) {
    advance(f, 60 * SEC);
    rules.onMotion(10);
    await flush();
    advance(f, 31 * SEC);
    rules.tick();
    await flush();
  }
  assert.equal(rules.status()[0].activity.length, 8);
});

test('rules: a command waiting to retry sends nothing once its rule has become a preview or was removed', async () => {
  for (const next of [[rule({ preview: true })], []]) {
    const f = fake();
    f.failNext.count = 1;
    const rules = new MotionRules(f.env, [rule()], { retryPausesMs: [3000] });
    rules.onLightState(1, false);
    let swapped = false;
    const sleep = f.env.sleep;
    f.env.sleep = async (ms) => {
      if (!swapped) {
        swapped = true;
        rules.setRules(next);
      }
      await sleep(ms);
    };
    rules.onMotion(10);
    await flush();
    await flush();
    assert.deepEqual(f.commands, ['on 1 100']); // only the first, failed try
  }
});

test('rules: a live rule can become a preview, and a preview vacancy rule decides nothing', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.setRules([rule({ preview: true })]);
  assert.equal(rules.status()[0].preview, true);
  assert.match(rules.status()[0].activity[0], /now in test mode/);
  rules.setRules([rule({ preview: true, mode: 'vacancy' })]);
  rules.onMotion(10);
  await flush();
  assert.deepEqual(f.commands, []);
  assert.equal(rules.status()[0].activity.length, 1); // only the note about becoming a preview
  assert.equal(rules.status()[0].on, false);
});

test('rules: a profile can be limited to days of the week; a window past midnight counts for the day it started', async () => {
  const f = fake();
  let day = 6; // Saturday
  f.env.localDay = () => day;
  const weekend: Profile = { name: 'weekend', sensors: [10], when: { kind: 'clock', from: '22:00', to: '06:00' }, brightness: 20, days: [5, 6] };
  const rules = new MotionRules(f.env, [rule({ profiles: [weekend, { ...always, brightness: 80 }] })]);
  rules.onLightState(1, false);
  f.clock.minutes = 23 * 60;
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.at(-1), 'on 1 20', 'Saturday night');
  rules.onLightState(1, true);
  rules.onLightState(1, false);
  advance(f, 301 * SEC);
  day = 0; // Sunday, 01:00: the Saturday-night window is still running
  f.clock.minutes = 60;
  rules.tick(); // the quiet time after the switch-off by hand is over
  const sent = f.commands.length;
  rules.onMotion(10);
  await flush();
  assert.deepEqual(f.commands.slice(sent), ['on 1 20'], 'after midnight still counts for Saturday');
  rules.onLightState(1, true);
  rules.onLightState(1, false);
  advance(f, 301 * SEC);
  day = 0;
  f.clock.minutes = 23 * 60; // Sunday night: not a listed day
  rules.tick();
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.at(-1), 'on 1 80', 'Sunday night falls to the next profile');
});

test('rules: a sunset to sunrise line limited to days counts its small hours for the evening it started', async () => {
  const f = fake();
  let day = 6; // Saturday
  f.env.localDay = () => day;
  const satNight: Profile = { name: 'Saturday night', sensors: [10], when: { kind: 'sun' }, brightness: 20, days: [6] };
  const rules = new MotionRules(f.env, [rule({ profiles: [satNight, { ...always, brightness: 80 }] })]);
  rules.onLightState(1, false);
  f.clock.dark = true;
  f.clock.minutes = 21 * 60; // Saturday 21:00
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.at(-1), 'on 1 20', 'Saturday evening');
  rules.onLightState(1, true);
  rules.onLightState(1, false);
  advance(f, 301 * SEC);
  day = 0; // Sunday 02:00, still dark: the Saturday night
  f.clock.minutes = 2 * 60;
  rules.tick();
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.at(-1), 'on 1 20', 'after midnight still counts for Saturday');
  rules.onLightState(1, true);
  rules.onLightState(1, false);
  advance(f, 301 * SEC);
  f.clock.minutes = 21 * 60; // Sunday evening: not a listed day
  rules.tick();
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.at(-1), 'on 1 80', 'Sunday night falls to the next line');
  rules.onLightState(1, true);
  rules.onLightState(1, false);
  advance(f, 301 * SEC);
  day = 6; // a Saturday morning before sunrise belongs to Friday night
  f.clock.minutes = 5 * 60;
  rules.tick();
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.at(-1), 'on 1 80', 'Saturday 05:00 is Friday night');
});

test('rules: days on a sunset to sunrise line with the place unknown, and on a sunrise to sunset line, count the calendar day', async () => {
  const f = fake();
  let day = 0; // Sunday
  f.env.localDay = () => day;
  const sat = (kind: 'sun' | 'day'): Profile => ({ name: 'Saturday', sensors: [10], when: { kind }, brightness: 20, days: [6] });
  for (const kind of ['sun', 'day'] as const) {
    const rules = new MotionRules(f.env, [rule({ profiles: [sat(kind), { ...always, brightness: 80 }] })]);
    rules.onLightState(1, false);
    f.clock.dark = null; // place unknown: the window counts as always, and the day is the day it is
    f.clock.minutes = 2 * 60;
    day = 0;
    const sent = f.commands.length;
    rules.onMotion(10);
    await flush();
    assert.deepEqual(f.commands.slice(sent), ['on 1 80'], `${kind}: Sunday 02:00 is Sunday`);
    rules.onLightState(1, true);
    rules.stop();
  }
  // Sunrise to sunset in daylight on Saturday morning: Saturday.
  const rules = new MotionRules(f.env, [rule({ profiles: [sat('day'), { ...always, brightness: 80 }] })]);
  rules.onLightState(1, false);
  f.clock.dark = false;
  f.clock.minutes = 9 * 60;
  day = 6;
  const sent = f.commands.length;
  rules.onMotion(10);
  await flush();
  assert.deepEqual(f.commands.slice(sent), ['on 1 20']);
});

test('rules: dim before off dims first, motion brings the light back, otherwise it goes off after the dim time', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ dim: { percent: 20, seconds: 30 }, profiles: [{ ...always, brightness: 80 }] })]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.at(-1), 'on 1 80');
  rules.onLightState(1, true);
  advance(f, 301 * SEC);
  rules.tick();
  await flush();
  assert.equal(f.commands.at(-1), 'on 1 20', 'dimmed first, not off');
  advance(f, 10 * SEC);
  rules.onMotion(10);
  rules.tick();
  await flush();
  assert.equal(f.commands.at(-1), 'on 1 80', 'motion while dimmed: back to the brightness it had');
  advance(f, 301 * SEC);
  rules.tick();
  await flush();
  assert.equal(f.commands.at(-1), 'on 1 20');
  advance(f, 20 * SEC);
  rules.tick();
  await flush();
  assert.equal(f.commands.at(-1), 'on 1 20', 'not off yet');
  advance(f, 11 * SEC);
  rules.tick();
  await flush();
  assert.equal(f.commands.at(-1), 'off 1', 'off after the dim time');
});

test('rules: a light that was on already, or is switched off by hand while dimmed, is not dimmed or restored', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ offAfterManual: true, dim: { percent: 20, seconds: 30 } })]);
  rules.onLightState(1, true); // found on: not switched on by the rules
  advance(f, 301 * SEC);
  rules.tick();
  await flush();
  assert.equal(f.commands.at(-1), 'off 1', 'no known brightness to come back to: straight off');
});

test('rules: "Test this rule" acts as if motion was seen, whichever sensor, with the line that fits now', async () => {
  const f = fake();
  const night: Profile = { name: 'night', sensors: [10, 11], when: { kind: 'clock', from: '22:00', to: '06:00' }, brightness: 50 };
  const rules = new MotionRules(f.env, [rule({ profiles: [night, { ...always, sensors: [10] }] })]);
  rules.onLightState(1, false);
  f.clock.minutes = 12 * 60;
  assert.match(rules.test(1), /switching on at 100 %/, 'the daytime line, though the sensor is none of the test\'s business');
  await flush();
  assert.deepEqual(f.commands, ['on 1 100']);
  rules.onLightState(1, true);
  advance(f, 301 * SEC);
  rules.tick();
  await flush();
  assert.deepEqual(f.commands, ['on 1 100', 'off 1'], 'and the quiet time switches it off again');
  rules.onLightState(1, false);
  f.clock.minutes = 23 * 60;
  rules.test(1);
  await flush();
  assert.equal(f.commands.at(-1), 'on 1 50', 'the night line at night');
});

test('rules: "Test this rule" says so when no line fits, when the light is on, and for a vacancy rule', async () => {
  const f = fake();
  const day: Profile = { name: 'day', sensors: [10], when: { kind: 'clock', from: '08:00', to: '22:00' }, brightness: 100 };
  const rules = new MotionRules(f.env, [rule({ profiles: [day] }), rule({ light: 2, name: 'Vac', mode: 'vacancy' })]);
  rules.onLightState(1, false);
  rules.onLightState(2, false);
  f.clock.minutes = 3 * 60;
  assert.match(rules.test(1), /no line fits/);
  assert.match(rules.test(2), /nothing to test/);
  assert.match(rules.test(99), /no rule/);
  await flush();
  assert.deepEqual(f.commands, [], 'nothing switched');
  f.clock.minutes = 12 * 60;
  rules.onLightState(1, true);
  assert.match(rules.test(1), /already on/);
  await flush();
  assert.deepEqual(f.commands, []);
  assert.match(rules.status()[0].lastDecision ?? '', /test: it is already on/);
});

test('rules: "Test this rule" on a preview rule really switches the light on, and off after the quiet time, and then the preview switches nothing again', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ preview: true })]);
  rules.test(1);
  await flush();
  assert.deepEqual(f.commands, ['on 1 100'], 'a real command, though the rule is a preview');
  advance(f, 301 * SEC);
  rules.tick();
  await flush();
  assert.deepEqual(f.commands, ['on 1 100', 'off 1'], 'and the real switch off');
  rules.onMotion(10);
  await flush();
  assert.deepEqual(f.commands, ['on 1 100', 'off 1'], 'a walk past is a preview again');
  assert.match(rules.status()[0].lastDecision ?? '', /would have switched on/);
});

test('rules: a failed test switch-on leaves a preview rule a preview', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ preview: true })], { retryPausesMs: [] });
  f.failNext.count = 5;
  rules.test(1);
  await flush();
  assert.deepEqual(f.commands, ['on 1 100']);
  f.failNext.count = 0;
  advance(f, 700 * SEC);
  rules.onMotion(10);
  rules.tick();
  await flush();
  assert.deepEqual(f.commands, ['on 1 100'], 'no real command after the failure');
});

// A light the rules think is on is asked for its state: a switch-off whose message was lost is found.
function withReads(f: Fake, answer: (light: number) => Promise<void> | void) {
  const reads: number[] = [];
  f.env.readLight = async (light) => {
    reads.push(light);
    await answer(light);
  };
  return reads;
}

test('rules: motion at a light thought to be on asks it; a light found off counts as switched off by hand, and the stay-off time then applies', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ stayOffSeconds: 60 })]);
  const reads = withReads(f, () => rules.onLightState(1, false)); // it was off all along: the message was missed
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  rules.onLightState(1, true); // the rules' own on, heard
  advance(f, 40 * SEC);
  rules.onMotion(10);
  await flush();
  assert.deepEqual(reads, [1, 1]);
  assert.equal(rules.status()[0].on, false);
  assert.equal(rules.status()[0].waitingForQuiet, true);
  assert.ok(rules.status()[0].activity.some((a) => /found off when its state was asked for/.test(a)), rules.status()[0].activity.join(' | '));
  advance(f, 61 * SEC);
  rules.tick();
  rules.onMotion(10);
  await flush();
  assert.equal(f.commands.at(-1), 'on 1 100', 'after the stay-off time motion switches it on again');
});

test('rules: asking the light is limited to once in 30 seconds, and a read that gets no answer changes nothing', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  const reads = withReads(f, () => { throw new Error('no reply'); });
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  rules.onLightState(1, true);
  advance(f, 31 * SEC); // a full 30 s since the light came on is not needed: the rules have not read yet
  rules.onMotion(10);
  await flush();
  advance(f, 5 * SEC);
  rules.onMotion(10);
  await flush();
  assert.equal(reads.length, 1, 'two motions 5 s apart: one read');
  assert.equal(rules.status()[0].on, true, 'no answer: still thought to be on');
  advance(f, 30 * SEC);
  rules.onMotion(10);
  await flush();
  assert.equal(reads.length, 2);
});

test('rules: before the quiet time switches a light off it is asked; found off, no command is sent', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  let off = true;
  const reads = withReads(f, () => { if (off) rules.onLightState(1, false); });
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  rules.onLightState(1, true);
  advance(f, 301 * SEC);
  rules.tick();
  await flush();
  assert.deepEqual(reads, [1, 1]);
  assert.equal(f.commands.filter((c) => c.startsWith('off')).length, 0, 'it was off already: nothing sent');
  assert.equal(rules.status()[0].on, false);
  off = false;
});

test('rules: before the quiet time switches a light off, a light that answers "on" is switched off at the next look', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  const reads = withReads(f, () => rules.onLightState(1, true));
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  rules.onLightState(1, true);
  advance(f, 301 * SEC);
  rules.tick(); // asks
  await flush();
  assert.equal(f.commands.filter((c) => c.startsWith('off')).length, 0);
  advance(f, 1 * SEC);
  rules.tick(); // read recently: goes ahead
  await flush();
  assert.equal(reads.length, 1);
  assert.equal(f.commands.at(-1), 'off 1');
});

test('rules: a rule in test mode and an environment that cannot read lights never ask', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ preview: true })]);
  const reads = withReads(f, () => undefined);
  rules.onMotion(10);
  advance(f, 400 * SEC);
  rules.tick();
  await flush();
  assert.equal(reads.length, 0);
  const g = fake();
  const plain = new MotionRules(g.env, [rule()]);
  plain.onLightState(1, false);
  plain.onMotion(10);
  await flush();
  plain.onLightState(1, true); // the rules' own on
  advance(g, 400 * SEC);
  plain.tick();
  await flush();
  assert.equal(g.commands.at(-1), 'off 1', 'no readLight: as before');
});

test('rules: a first "off" answer is not believed: asked once more, an "on" answer changes nothing', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  let n = 0;
  const reads = withReads(f, () => rules.onLightState(1, ++n === 1 ? false : true)); // the first answer is false
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  rules.onLightState(1, true);
  advance(f, 40 * SEC);
  rules.onMotion(10);
  await flush();
  assert.deepEqual(reads, [1, 1], 'asked twice');
  const st = rules.status()[0];
  assert.equal(st.on, true, 'still on');
  assert.equal(st.waitingForQuiet, false, 'not counted as switched off by hand');
  assert.ok(!st.activity.some((a) => /found off|switched off, not by the rules/.test(a)), st.activity.join(' | '));
});

test('rules: two "off" answers in a row count as off; no answer to the second ask leaves the light believed on', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  let n = 0;
  const reads = withReads(f, () => {
    if (++n === 1) rules.onLightState(1, false);
    else throw new Error('no reply');
  });
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  rules.onLightState(1, true);
  advance(f, 40 * SEC);
  rules.onMotion(10);
  await flush();
  assert.deepEqual(reads, [1, 1]);
  assert.equal(rules.status()[0].on, true, 'no second answer: still believed on');
  // and a later pair of real offs does count
  advance(f, 40 * SEC);
  n = -10;
  const again = withReads(f, () => rules.onLightState(1, false));
  rules.onMotion(10);
  await flush();
  assert.deepEqual(again, [1, 1]);
  assert.equal(rules.status()[0].on, false);
});

// A Brilliant switch fades in and reports "on" only when the fade ends: a read meanwhile answers "off" (seen live,
// 20 Dec 2026: "thought to be on but is off", then "on" a second later, logged as a false report).
test('rules: while the rules wait for a switch-on to be reported, the light is not asked, and an "off" answer is not believed', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  const reads = withReads(f, () => rules.onLightState(1, false)); // still fading in: answers "off"
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  assert.deepEqual(f.commands, ['on 1 100']);
  advance(f, 1 * SEC);
  rules.onMotion(10); // the sensor repeats its "motion" a second later
  await flush();
  assert.deepEqual(reads, [], 'not asked while its own "on" is awaited');
  rules.onLightState(1, true); // the fade ends: its "on"
  const s = rules.status()[0];
  assert.equal(s.on, true);
  assert.equal(s.origin, 'rule', 'still switched on by the rules');
  assert.equal(s.waitingForQuiet, false);
  assert.ok(!s.activity.some((a) => /found off|not by the rules/.test(a)), s.activity.join(' | '));
  advance(f, 301 * SEC);
  reads.length = 0;
  f.env.readLight = async () => rules.onLightState(1, true);
  rules.tick();
  await flush();
  advance(f, 1 * SEC);
  rules.tick();
  await flush();
  assert.equal(f.commands.at(-1), 'off 1', 'the rules still switch it off after the quiet time');
});

test('rules: an "off" answer to a read sent while the switch-on is awaited is ignored, though the read itself was out', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  // A read that was already out (as if sent by another path) answers "off" twice during the fade.
  f.env.readLight = async () => {};
  (rules as unknown as { states: Map<number, { reading: boolean }> }).states.get(1)!.reading = true;
  rules.onLightState(1, false);
  rules.onLightState(1, false);
  assert.equal(rules.status()[0].on, true, 'two "off" answers during the fade: still on');
  rules.onLightState(1, true);
  assert.equal(rules.status()[0].origin, 'rule');
});

test('rules: the wall switch turning the light off while its switch-on is awaited is believed at once', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  withReads(f, () => undefined);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  advance(f, 2 * SEC);
  rules.onLightState(1, false); // the light's own report, not an answer to a read
  const s = rules.status()[0];
  assert.equal(s.on, false);
  assert.equal(s.waitingForQuiet, true, 'switched off by hand: waits for quiet as before');
});

test('rules: when a switch-on is never reported, the light is asked again once the wait is over, and "off" is then believed', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  const reads = withReads(f, () => rules.onLightState(1, false));
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  advance(f, 10 * SEC);
  rules.onMotion(10);
  await flush();
  assert.equal(reads.length, 0, 'within the 15 s wait: not asked');
  advance(f, 21 * SEC);
  rules.onMotion(10);
  await flush();
  assert.equal(reads.length, 2, 'asked, and the first "off" checked once more');
  assert.equal(rules.status()[0].on, false, 'two "off" answers after the wait: it is off');
});

test('rules: dimming a light that is already on does not stop the rules asking it, and an "off" answer then counts', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ dim: { percent: 20, seconds: 30 } })]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  rules.onLightState(1, true);
  advance(f, 301 * SEC);
  f.env.readLight = async () => rules.onLightState(1, true);
  rules.tick(); // asks first
  await flush();
  advance(f, 1 * SEC);
  rules.tick(); // dims
  await flush();
  assert.equal(f.commands.at(-1), 'on 1 20');
  const reads = withReads(f, () => rules.onLightState(1, false)); // switched off at the wall, message lost
  advance(f, 31 * SEC);
  rules.onMotion(10);
  await flush();
  assert.equal(reads.length, 2, 'asked straight away, not held back as if fading in');
  assert.equal(rules.status()[0].on, false);
});
