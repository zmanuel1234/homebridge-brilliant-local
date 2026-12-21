// Property tests of the motion rules engine: fast-check drives the real engine with a fake clock and a fake light
// through thousands of random sequences of motion, reports (some lost), switching by hand and Home's slider, and
// checks after every step that what it sent keeps the promises below. The pure parts are proved in Lean
// (proofs/rules); this covers what depends on timing and on the order things arrive in. See proofs/README.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import { MotionRules, type LightMode, type LightRule, type Profile, type RulesEnv } from '../src/rules/engine.js';
import { curveLevel, EASES, SCALES, type Smoothing } from '../src/rules/curve.js';

const SEC = 1000;
const MIN = 60 * SEC;
// More runs in CI (PROPERTY_RUNS=...), a quick check by default.
const RUNS = Number(process.env.PROPERTY_RUNS ?? 1000);
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
};

interface Cmd {
  at: number;
  light: number;
  kind: 'on' | 'off' | 'set';
  level?: number;
  /** The event (its index in the sequence) during which it was sent. */
  event: number;
  /** Whether the light was on just before (an "on" to a light that is on changes its level: dimming, or back from it). */
  wasOn: boolean;
}

/** A fake house: lights that do what they are told, a clock that starts on a Sunday at midnight, and a log of commands. */
class World {
  t = 7 * 24 * 60 * MIN; // a Sunday, 00:00
  event = -1;
  readonly on = new Map<number, boolean>();
  readonly level = new Map<number, number>();
  readonly cmds: Cmd[] = [];
  /** The engine, to deliver the lights' reports to. */
  rules: MotionRules | null = null;
  /** While true, a light's answer to a read is lost (the read fails), as on a bad radio day. */
  radioBad = false;
  /** Asked before each level set: true makes it fail without reaching the light. */
  failSet: () => boolean = () => false;
  readonly env: RulesEnv;
  constructor() {
    // A light answers a read (and a command's read-back) with a report, which arrives before the call returns, as
    // with the mesh client; on a bad radio the answer is lost and the call fails.
    const answer = async (light: number): Promise<void> => {
      if (this.radioBad) {
        await new Promise<void>((r) => setImmediate(r));
        throw new Error('no answer');
      }
      const on = this.on.get(light) === true;
      await new Promise<void>((r) => setImmediate(r));
      this.rules?.onLightState(light, on);
    };
    const send = (light: number, kind: Cmd['kind'], level?: number) => this.cmds.push({ at: this.t, light, kind, level, event: this.event, wasOn: this.on.get(light) === true });
    this.env = {
      now: () => this.t,
      localMinutes: (ms) => Math.floor(ms / MIN) % 1440,
      localDay: (ms) => Math.floor(ms / (1440 * MIN)) % 7,
      isDark: (ms) => {
        const m = Math.floor(ms / MIN) % 1440;
        return m >= 18 * 60 || m < 6 * 60;
      },
      turnOn: async (light, brightness) => {
        send(light, 'on', brightness);
        this.on.set(light, true);
        this.level.set(light, brightness);
        await answer(light).catch(() => undefined); // read back, as the runner does
      },
      turnOff: async (light) => {
        send(light, 'off');
        this.on.set(light, false);
      },
      readLight: (light) => answer(light),
      readLevel: async (light) => this.level.get(light) ?? 100,
      setLevel: async (light, percent) => {
        if (this.failSet()) throw new Error('no answer');
        send(light, 'set', percent);
        this.on.set(light, true); // a level set switches an off light on, as on the mesh
        this.level.set(light, percent);
      },
      sleep: async (ms) => {
        this.t += ms;
      },
      log: { debug() {}, info() {}, warn() {} },
    };
  }
}

type Ev =
  | { kind: 'wait'; ms: number }
  | { kind: 'tick' }
  | { kind: 'motion'; sensor: number }
  | { kind: 'radio'; bad: boolean }
  | { kind: 'handOn'; light: number; level: number }
  | { kind: 'handOff'; light: number }
  | { kind: 'slider'; light: number; level: number };

