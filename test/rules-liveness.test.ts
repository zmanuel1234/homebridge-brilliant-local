// Property tests that the motion rules engine does what it should, when it should: not only "never too early" (see
// rules-properties.test.ts) but that the switch-off, the dim, the way back from it, the end of the wait after a
// switch-off by hand and the retry after a failure each come, at the right moment and with the right level. The
// engine looks every second here, as the runner does. See proofs/README.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import { MotionRules, type LightRule, type Profile, type RulesEnv } from '../src/rules/engine.js';

const SEC = 1000;
const MIN = 60 * SEC;
const RUNS = Number(process.env.PROPERTY_RUNS ?? 1000) / 4;
const flush = async () => {
  for (let i = 0; i < 4; i++) await new Promise<void>((r) => setImmediate(r));
};

interface Sent {
  at: number;
  kind: 'on' | 'off' | 'set';
  level?: number;
  wasOn: boolean;
}

/** One light, a clock that starts on a Sunday at noon, lights that answer at once (unless told to fail or wait). */
function house() {
  let rules: MotionRules | null = null;
  const h = {
    t: 7 * 1440 * MIN + 12 * 60 * MIN,
    on: false,
    level: 0,
    sent: [] as Sent[],
    fail: false,
    /** While set, a command waits for it to be called before it is carried out (the light being switched). */
    hold: null as null | Promise<void>,
    attach(r: MotionRules) {
      rules = r;
      r.onLightState(1, false);
    },
  };
  const answer = async () => {
    const on = h.on;
    await new Promise<void>((r) => setImmediate(r));
    rules?.onLightState(1, on);
  };
  const env: RulesEnv = {
    now: () => h.t,
    localMinutes: (ms) => Math.floor(ms / MIN) % 1440,
    localDay: (ms) => Math.floor(ms / (1440 * MIN)) % 7,
    isDark: () => false,
    turnOn: async (_light, brightness) => {
      if (h.hold) await h.hold;
      if (h.fail) throw new Error('no answer');
      h.sent.push({ at: h.t, kind: 'on', level: brightness, wasOn: h.on });
      h.on = true;
      h.level = brightness;
      await answer();
    },
    turnOff: async () => {
      if (h.hold) await h.hold;
      if (h.fail) throw new Error('no answer');
      h.sent.push({ at: h.t, kind: 'off', wasOn: h.on });
      h.on = false;
    },
    readLight: () => answer(),
    readLevel: async () => h.level,
    setLevel: async (_light, percent) => {
      h.sent.push({ at: h.t, kind: 'set', level: percent, wasOn: h.on });
      h.on = true;
      h.level = percent;
    },
    sleep: async () => {},
    log: { debug() {}, info() {}, warn() {} },
  };
  return { h, env };
}

/** Lets `ms` pass with the rules looking every second. */
async function pass(h: { t: number }, rules: MotionRules, ms: number): Promise<void> {
  for (let i = 0; i < ms / SEC; i++) {
    h.t += SEC;
    rules.tick();
    await flush();
  }
}

const rule = (over: Partial<LightRule>): LightRule => ({ light: 1, name: 'Hall', mode: 'auto', holdSeconds: 60, offAfterManual: false, profiles: [], ...over });

/**
 * A light the rules switched on goes off (or dims first, then goes off) when the quiet time of the line that switched
 * it on is over, within 3 seconds; motion while it is dimmed brings it back to its level at once. Two lines both fit
 * sensor 10 (the first wins); only the second listens to 11; each line may have its own quiet time.
 */
