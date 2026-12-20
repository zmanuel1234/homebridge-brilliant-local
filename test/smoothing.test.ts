// The shape of a gradual change: scales, easings, the step interval, the largest step, and how the settings of a rule
// and the default for all rules are put together.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SMOOTHING, curveLevel, easeTime, mergeSmoothing, parseSmoothing, type Smoothing } from '../src/rules/curve.js';
import { MotionRules, type LightRule, type Profile, type RulesEnv } from '../src/rules/engine.js';
import { parseMotionRules, resolveRules } from '../src/rules/settings.js';

const SEC = 1000;
const MIN = 60 * SEC;
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
};
const sm = (over: Partial<Smoothing> = {}): Smoothing => ({ ...DEFAULT_SMOOTHING, ...over });

test('the default is exactly the old curve: equal percent steps', () => {
  for (let k = 0; k <= 10; k++) assert.equal(curveLevel(sm(), 50, 70, k / 10), Math.round(50 * Math.pow(70 / 50, k / 10)));
  assert.equal(curveLevel(sm(), 50, 70, 1), 70);
});

test('every scale and easing starts on the old level and ends exactly on the new one, and never leaves the range between them', () => {
  for (const scale of ['geometric', 'linear', 'lightness'] as const) {
    for (const ease of ['none', 'in', 'out', 'inOut'] as const) {
      for (const [from, to] of [[20, 100], [100, 20], [1, 90]]) {
        const s = sm({ scale, ease, power: 3 });
        let last = from;
        for (let k = 0; k <= 50; k++) {
          const v = curveLevel(s, from, to, k / 50);
          assert.ok(v >= Math.min(from, to) && v <= Math.max(from, to), `${scale} ${ease} ${from}-${to}: ${v}`);
          assert.ok(from < to ? v >= last : v <= last, `monotonic ${scale} ${ease}`);
          last = v;
        }
        assert.equal(curveLevel(s, from, to, 1), to);
        assert.ok(Math.abs(curveLevel(s, from, to, 0) - from) <= 1);
      }
    }
  }
});

test('the scales differ the way they should: linear is half way at the middle of the range, geometric is lower, lightness is between', () => {
  const lin = curveLevel(sm({ scale: 'linear' }), 20, 100, 0.5);
  const geo = curveLevel(sm({ scale: 'geometric' }), 20, 100, 0.5);
  const lig = curveLevel(sm({ scale: 'lightness' }), 20, 100, 0.5);
  assert.equal(lin, 60);
  assert.equal(geo, 45);
  assert.ok(lig > geo && lig < lin, `lightness ${lig}`);
});

test('easing bends time: in is slow at the start, out is slow at the end, inOut is both, strength 1 changes nothing', () => {
  assert.ok(easeTime('in', 2, 0.25) < 0.25 && easeTime('out', 2, 0.25) > 0.25);
  assert.equal(easeTime('inOut', 2, 0.5), 0.5);
  assert.ok(easeTime('inOut', 3, 0.1) < 0.1 && easeTime('inOut', 3, 0.9) > 0.9);
  assert.equal(easeTime('in', 1, 0.3), 0.3);
  assert.equal(easeTime('none', 5, 0.3), 0.3);
  assert.ok(easeTime('in', 4, 0.5) < easeTime('in', 2, 0.5), 'stronger bends more');
});

test('settings merge from the most specific to the least, with the built-in default underneath', () => {
  assert.deepEqual(mergeSmoothing(undefined, undefined), DEFAULT_SMOOTHING);
  assert.deepEqual(mergeSmoothing({ ease: 'in' }, { ease: 'out', scale: 'linear', stepSeconds: 30 }), { scale: 'linear', ease: 'in', power: 2, stepSeconds: 30 });
});