const HOLD = 120; // seconds

const eventArb = (lights: number[], sensors: number[]): fc.Arbitrary<Ev> =>
  fc.oneof(
    { weight: 4, arbitrary: fc.integer({ min: 0, max: 3 * HOLD * SEC }).map((ms): Ev => ({ kind: 'wait', ms })) },
    { weight: 3, arbitrary: fc.integer({ min: 0, max: 5 * SEC }).map((ms): Ev => ({ kind: 'wait', ms })) },
    // Waits around the quiet time, where an early or late switch-off would show.
    { weight: 3, arbitrary: fc.constantFrom(HOLD * SEC / 2, HOLD * SEC - SEC, HOLD * SEC, HOLD * SEC + SEC, 30 * SEC).map((ms): Ev => ({ kind: 'wait', ms })) },
    { weight: 4, arbitrary: fc.constant<Ev>({ kind: 'tick' }) },
    { weight: 4, arbitrary: fc.constantFrom(...sensors).map((sensor): Ev => ({ kind: 'motion', sensor })) },
    { weight: 1, arbitrary: fc.boolean().map((bad): Ev => ({ kind: 'radio', bad })) },
    { weight: 2, arbitrary: fc.record({ light: fc.constantFrom(...lights), level: fc.integer({ min: 1, max: 100 }) }).map((r): Ev => ({ kind: 'handOn', ...r })) },
    { weight: 2, arbitrary: fc.constantFrom(...lights).map((light): Ev => ({ kind: 'handOff', light })) },
    { weight: 1, arbitrary: fc.record({ light: fc.constantFrom(...lights), level: fc.integer({ min: 1, max: 100 }) }).map((r): Ev => ({ kind: 'slider', ...r })) },
  );

/** Runs a sequence and calls `check` after every event. */
async function run(world: World, rules: MotionRules, events: Ev[], check: (ev: Ev, i: number) => void): Promise<void> {
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    world.event = i;
    switch (ev.kind) {
      case 'wait':
        world.t += ev.ms;
        break;
      case 'tick':
        rules.tick();
        break;
      case 'motion':
        rules.onMotion(ev.sensor);
        break;
      case 'radio':
        world.radioBad = ev.bad;
        break;
      case 'handOn':
        if (world.on.get(ev.light) !== true) {
          world.on.set(ev.light, true);
          world.level.set(ev.light, ev.level);
          rules.onLightState(ev.light, true);
        }
        break;
      case 'handOff':
        if (world.on.get(ev.light) === true) {
          world.on.set(ev.light, false);
          rules.onLightState(ev.light, false);
        }
        break;
      case 'slider':
        rules.noteHomeLevel(ev.light);
        if (world.on.get(ev.light) === true) world.level.set(ev.light, ev.level);
        break;
    }
    await flush();
    check(ev, i);
  }
}

const profile = (sensors: number[], brightness = 80): Profile => ({ name: 'any', sensors, when: { kind: 'always' }, brightness });
const ruleFor = (light: number, sensors: number[], over: Partial<LightRule> = {}): LightRule => ({
  light,
  name: `light ${light}`,
  mode: 'auto',
  holdSeconds: HOLD,
  offAfterManual: false,
  profiles: [profile(sensors)],
  ...over,
});

/**
 * Promises 4 to 8 at once, for three lights: light 1 (sensors 10, 11) with the mode and options drawn, light 2
 * (sensor 20, auto) and light 3 (sensor 10, test mode).
 */
