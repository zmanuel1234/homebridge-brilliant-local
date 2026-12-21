// The "Recent motion" list: what the rules did about each motion event, kept by the engine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MotionRules, type LightRule, type Profile, type RulesEnv } from '../src/rules/engine.js';

const flush = () => new Promise<void>((r) => setImmediate(r));
const SEC = 1000;
const MIN = 60 * SEC;

function fake() {
  const clock = { ms: Date.parse('2026-12-04T23:00:00Z'), minutes: 18 * 60 };
  const commands: string[] = [];
  const env: RulesEnv = {
    now: () => clock.ms,
    localMinutes: () => clock.minutes,
    isDark: () => true,
    turnOn: async (light, brightness) => void commands.push(`on ${light} ${brightness}`),
    turnOff: async (light) => void commands.push(`off ${light}`),
    sleep: async (ms) => void (clock.ms += ms),
    sensorName: (a) => (a === 10 ? 'Hallway Ring' : a === 11 ? 'Panel Motion' : null),
    log: { debug: () => {}, info: () => {}, warn: () => {} },
  };
  return { env, clock, commands };
}
const always: Profile = { name: 'any', sensors: [10], when: { kind: 'always' }, brightness: 100 };
const rule = (over: Partial<LightRule> = {}): LightRule => ({ light: 1, name: 'Hall', mode: 'auto', holdSeconds: 300, offAfterManual: false, profiles: [always], ...over });

test('a motion that switches the light on is listed with the sensor, the light and what was done', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  assert.deepEqual(rules.recentMotion(), [{ at: f.clock.ms, source: 'Hallway Ring', light: 'Hall', outcome: 'switching on at 100 % (line "any")', count: 1 }]);
  assert.deepEqual(f.commands, ['on 1 100']);
});

test('motion for a light that is already on says so, and a sensor no rule uses is not listed', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, true);
  rules.onMotion(10);
  rules.onMotion(99);
  assert.deepEqual(rules.recentMotion().map((e) => e.outcome), ['the light is already on: the quiet time starts again']);
});

test('the reasons motion did nothing: unknown state, waiting for quiet, no line fits, a vacancy rule', async () => {
  const f = fake();
  const day = (d: number) => ({ ...always, days: [d] });
  const today = new Date(f.clock.ms).getDay();
  const rules = new MotionRules(f.env, [rule({ profiles: [day((today + 3) % 7)] })]);
  rules.onMotion(10); // no report from the light yet
  rules.onLightState(1, false);
  rules.onMotion(10); // off, but no line fits today
  rules.setRules([rule({ mode: 'vacancy' })]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  assert.deepEqual(
    rules.recentMotion().map((e) => e.outcome).reverse(),
    ["the light's state isn't known yet: nothing done", 'no line of the rule fits this sensor at this time and day', 'a vacancy rule never switches the light on'],
  );
  // switched off by hand: the rules wait for quiet
  const g = fake();
  const waiting = new MotionRules(g.env, [rule()]);
  waiting.onLightState(1, true);
  waiting.onLightState(1, false);
  waiting.onMotion(10);
  assert.equal(waiting.recentMotion()[0].outcome, 'waiting for quiet after the light was switched off by someone else');
});

test('a preview rule says what it would do and switches nothing', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ preview: true })]);
  rules.onLightState(1, false);
  rules.onMotion(10);
  await flush();
  assert.equal(rules.recentMotion()[0].outcome, 'test mode: would switch on at 100 % (line "any")');
  assert.deepEqual(f.commands, []);
});

test('the same thing again within a minute is one line with a count; later it is a new line', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.onLightState(1, true);
  rules.onMotion(10);
  f.clock.ms += 20 * SEC;
  rules.onMotion(10);
  f.clock.ms += 20 * SEC;
  rules.onMotion(10);
  let list = rules.recentMotion();
  assert.equal(list.length, 1);
  assert.equal(list[0].count, 3);
  assert.equal(list[0].at, f.clock.ms);
  f.clock.ms += 2 * MIN;
  rules.onMotion(10);
  list = rules.recentMotion();
  assert.deepEqual(list.map((e) => e.count), [1, 3]);
  assert.equal(rules.motionChangedAt(), f.clock.ms);
});

test('two sensors of one light are two lines, newest first; only 40 lines are kept; the list is a copy', async () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ profiles: [{ ...always, sensors: [10, 11] }] })]);
  rules.onLightState(1, true);
  rules.onMotion(10);
  rules.onMotion(11);
  assert.deepEqual(rules.recentMotion().map((e) => e.source), ['Panel Motion', 'Hallway Ring']);
  for (let i = 0; i < 60; i++) {
    f.clock.ms += 2 * MIN;
    rules.onMotion(i % 2 ? 10 : 11);
  }
  const list = rules.recentMotion();
  assert.equal(list.length, 40);
  list[0].count = 99;
  assert.notEqual(rules.recentMotion()[0].count, 99);
});

test('a motion heard after stop is not listed', () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule()]);
  rules.stop();
  rules.onMotion(10);
  assert.deepEqual(rules.recentMotion(), []);
});

test('a repeat of an older line moves it to the front with its count', () => {
  const f = fake();
  const rules = new MotionRules(f.env, [rule({ profiles: [{ ...always, sensors: [10, 11] }] })]);
  rules.onLightState(1, true);
  rules.onMotion(10);
  rules.onMotion(11);
  f.clock.ms += 5 * SEC;
  rules.onMotion(10);
  assert.deepEqual(rules.recentMotion().map((e) => [e.source, e.count]), [['Hallway Ring', 2], ['Panel Motion', 1]]);
});