test('bad values are left out with a message, good ones kept', () => {
  const errors: string[] = [];
  const got = parseSmoothing({ scale: 'bouncy', ease: 'in', power: 9, stepSeconds: 4, maxStep: 2.5 }, 'x', errors);
  assert.deepEqual(got, { ease: 'in' });
  assert.equal(errors.length, 4);
  assert.equal(parseSmoothing({}, 'x', []), undefined);
  assert.equal(parseSmoothing('nope', 'x', errors), undefined);
});

test('the default for all rules and a rule\'s own settings reach the rule the engine runs, only with a change time', () => {
  const errors: string[] = [];
  const raw = {
    enabled: true,
    smoothing: { scale: 'linear', stepSeconds: 30 },
    rules: [
      { light: 'Hall', rampMinutes: 10, smoothing: { ease: 'out' }, profiles: [{ sensors: [7] }] },
      { light: 'Kitchen', rampMinutes: 5, profiles: [{ sensors: [7] }] },
      { light: 'Study', smoothing: { ease: 'in' }, profiles: [{ sensors: [7] }] },
    ],
  };
  const settings = parseMotionRules(raw, errors);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /rules\[2\].*only work with "rampMinutes"/);
  const dir = { lights: ['Hall', 'Kitchen', 'Study'].map((name, k) => ({ address: 10 + k, name })), sensors: [{ address: 7, name: '7' }] };
  const { rules } = resolveRules(settings, dir as never);
  assert.deepEqual(rules.find((r) => r.name === 'Hall')?.smoothing, { scale: 'linear', ease: 'out', power: 2, stepSeconds: 30 });
  assert.deepEqual(rules.find((r) => r.name === 'Kitchen')?.smoothing, { scale: 'linear', ease: 'none', power: 2, stepSeconds: 30 });
  assert.equal(rules.find((r) => r.name === 'Study')?.smoothing, undefined, 'no change time: nothing to smooth');
});

// The engine: the step interval and the largest step.
function fake(start = '2026-12-04T17:55:00Z') {
  const clock = { ms: Date.parse(start) };
  const lightState = { level: 0 };
  const steps: Array<{ at: number; level: number }> = [];
  const env: RulesEnv = {
    now: () => clock.ms,
    localMinutes: (ms) => Math.floor(ms / MIN) % 1440,
    isDark: () => true,
    turnOn: async (_l, b) => void (lightState.level = b),
    turnOff: async () => {},
    readLevel: async () => lightState.level,
    setLevel: async (_l, p) => {
      lightState.level = p;
      steps.push({ at: clock.ms, level: p });
    },
    sleep: async (ms) => void (clock.ms += ms),
    log: { debug: () => {}, info: () => {}, warn: () => {} },
  };
  return { env, clock, steps, lightState };
}
const line = (name: string, from: string, to: string, brightness: number): Profile => ({ name, sensors: [10], when: { kind: 'clock', from, to }, brightness });
const rule = (smoothing?: Smoothing): LightRule => ({
  light: 1,
  name: 'Hall',
  mode: 'auto',
  holdSeconds: 43200,
  offAfterManual: false,
  rampMinutes: 10,
  profiles: [line('Evening', '18:00', '23:00', 90), line('Day', '06:00', '18:00', 30)],
  ...(smoothing ? { smoothing } : {}),
});
async function runTo(f: ReturnType<typeof fake>, rules: MotionRules, to: string): Promise<void> {
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  const until = Date.parse(to);
  while (f.clock.ms < until) {
    f.clock.ms += SEC;
    rules.tick();
    await flush();
  }
}