test('properties: switching on and off keeps its promises in any order of events', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom<LightMode>('auto', 'vacancy', 'onOnly'),
      fc.boolean(),
      fc.option(fc.integer({ min: 30, max: 400 }), { nil: undefined }),
      fc.option(fc.record({ percent: fc.integer({ min: 1, max: 90 }), seconds: fc.constantFrom(5, 30, 60) }), { nil: undefined }),
      fc.array(eventArb([1, 2, 3], [10, 11, 20, 99]), { minLength: 1, maxLength: 60 }),
      async (mode, offAfterManual, stayOffSeconds, dim, events) => {
        const world = new World();
        const rules = new MotionRules(world.env, [
          ruleFor(1, [10, 11], { mode, offAfterManual, stayOffSeconds, dim }),
          ruleFor(2, [20]),
          ruleFor(3, [10], { preview: true }),
        ], { retryPausesMs: [], echoMs: 15 * SEC });
        world.rules = rules;
        for (const light of [1, 2, 3]) {
          world.on.set(light, false);
          rules.onLightState(light, false);
        }
        // What the test knows, from the events alone (not from the engine).
        const lastMotion = new Map<number, number>([[1, -Infinity], [2, -Infinity]]);
        const cameOn = new Map<number, number>([[1, -Infinity], [2, -Infinity]]);
        const handOffAt = new Map<number, number>([[1, -Infinity], [2, -Infinity]]);
        const byHand = new Map<number, boolean>([[1, false], [2, false]]); // on, and switched on by hand since the rules last did
        let dimmedAt: number | null = null; // light 1, dimmed by the rules before going off
        let dimmedBeforeOff: number | null = null; // as it was before a switch-off by hand (put back if that was a false report)
        let sent = 0;
        // Promise 7 needs the engine to hear the switch-off by hand: its first "off" answer to its own read is checked by
        // asking again, and on a bad radio that answer can be lost (then it keeps believing the light is on, by design).
        let radioEverBad = false;
        let wasOn = new Map<number, boolean>();
        await run(world, rules, events, (ev) => {
          const now = world.t;
          if (world.radioBad) radioEverBad = true;
          const before = wasOn;
          wasOn = new Map([1, 2].map((l) => [l, world.on.get(l) === true]));
          // A hand event on a light already in that state does nothing (run() skips it).
          if ((ev.kind === 'handOn' && before.get(ev.light) === true) || (ev.kind === 'handOff' && before.get(ev.light) !== true)) ev = { kind: 'tick' };
          if (ev.kind === 'motion') {
            if (ev.sensor === 10 || ev.sensor === 11) lastMotion.set(1, now);
            if (ev.sensor === 20) lastMotion.set(2, now);
          }
          if (ev.kind === 'handOn' && (ev.light === 1 || ev.light === 2)) {
            // An "off" and "on" again within 3 s is a false report: the rules carry on as before it.
            const flicker = now - handOffAt.get(ev.light)! <= 3 * SEC;
            // (Then it also still counts the quiet time from when the light first came on.)
            if (!flicker) {
              byHand.set(ev.light, true);
              cameOn.set(ev.light, now);
            } else if (ev.light === 1) dimmedAt = dimmedBeforeOff;
          }
          if (ev.kind === 'handOff' && (ev.light === 1 || ev.light === 2)) {
            handOffAt.set(ev.light, now);
            byHand.set(ev.light, false);
            if (ev.light === 1) {
              dimmedBeforeOff = dimmedAt;
              dimmedAt = null;
            }
          }
          for (const c of world.cmds.slice(sent)) {
            const what = `${c.kind} ${c.light} at ${c.at} (event ${c.event}: ${JSON.stringify(events[c.event])})`;
            // 8: a rule in test mode never sends anything.
            assert.notEqual(c.light, 3, `test mode sent ${what}`);
            const rule = c.light === 1 ? { mode, offAfterManual, stay: stayOffSeconds } : { mode: 'auto' as LightMode, offAfterManual: false, stay: undefined };
            if (c.kind === 'off') {
              // 6: an "on only" rule never switches off.
              assert.notEqual(rule.mode, 'onOnly', `on only switched off: ${what}`);
              // 4: never early: the quiet time has passed since the last motion and since the light came on.
              assert.ok(c.at - lastMotion.get(c.light)! >= HOLD * SEC, `off before the quiet time after motion: ${what}`);
              assert.ok(c.at - cameOn.get(c.light)! >= HOLD * SEC, `off before the quiet time after it came on: ${what}`);
              // 5: a light switched on by hand is left on, unless vacancy or "also when on by hand".
              if (byHand.get(c.light)) assert.ok(rule.mode === 'vacancy' || rule.offAfterManual, `switched off a light on by hand: ${what}`);
            }
            if (c.kind === 'on' && c.wasOn) {
              // A level change by the rules on a light that is on: dimming before off, or back from it (light 1 only).
              assert.equal(c.light, 1, `a level change without dimming: ${what}`);
              assert.ok(dim !== undefined, `a level change without dimming: ${what}`);
              if (dimmedAt === null) {
                // Dimming: like a switch-off, never before the quiet time, and only to a lower level.
                assert.equal(c.level, dim.percent, `dimmed to ${c.level}, not ${dim.percent}: ${what}`);
                assert.ok(c.at - lastMotion.get(1)! >= HOLD * SEC && c.at - cameOn.get(1)! >= HOLD * SEC, `dimmed before the quiet time: ${what}`);
                if (byHand.get(1)) assert.ok(rule.mode === 'vacancy' || rule.offAfterManual, `dimmed a light on by hand: ${what}`);
                assert.notEqual(rule.mode, 'onOnly', `on only dimmed: ${what}`);
                dimmedAt = c.at;
              } else {
                // Back from dimming: only because someone moved within the quiet time.
                assert.ok(c.at - lastMotion.get(1)! < HOLD * SEC, `back from dimming without motion: ${what}`);
                dimmedAt = null;
              }
              continue;
            }
            if (c.kind === 'off' && c.light === 1 && dimmedAt !== null) {
              // Off after dimming: only once it has been dimmed for the dim time.
              assert.ok(c.at - dimmedAt >= dim!.seconds * SEC, `off ${(c.at - dimmedAt) / SEC} s after dimming, not ${dim!.seconds}: ${what}`);
            }
            if (c.kind === 'on') {
              // 6: a vacancy rule never switches on.
              assert.notEqual(rule.mode, 'vacancy', `vacancy switched on: ${what}`);
              // 8: only motion from the light's own sensors switches it on (the same event, or the switch-off it interrupted).
              const ev2 = events[c.event];
              const own = c.light === 1 ? [10, 11] : [20];
              const fromMotion = ev2.kind === 'motion' && own.includes(ev2.sensor);
              const reOn = world.cmds.some((o) => o.light === c.light && o.kind === 'off' && o.event === c.event);
              assert.ok(fromMotion || reOn, `switched on without its own sensor's motion: ${what}`);
              // 7: after a switch-off by hand, not on again before the stay-off time (or at least the quiet time).
              const wait = (rule.stay !== undefined ? rule.stay : HOLD) * SEC;
              if (!radioEverBad) assert.ok(c.at - handOffAt.get(c.light)! >= wait, `on again too soon after a switch-off by hand: ${what}`);
              byHand.set(c.light, false);
              cameOn.set(c.light, c.at);
            }
            if (c.kind === 'off') byHand.set(c.light, false);
            if (c.light === 1 && (c.kind === 'off' || (c.kind === 'on' && !c.wasOn))) dimmedAt = null;
            assert.notEqual(c.kind, 'set', `a level was set without a gradual change or hand-on level: ${what}`);
          }
          sent = world.cmds.length;
        });
      },
    ),
    { numRuns: RUNS },
  );
});