test('liveness: a light switched on by the rules goes off (or dims, then off) when its quiet time is over', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 30, max: 300 }),
      fc.option(fc.integer({ min: 30, max: 300 }), { nil: undefined }),
      fc.option(fc.integer({ min: 30, max: 300 }), { nil: undefined }),
      fc.integer({ min: 2, max: 100 }),
      fc.integer({ min: 1, max: 100 }),
      fc.constantFrom(10, 11),
      fc.option(fc.record({ below: fc.integer({ min: 0, max: 60 }), seconds: fc.integer({ min: 5, max: 90 }) }), { nil: undefined }),
      fc.option(fc.integer({ min: 1, max: 100 }), { nil: undefined }),
      async (holdS, firstHold, secondHold, b1, b2, sensor, dimSpec, backAfterPercent) => {
        const { h, env } = house();
        // The dim level: some way below the light's level, or equal to it (then it goes straight off).
        const level = sensor === 10 ? b1 : b2;
        const dim = dimSpec ? { percent: Math.max(1, level - dimSpec.below), seconds: dimSpec.seconds } : undefined;
        const lines: Profile[] = [
          { name: 'first', sensors: [10], when: { kind: 'always' }, brightness: b1, holdSeconds: firstHold },
          { name: 'second', sensors: [10, 11], when: { kind: 'always' }, brightness: b2, holdSeconds: secondHold },
        ];
        const rules = new MotionRules(env, [rule({ holdSeconds: holdS, profiles: lines, dim })], { retryPausesMs: [] });
        h.attach(rules);
        rules.onMotion(sensor);
        await flush();
        const start = h.t;
        assert.deepEqual(h.sent.map((s) => [s.kind, s.level]), [['on', level]], 'on at the first fitting line');
        const hold = ((sensor === 10 ? firstHold : secondHold) ?? holdS) * SEC;
        const dims = dim !== undefined && dim.percent < level;
        await pass(h, rules, hold + 3 * SEC);
        const after = h.sent.slice(1);
        if (!dims) {
          assert.deepEqual(after.map((s) => s.kind), ['off'], `off after the quiet time (${hold / SEC} s)`);
          assert.ok(after[0].at - start >= hold && after[0].at - start <= hold + 3 * SEC, `off at ${(after[0].at - start) / SEC} s, quiet time ${hold / SEC} s`);
          return;
        }
        assert.deepEqual(after.map((s) => [s.kind, s.level]), [['on', dim.percent]], 'dimmed after the quiet time');
        const dimAt = after[0].at;
        assert.ok(dimAt - start >= hold && dimAt - start <= hold + 3 * SEC, `dimmed at ${(dimAt - start) / SEC} s`);
        if (backAfterPercent !== undefined) {
          // Someone walks past while it is dimmed: back to its level within a second or two.
          const backAt = Math.floor(((dim.seconds * backAfterPercent) / 101) * SEC);
          await pass(h, rules, Math.max(0, backAt - (h.t - dimAt)));
          if (h.sent.length === 2) {
            rules.onMotion(sensor);
            await pass(h, rules, 2 * SEC);
            assert.deepEqual(h.sent.slice(2).map((s) => [s.kind, s.level]), [['on', level]], 'back to its level on motion');
            return;
          }
        }
        await pass(h, rules, Math.max(0, dimAt + dim.seconds * SEC + 3 * SEC - h.t));
        const off = h.sent.slice(2);
        assert.deepEqual(off.map((s) => s.kind), ['off'], `off after ${dim.seconds} s dimmed`);
        assert.ok(off[0].at - dimAt >= dim.seconds * SEC && off[0].at - dimAt <= dim.seconds * SEC + 3 * SEC, `off ${(off[0].at - dimAt) / SEC} s after dimming`);
      },
    ),
    { numRuns: RUNS },
  );
});

/** A light switched on by hand goes off after the quiet time only with "also when on by hand" or in a vacancy rule; otherwise it stays on. */
test('liveness: a light switched on by hand goes off after the quiet time only when the rule says so', async () => {
  await fc.assert(
    fc.asyncProperty(fc.constantFrom('auto' as const, 'vacancy' as const), fc.boolean(), fc.integer({ min: 30, max: 200 }), fc.integer({ min: 1, max: 100 }), async (mode, offAfterManual, holdS, came) => {
      const { h, env } = house();
      const rules = new MotionRules(env, [rule({ mode, offAfterManual, holdSeconds: holdS, profiles: [{ name: 'any', sensors: [10], when: { kind: 'always' }, brightness: 80 }] })], { retryPausesMs: [] });
      h.attach(rules);
      h.on = true;
      h.level = came;
      rules.onLightState(1, true);
      const start = h.t;
      await pass(h, rules, 3 * holdS * SEC);
      const offs = h.sent.filter((s) => s.kind === 'off');
      if (mode === 'vacancy' || offAfterManual) {
        assert.equal(offs.length, 1, 'off once');
        assert.ok(offs[0].at - start >= holdS * SEC && offs[0].at - start <= holdS * SEC + 3 * SEC, `off at ${(offs[0].at - start) / SEC} s`);
      } else assert.deepEqual(h.sent, [], 'left on');
    }),
    { numRuns: RUNS },
  );
});

