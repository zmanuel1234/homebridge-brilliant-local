// A light switched on by hand: the rule's level is set after it comes on (not for Home's slider, startup, vacancy or test mode).
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { parseMotionRules, type MotionRulesSettings } from '../src/rules/settings.js';
import { MotionRulesRunner, type RulesLink } from '../src/rules/runner.js';

const lights = [{ address: 5, name: 'Stairs' }];
const sensors = [{ address: 7, name: 'Motion', brilliant: null }];

function fakeLink(readLevelPercent: number | 'fail' = 25) {
  const homeLevelListeners = new Set<(address: number) => void>();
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
    getLevel: async () => {
      if (readLevelPercent === 'fail') throw new Error('no answer');
      return readLevelPercent * 10;
    },
  });
  const link = { client, isUp: true, onHomeChange: undefined, homeLevelListeners, resolved: { lights, motionSensors: [] }, sensors } as unknown as RulesLink & { client: typeof client };
  return link;
}
const logger = () => {
  const lines: string[] = [];
  const push = (m: string) => void lines.push(m);
  return { lines, log: { debug: push, info: push, warn: push, error: push, success: push, log: push, prefix: '' } as never };
};
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const make = (extra: Record<string, unknown>, profiles?: unknown[]): MotionRulesSettings =>
  parseMotionRules({ enabled: true, rules: [{ light: 'Stairs', ...extra, profiles: profiles ?? [{ name: 'Day', sensors: [7], when: 'always', brightness: 80 }] }] }, []);

async function handOn(settings: MotionRulesSettings, level: number | 'fail' = 25, before = false, slider = false) {
  const link = fakeLink(level);
  const l = logger();
  const runner = new MotionRulesRunner({ link, settings, log: l.log, tickMs: 1000 });
  runner.start();
  link.client.emit('onoff', 5, before);
  if (slider) for (const t of link.homeLevelListeners ?? []) t(5);
  link.client.emit('onoff', 5, true);
  await settle();
  const calls = link.client.calls;
  runner.stop();
  return { calls, lines: l.lines };
}

test('hand on: follows the profile that fits the time', async () => {
  const r = await handOn(make({ handOnFollowsProfile: true }));
  assert.deepEqual(r.calls, ['level 5 800']);
});

test('hand on: the fallback percent when asked for alone', async () => {
  assert.deepEqual((await handOn(make({ handOnPercent: 100 }))).calls, ['level 5 1000']);
});

test('hand on: no profile fits, the fallback is used; without one nothing happens', async () => {
  const none = [{ name: 'Other day', sensors: [7], when: 'always', brightness: 20, days: [(new Date().getDay() + 3) % 7] }];
  assert.deepEqual((await handOn(make({ handOnFollowsProfile: true, handOnPercent: 60 }, none))).calls, ['level 5 600']);
  assert.deepEqual((await handOn(make({ handOnFollowsProfile: true }, none))).calls, []);
});

test('hand on: already at the wanted level, nothing is sent', async () => {
  assert.deepEqual((await handOn(make({ handOnFollowsProfile: true }), 80)).calls, []);
  assert.deepEqual((await handOn(make({ handOnFollowsProfile: true }), 81)).calls, []);
});

test('hand on: a level chosen with Home\'s slider is left alone', async () => {
  assert.deepEqual((await handOn(make({ handOnFollowsProfile: true }), 25, false, true)).calls, []);
});

test('hand on: a light first found on (startup) keeps its level', async () => {
  const link = fakeLink(25);
  const runner = new MotionRulesRunner({ link, settings: make({ handOnFollowsProfile: true }), log: logger().log, tickMs: 1000 });
  runner.start();
  link.client.emit('onoff', 5, true);
  await settle();
  assert.deepEqual(link.client.calls, []);
  runner.stop();
});

test('hand on: not in vacancy mode, not in test mode, not without the setting', async () => {
  assert.deepEqual((await handOn(make({ handOnFollowsProfile: true, mode: 'vacancy' }))).calls, []);
  assert.deepEqual((await handOn(make({ handOnFollowsProfile: true, preview: true }))).calls, []);
  assert.deepEqual((await handOn(make({}))).calls, []);
});

test('hand on: a level that can\'t be read changes nothing and says so in the debug log', async () => {
  const r = await handOn(make({ handOnFollowsProfile: true }), 'fail');
  assert.deepEqual(r.calls, []);
  assert.ok(r.lines.some((x) => /could not be corrected/.test(x)), r.lines.join(' / '));
});

test('hand on: says what it did', async () => {
  const r = await handOn(make({ handOnFollowsProfile: true }));
  assert.ok(r.lines.some((x) => /came on by hand at 25 %; set to 80 %/.test(x)), r.lines.join(' / '));
});

test('hand on settings: validated', () => {
  const errors: string[] = [];
  const s = parseMotionRules({ enabled: true, rules: [{ light: 'Stairs', handOnPercent: 0, profiles: [{ sensors: [7] }] }, { light: 'X', handOnPercent: '', handOnFollowsProfile: true, profiles: [{ sensors: [7] }] }] }, errors);
  assert.equal(s.rules[0]?.handOnPercent, undefined);
  assert.ok(errors.some((e) => /handOnPercent/.test(e)));
  assert.equal(s.rules[1]?.handOnFollowsProfile, true);
});

test('hand on: off and on again while the level is read corrects the newer switch-on once', async () => {
  const link = fakeLink(25);
  let reads = 0;
  (link.client as { getLevel: () => Promise<number> }).getLevel = async () => {
    reads++;
    await new Promise((r) => setTimeout(r, reads === 1 ? 30 : 5));
    return 250;
  };
  const runner = new MotionRulesRunner({ link, settings: make({ handOnFollowsProfile: true }), log: logger().log, tickMs: 1000 });
  runner.start();
  link.client.emit('onoff', 5, false);
  link.client.emit('onoff', 5, true);
  link.client.emit('onoff', 5, false);
  link.client.emit('onoff', 5, true);
  await settle(120);
  assert.deepEqual(link.client.calls, ['level 5 800']);
  runner.stop();
});

test('hand on: switched off while the level is read, nothing is sent; a failing set is swallowed', async () => {
  const link = fakeLink(25);
  (link.client as { getLevel: () => Promise<number> }).getLevel = async () => {
    await new Promise((r) => setTimeout(r, 20));
    return 250;
  };
  const runner = new MotionRulesRunner({ link, settings: make({ handOnFollowsProfile: true }), log: logger().log, tickMs: 1000 });
  runner.start();
  link.client.emit('onoff', 5, false);
  link.client.emit('onoff', 5, true);
  link.client.emit('onoff', 5, false);
  await settle(80);
  assert.deepEqual(link.client.calls, []);
  runner.stop();
  const l2 = fakeLink(25);
  l2.client.setLevel = async () => {
    throw new Error('lost');
  };
  const lg = logger();
  const r2 = new MotionRulesRunner({ link: l2, settings: make({ handOnFollowsProfile: true }), log: lg.log, tickMs: 1000 });
  r2.start();
  l2.client.emit('onoff', 5, false);
  l2.client.emit('onoff', 5, true);
  await settle(60);
  assert.ok(lg.lines.some((x) => /could not be corrected/.test(x)));
  r2.stop();
  assert.equal(l2.homeLevelListeners?.size, 0);
});