/** 9 to 12 on the curve itself: every scale and easing. */
test('properties: a gradual change curve stays between the two levels, moves one way, and ends on the new level', async () => {
  await fc.assert(
    fc.property(
      fc.constantFrom(...SCALES),
      fc.constantFrom(...EASES),
      fc.integer({ min: 1, max: 6 }),
      fc.integer({ min: 1, max: 100 }),
      fc.integer({ min: 1, max: 100 }),
      fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { minLength: 2, maxLength: 20 }),
      (scale, ease, power, from, to, fractions) => {
        const sm: Smoothing = { scale, ease, power, stepSeconds: 10 };
        const sorted = [...fractions].sort((a, b) => a - b);
        let prev = from;
        for (const f of sorted) {
          const v = curveLevel(sm, from, to, f);
          assert.ok(Number.isInteger(v) && v >= 1 && v <= 100, `level ${v} out of 1..100`);
          assert.ok(v >= Math.min(from, to) && v <= Math.max(from, to), `level ${v} outside ${from}..${to} at ${f}`);
          assert.ok(to >= from ? v >= prev : v <= prev, `went back from ${prev} to ${v} at ${f} (${from} to ${to})`);
          prev = v;
        }
        assert.equal(curveLevel(sm, from, to, 1), to);
      },
    ),
    { numRuns: RUNS * 10 },
  );
});