/**
 * After a switch-off by hand, motion switches the light on again as soon as the wait is over, and not before: the stay-off
 * time from the switch-off, or (without one) the quiet time from the switch-off and from the last motion, motion during
 * the wait making it longer. Worked out here second by second, as the rules look.
 */
test('liveness: after a switch-off by hand, the wait ends exactly when it should, and motion then switches the light on', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 30, max: 200 }),
      fc.option(fc.integer({ min: 10, max: 300 }), { nil: undefined }),
      fc.array(fc.integer({ min: 1, max: 150 }), { minLength: 1, maxLength: 8 }),
      async (holdS, stayOffSeconds, gaps) => {
        const { h, env } = house();
        const rules = new MotionRules(env, [rule({ holdSeconds: holdS, stayOffSeconds, profiles: [{ name: 'any', sensors: [10], when: { kind: 'always' }, brightness: 70 }] })], { retryPausesMs: [] });
        h.attach(rules);
        rules.onMotion(10);
        await flush();
        await pass(h, rules, 2 * SEC);
        h.on = false;
        rules.onLightState(1, false); // switched off at the wall
        const offAt = h.t;
        let blocked = true;
        let lastMotion = offAt - 2 * SEC;
        for (const gap of gaps) {
          for (let i = 0; i < gap; i++) {
            h.t += SEC;
            if (blocked && (stayOffSeconds !== undefined ? h.t - offAt >= stayOffSeconds * SEC : h.t - Math.max(lastMotion, offAt) >= holdS * SEC)) blocked = false;
            rules.tick();
            await flush();
          }
          const sent = h.sent.length;
          rules.onMotion(10);
          await flush();
          const ons = h.sent.slice(sent).filter((s) => s.kind === 'on');
          const at = `${(h.t - offAt) / SEC} s after the switch-off`;
          if (blocked) {
            assert.deepEqual(ons, [], `still waiting at ${at}`);
            lastMotion = h.t;
          } else {
            assert.deepEqual(ons.map((s) => s.level), [70], `on again at ${at}`);
            return;
          }
        }
      },
    ),
    { numRuns: RUNS },
  );
});

/** While a command is under way, motion and the rules' look send nothing more; after a failed command, nothing until the wait after it is over. */
test('liveness: one command at a time, and after a failure the next try comes after the wait, not before', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 5, max: 120 }), fc.array(fc.integer({ min: 1, max: 30 }), { minLength: 1, maxLength: 10 }), async (backoffS, gaps) => {
      const { h, env } = house();
      const rules = new MotionRules(env, [rule({ profiles: [{ name: 'any', sensors: [10], when: { kind: 'always' }, brightness: 60 }] })], { retryPausesMs: [], backoffMs: [backoffS * SEC] });
      h.attach(rules);
      // A command under way: more motion sends nothing more.
      let release = (): void => {};
      h.hold = new Promise<void>((r) => (release = r));
      rules.onMotion(10);
      for (let i = 0; i < 3; i++) {
        h.t += SEC;
        rules.onMotion(10);
        rules.tick();
        await flush();
      }
      h.hold = null;
      release();
      await flush();
      assert.equal(h.sent.filter((s) => s.kind === 'on').length, 1, 'one switch-on for all that motion');
      // Off again (by hand, then the wait); then a failing switch-on.
      h.on = false;
      rules.onLightState(1, false);
      await pass(h, rules, 61 * SEC);
      h.fail = true;
      rules.onMotion(10);
      await flush();
      const failedAt = h.t;
      h.fail = false;
      const before = h.sent.length;
      for (const gap of gaps) {
        await pass(h, rules, gap * SEC);
        const sent = h.sent.length;
        rules.onMotion(10);
        await flush();
        const tried = h.sent.length > sent;
        assert.equal(tried, h.t - failedAt >= backoffS * SEC, `${(h.t - failedAt) / SEC} s after the failure, wait ${backoffS} s`);
        if (tried) return;
      }
      assert.equal(h.sent.length, before);
    }),
    { numRuns: RUNS },
  );
});