test('seconds between steps: a 30 s interval gives about a third of the steps of the default, and still ends on the new level', async () => {
  const a = fake();
  await runTo(a, new MotionRules(a.env, [rule()]), '2026-12-04T18:12:00Z');
  const b = fake();
  await runTo(b, new MotionRules(b.env, [rule(sm({ stepSeconds: 30 }))]), '2026-12-04T18:12:00Z');
  assert.ok(b.steps.length * 2 < a.steps.length, `${b.steps.length} against ${a.steps.length}`);
  assert.ok(b.steps.length >= 15, `still smooth enough, got ${b.steps.length}`);
  assert.equal(a.lightState.level, 90);
  assert.equal(b.lightState.level, 90);
  const gaps = b.steps.slice(1).map((s, k) => s.at - (b.steps[k] as { at: number }).at);
  assert.ok(gaps.slice(0, -1).every((g) => g >= 25 * SEC), `gaps ${gaps.join(',')}`); // the last step lands on the end, not held back
});

test('largest step: no step moves the light further than that, except the last one that lands on the new level', async () => {
  // 20 to 100 over a minute with a step every 30 s would move 40 points a step: the cap of 3 binds
  const f = fake('2026-12-04T17:57:00Z');
  const r: LightRule = { ...rule(sm({ scale: 'linear', maxStep: 3, stepSeconds: 30 })), rampMinutes: 1, profiles: [line('Evening', '18:00', '23:00', 100), line('Day', '06:00', '18:00', 20)] };
  await runTo(f, new MotionRules(f.env, [r]), '2026-12-04T18:03:00Z');
  const levels = [20, ...f.steps.map((s) => s.level)];
  const jumps = levels.slice(1).map((v, k) => v - (levels[k] as number));
  assert.ok(jumps.length >= 2, `steps ${levels.join(',')}`);
  assert.ok(jumps.slice(0, -1).every((j) => j >= 0 && j <= 3), `capped jumps ${jumps.join(',')}`);
  assert.ok((jumps[jumps.length - 1] as number) > 3, 'the last step is the one that lands, and it is larger');
  assert.equal(f.lightState.level, 100, 'ends on the new level');
});

test('rampHand with smoothing: the curve from a hand-set level follows the rule\'s scale, not the built-in one', async () => {
  const run = async (scale: 'linear' | 'geometric') => {
    const f = fake('2026-12-04T17:55:00Z');
    const rules = new MotionRules(f.env, [{ ...rule(sm({ scale })), rampHand: true }]);
    rules.onLightState(1, false);
    rules.onMotion(10);
    await flush();
    f.lightState.level = 20; // set at the wall
    while (f.clock.ms < Date.parse('2026-12-04T18:05:00Z')) {
      f.clock.ms += SEC;
      rules.tick();
      await flush();
    }
    return f.lightState.level;
  };
  const linear = await run('linear');
  const geometric = await run('geometric');
  assert.ok(linear > geometric, `half way from 20 to 90: linear ${linear}, geometric ${geometric}`);
});

test('a rule\'s own setting wins over the default for all rules, key by key', () => {
  const errors: string[] = [];
  const settings = parseMotionRules({ enabled: true, smoothing: { ease: 'in', stepSeconds: 30, scale: 'linear' }, rules: [{ light: 'Hall', rampMinutes: 10, smoothing: { ease: 'out', stepSeconds: 60 }, profiles: [{ sensors: [7] }] }] }, errors);
  const dir = { lights: [{ address: 10, name: 'Hall' }], sensors: [{ address: 7, name: '7' }] };
  const { rules } = resolveRules(settings, dir as never);
  assert.deepEqual(rules[0]?.smoothing, { scale: 'linear', ease: 'out', power: 2, stepSeconds: 60 });
});

test('easing in a real change: the first minutes move less than the last ones', async () => {
  const f = fake();
  await runTo(f, new MotionRules(f.env, [rule(sm({ scale: 'linear', ease: 'in', power: 3 }))]), '2026-12-04T18:12:00Z');
  const at = (m: number) => f.steps.filter((s) => s.at <= Date.parse('2026-12-04T18:00:00Z') + m * MIN).pop()?.level ?? 30;
  assert.ok(at(3) - 30 < 90 - at(7), `slow start: ${at(3)} then ${at(7)}`);
  assert.equal(f.lightState.level, 90);
});