/**
 * 9 to 13 on the engine: a light on at one line's level when the time line changes. Every step it sends is between the
 * two levels, moves toward the new one, is no bigger than the largest step (but the last), and the light ends on the new
 * level within the change minutes; a level chosen in Home stops the change for good.
 */
test('properties: a gradual change on the engine moves step by step to the new level and leaves a level chosen in Home alone', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 100 }),
      fc.integer({ min: 1, max: 100 }),
      fc.integer({ min: 1, max: 20 }),
      fc.constantFrom(...SCALES),
      fc.constantFrom(...EASES),
      fc.option(fc.integer({ min: 1, max: 20 }), { nil: undefined }),
      fc.integer({ min: 5, max: 60 }),
      // The rules look every second; now and then the Pi is busy for a few seconds.
      fc.array(fc.oneof({ weight: 5, arbitrary: fc.constant(1) }, { weight: 1, arbitrary: fc.integer({ min: 2, max: 8 }) }), { minLength: 1500, maxLength: 1500 }),
      fc.option(fc.integer({ min: 0, max: 900 }), { nil: undefined }),
      fc.array(fc.boolean(), { maxLength: 40 }),
      async (a, b, minutes, scale, ease, maxStep, stepSeconds, waits, sliderAt, fails) => {
        fc.pre(Math.abs(a - b) > 2);
        const world = new World();
        world.t += 21 * 60 * MIN + 50 * MIN; // Sunday 21:50; the line changes at 22:00
        const evening: Profile = { name: 'evening', sensors: [10], when: { kind: 'clock', from: '06:00', to: '22:00' }, brightness: a };
        const night: Profile = { name: 'night', sensors: [10], when: { kind: 'clock', from: '22:00', to: '06:00' }, brightness: b };
        const changeAt = world.t + 10 * MIN;
        const rule = ruleFor(1, [10], { holdSeconds: 12 * 3600, rampMinutes: minutes, smoothing: { scale, ease, power: 2, stepSeconds, maxStep }, profiles: [evening, night] });
        const rules = new MotionRules(world.env, [rule], { retryPausesMs: [] });
        world.rules = rules;
        // Some steps fail on the radio while the change runs (none after it: then the last step must land).
        let tries = 0;
        world.failSet = () => world.t < changeAt + minutes * MIN && fails[tries++ % Math.max(1, fails.length)] === true;
        world.on.set(1, false);
        rules.onLightState(1, false);
        rules.onMotion(10);
        await flush();
        rules.onLightState(1, true);
        assert.equal(world.level.get(1), a);
        const endAt = changeAt + minutes * MIN;
        let prev = a;
        let slid: number | null = null;
        let sent = world.cmds.length;
        for (let i = 0; world.t < endAt + 3 * MIN && i < waits.length; i++) {
          world.t += waits[i] * SEC;
          if (sliderAt !== undefined && slid === null && i === sliderAt) {
            slid = world.t;
            rules.noteHomeLevel(1);
            // A level clearly not the rule's (the rules take a level within 2 % of theirs as their own).
            world.level.set(1, a <= 50 ? 95 : 5);
          }
          rules.tick();
          await flush();
          for (const c of world.cmds.slice(sent)) {
            assert.equal(c.kind, 'set', `only level steps: ${JSON.stringify(c)}`);
            const v = c.level!;
            assert.ok(c.at >= changeAt, `a step before the change: ${v} at ${c.at - changeAt}`);
            // 13: a level chosen in Home is never overwritten.
            assert.equal(slid, null, `a step after a level was chosen in Home: ${v}`);
            // 9, 10: between the two levels, toward the new one, never 0.
            assert.ok(v >= Math.min(a, b) && v <= Math.max(a, b) && v >= 1, `step ${v} outside ${a}..${b}`);
            assert.ok(b > a ? v >= prev : v <= prev, `step went back from ${prev} to ${v}`);
            // 11: no step bigger than the largest step, except the last, which lands on the new level.
            if (maxStep !== undefined && v !== b) assert.ok(Math.abs(v - prev) <= maxStep, `step ${prev} -> ${v} over ${maxStep}`);
            prev = v;
          }
          sent = world.cmds.length;
        }
        // 12: the light is on the new level shortly after the change minutes (unless Home chose a level).
        if (slid === null) assert.ok(world.t >= endAt + 3 * MIN, 'the sequence ran past the change');
        if (slid === null) assert.equal(world.level.get(1), b, `ended at ${world.level.get(1)}, not ${b}`);
      },
    ),
    { numRuns: Math.max(20, Math.round(RUNS / 3)) },
  );
});