/** After a switch-off that failed, the next try comes after the wait, not before (and then it does come). */
test('liveness: a switch-off that failed is tried again after the wait, not before', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 30, max: 200 }), fc.integer({ min: 5, max: 120 }), async (holdS, backoffS) => {
      const { h, env } = house();
      const rules = new MotionRules(env, [rule({ holdSeconds: holdS, profiles: [{ name: 'any', sensors: [10], when: { kind: 'always' }, brightness: 60 }] })], { retryPausesMs: [], backoffMs: [backoffS * SEC] });
      h.attach(rules);
      rules.onMotion(10);
      await flush();
      h.fail = true; // the switch-off fails
      const start = h.t;
      await pass(h, rules, holdS * SEC + 3 * SEC);
      h.fail = false;
      await pass(h, rules, backoffS * SEC + 3 * SEC);
      const offs = h.sent.filter((c) => c.kind === 'off');
      assert.equal(offs.length, 1, 'off once, after the wait');
      const failedAt = start + holdS * SEC; // within 3 s of this
      assert.ok(offs[0].at - failedAt >= backoffS * SEC && offs[0].at - failedAt <= backoffS * SEC + 6 * SEC, `off ${(offs[0].at - failedAt) / SEC} s after the quiet time, wait ${backoffS} s`);
    }),
    { numRuns: RUNS },
  );
});

/** A light that went off without the rules hearing of it isn't sent "off": the rules ask it first, when its quiet time is over. */
test('liveness: when the quiet time is over the rules ask the light first, and send nothing to a light already off', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 30, max: 200 }), fc.integer({ min: 1, max: 29 }), async (holdS, quietBefore) => {
      const { h, env } = house();
      const rules = new MotionRules(env, [rule({ holdSeconds: holdS, profiles: [{ name: 'any', sensors: [10], when: { kind: 'always' }, brightness: 60 }] })], { retryPausesMs: [] });
      h.attach(rules);
      rules.onMotion(10);
      await flush();
      await pass(h, rules, Math.max(0, holdS - quietBefore) * SEC);
      h.on = false; // off, and its report lost
      await pass(h, rules, (quietBefore + 40) * SEC);
      assert.deepEqual(h.sent.filter((c) => c.kind === 'off'), [], 'nothing sent to a light already off');
    }),
    { numRuns: RUNS },
  );
});

/** A light switched on by hand is set to the level of the first line that fits now, when there are two. */
test('liveness: a hand switch-on takes the level of the first line that fits, of several', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 100 }), fc.integer({ min: 1, max: 100 }), fc.integer({ min: 1, max: 100 }), async (b1, b2, came) => {
      fc.pre(Math.abs(came - b1) > 2);
      const { h, env } = house();
      const lines: Profile[] = [
        { name: 'first', sensors: [10], when: { kind: 'always' }, brightness: b1 },
        { name: 'second', sensors: [11], when: { kind: 'always' }, brightness: b2 },
      ];
      const rules = new MotionRules(env, [rule({ handOn: { follow: true }, profiles: lines })], { retryPausesMs: [] });
      h.attach(rules);
      h.on = true;
      h.level = came;
      rules.onLightState(1, true);
      await flush();
      assert.deepEqual(h.sent.map((s) => [s.kind, s.level]), [['set', b1]]);
    }),
    { numRuns: RUNS },
  );
});