/** 14: a light switched on by hand gets the level of the line that fits the time, or the fallback; never after Home's slider. */
test('properties: a hand switch-on gets the level of the line that fits now, or the fallback level', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 0, max: 1439 }),
      fc.integer({ min: 1, max: 100 }),
      fc.boolean(),
      fc.option(fc.integer({ min: 1, max: 100 }), { nil: undefined }),
      fc.boolean(),
      async (minute, cameAt, follow, percent, slider) => {
        const world = new World();
        world.t += minute * MIN;
        const night: Profile = { name: 'night', sensors: [10], when: { kind: 'clock', from: '22:00', to: '06:00' }, brightness: 30 };
        const day: Profile = { name: 'day', sensors: [11], when: { kind: 'clock', from: '08:00', to: '20:00' }, brightness: 90 };
        const rules = new MotionRules(world.env, [ruleFor(1, [10, 11], { handOn: { follow, percent }, profiles: [night, day] })], { retryPausesMs: [] });
        world.rules = rules;
        world.on.set(1, false);
        rules.onLightState(1, false);
        if (slider) rules.noteHomeLevel(1);
        world.on.set(1, true);
        world.level.set(1, cameAt);
        rules.onLightState(1, true);
        await flush();
        const sets = world.cmds.filter((c) => c.kind === 'set');
        const line = minute >= 22 * 60 || minute < 6 * 60 ? 30 : minute >= 8 * 60 && minute < 20 * 60 ? 90 : null;
        const target = follow && line !== null ? line : percent ?? null;
        if (slider || target === null || Math.abs(cameAt - target) <= 2) assert.deepEqual(sets, [], 'left as it came on');
        else assert.deepEqual(sets.map((c) => c.level), [target], `at ${minute} min, came on at ${cameAt}`);
        assert.ok(world.cmds.every((c) => c.kind === 'set'), 'nothing but the level');
      },
    ),
    { numRuns: RUNS },
  );
});

/**
 * 3 and the days of the week, on the engine: whatever the time and day, motion switches the light on at the level of the
 * first line that lists the sensor and fits, worked out here from the moment each window's run started (not with the
 * engine's own functions): clock windows over midnight, sunset to sunrise (dark 18:00 to 06:00 here), sunrise to
 * sunset, days of the week, and a line for every day.
 */
test('properties: motion switches a light on at the level of the first line that fits the time and day', async () => {
  const DAY = 1440 * MIN;
  type When = { kind: 'clock'; from: number; to: number } | { kind: 'sun' } | { kind: 'day' } | { kind: 'always' };
  const whenArb: fc.Arbitrary<When> = fc.oneof(
    fc.record({ kind: fc.constant('clock' as const), from: fc.integer({ min: 0, max: 47 }), to: fc.integer({ min: 0, max: 47 }) })
      .filter((w) => w.from !== w.to)
      .map((w) => ({ kind: 'clock' as const, from: w.from * 30, to: w.to * 30 })),
    fc.constant<When>({ kind: 'sun' }),
    fc.constant<When>({ kind: 'day' }),
    fc.constant<When>({ kind: 'always' }),
  );
  const lineArb = fc.record({
    when: whenArb,
    days: fc.option(fc.uniqueArray(fc.integer({ min: 0, max: 6 }), { minLength: 1, maxLength: 6 }), { nil: undefined }),
    sensors: fc.subarray([10, 11], { minLength: 1 }),
    brightness: fc.integer({ min: 1, max: 100 }),
  });
  const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  /** Whether a line applies at absolute time t: a run of its window, started today or yesterday, holds t and started on one of its days. */
  const applies = (l: { when: When; days?: number[] }, t: number): boolean => {
    const dayStart = Math.floor(t / DAY) * DAY;
    const runs: Array<[number, number]> = [];
    for (const d of [dayStart - DAY, dayStart]) {
      const w = l.when;
      if (w.kind === 'always') runs.push([d, d + DAY]);
      else if (w.kind === 'day') runs.push([d + 6 * 60 * MIN, d + 18 * 60 * MIN]);
      else if (w.kind === 'sun') runs.push([d + 18 * 60 * MIN, d + DAY + 6 * 60 * MIN]);
      else runs.push([d + w.from * MIN, d + (w.to > w.from ? w.to : w.to + 1440) * MIN]);
    }
    return runs.some(([a, b]) => a <= t && t < b && (l.days === undefined || l.days.includes(Math.floor(a / DAY) % 7)));
  };
  await fc.assert(
    fc.asyncProperty(
      fc.array(lineArb, { minLength: 1, maxLength: 5 }),
      fc.array(fc.record({ wait: fc.integer({ min: 1, max: 3 * DAY }), sensor: fc.constantFrom(10, 11), edge: fc.boolean() }), { minLength: 1, maxLength: 12 }),
      async (lines, steps) => {
        const world = new World();
        const profiles: Profile[] = lines.map((l, i) => ({
          name: `line ${i + 1}`,
          sensors: l.sensors,
          brightness: l.brightness,
          days: l.days,
          when: l.when.kind === 'clock' ? { kind: 'clock', from: hhmm(l.when.from), to: hhmm(l.when.to) } : l.when,
        }));
        const rules = new MotionRules(world.env, [ruleFor(1, [10, 11], { profiles, holdSeconds: 60 })], { retryPausesMs: [] });
        world.rules = rules;
        world.on.set(1, false);
        rules.onLightState(1, false);
        for (const step of steps) {
          world.t += step.wait;
          if (world.on.get(1) === true) {
            // Switched off by the rules first (quiet time long over), so motion can switch it on again.
            world.t += 61 * SEC;
            rules.tick();
            await flush();
            rules.tick();
            await flush();
          }
          // Half the time, exactly on a half hour, where the windows start and end.
          if (step.edge) world.t = Math.ceil(world.t / (30 * MIN)) * 30 * MIN;
          assert.equal(world.on.get(1), false, 'off before the motion');
          const sent = world.cmds.length;
          rules.onMotion(step.sensor);
          await flush();
          const fit = lines.find((l) => l.sensors.includes(step.sensor) && applies(l, world.t));
          const got = world.cmds.slice(sent).filter((c) => c.kind === 'on');
          const at = `day ${Math.floor(world.t / DAY) % 7} ${hhmm(Math.floor(world.t / MIN) % 1440)}, sensor ${step.sensor}`;
          if (fit === undefined) assert.deepEqual(got, [], `no line fits at ${at}`);
          else assert.deepEqual(got.map((c) => c.level), [fit.brightness], `at ${at}`);
        }
      },
    ),
    { numRuns: RUNS },
  );
});
