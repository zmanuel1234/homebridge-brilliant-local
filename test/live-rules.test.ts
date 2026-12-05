// The motion rules following config.json while the plugin runs: the runner taking new settings, and the file watcher.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LiveRules } from '../src/liveRules.js';
import { parseMotionRules, NO_RULES, type MotionRulesSettings } from '../src/rules/settings.js';
import { MotionRulesRunner, type RulesLink } from '../src/rules/runner.js';

const lights = [
  { address: 5, name: 'Hallway' },
  { address: 6, name: 'Stairs' },
];
const sensors = [{ address: 7, name: 'Entrance motion', brilliant: null }];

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
  return { client, isUp: true, onHomeChange: undefined, resolved: { lights, motionSensors: [] }, sensors } as unknown as RulesLink & { client: typeof client };
}
const logger = () => {
  const lines: string[] = [];
  const push = (m: string) => void lines.push(m);
  return { lines, log: { debug: push, info: push, warn: push, error: push, success: push, log: push, prefix: '' } as never };
};
const rules = (list: Array<{ light: string; holdMinutes?: number; sensors?: Array<string | number> }>, enabled = true): MotionRulesSettings =>
  parseMotionRules({ enabled, rules: list.map((r) => ({ light: r.light, holdMinutes: r.holdMinutes, profiles: [{ sensors: r.sensors ?? [7], when: 'always' }] })) }, []);
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

test('live: rules switched on while the plugin runs start working without a restart', async () => {
  const link = fakeLink();
  const runner = new MotionRulesRunner({ link, settings: NO_RULES, log: logger().log, tickMs: 5 });
  runner.start();
  assert.equal(link.client.listenerCount('motion'), 0);
  runner.update(rules([{ light: 'Hallway' }]));
  assert.equal(link.client.listenerCount('motion'), 1);
  link.client.emit('onoff', 5, false);
  link.client.emit('motion', 7, true);
  await settle();
  assert.match(link.client.calls[0] ?? '', /^level 5 /);
  runner.stop();
  assert.equal(link.client.listenerCount('motion'), 0);
});

test('live: a light that keeps its rule keeps what the rules know about it (a new quiet time applies to a light already on)', async () => {
  const link = fakeLink();
  let now = 1_000_000;
  const runner = new MotionRulesRunner({ link, settings: rules([{ light: 'Hallway', holdMinutes: 5 }]), log: logger().log, tickMs: 5, now: () => now });
  runner.start();
  link.client.emit('onoff', 5, false);
  link.client.emit('motion', 7, true);
  await settle();
  assert.equal(link.client.calls.length, 1);
  link.client.emit('onoff', 5, true); // the light's report of what the rules did
  now += 60_000; // a minute of quiet: not enough for 5 minutes
  await settle();
  assert.equal(link.client.calls.length, 1);
  runner.update(rules([{ light: 'Hallway', holdMinutes: 0.5 }])); // now 30 seconds: already passed
  await settle();
  assert.deepEqual(link.client.calls.slice(1), ['onoff 5 false']);
  runner.stop();
});

test('live: a removed rule leaves its light alone and says so; switching the rules off stops them all', async () => {
  const link = fakeLink();
  const l = logger();
  let now = 1_000_000;
  const runner = new MotionRulesRunner({ link, settings: rules([{ light: 'Hallway' }, { light: 'Stairs' }]), log: l.log, tickMs: 5, now: () => now });
  runner.start();
  link.client.emit('onoff', 5, false);
  link.client.emit('motion', 7, true);
  await settle();
  link.client.emit('onoff', 5, true);
  runner.update(rules([{ light: 'Stairs' }]));
  assert.ok(l.lines.some((x) => /no rule for Hallway any more\. It stays as it is now/.test(x)), l.lines.join(' / '));
  now += 3_600_000;
  await settle();
  assert.equal(link.client.calls.length, 1, 'the hallway light is not switched off any more');
  assert.deepEqual(runner.status().map((s) => s.name), ['Stairs']);
  runner.update(rules([{ light: 'Stairs' }], false));
  assert.deepEqual(runner.status(), []);
  link.client.emit('onoff', 6, false);
  link.client.emit('motion', 7, true);
  await settle();
  assert.equal(link.client.calls.length, 1, 'nothing is switched while the rules are off');
  runner.stop();
});

test('live: the same settings again change nothing and say nothing', () => {
  const link = fakeLink();
  const l = logger();
  const runner = new MotionRulesRunner({ link, settings: rules([{ light: 'Hallway' }]), log: l.log, tickMs: 5 });
  runner.start();
  const before = l.lines.length;
  runner.update(rules([{ light: 'Hallway' }]));
  assert.equal(l.lines.length, before);
  runner.stop();
});

test('live: switching the rules on, off and on again registers the listeners once', () => {
  const link = fakeLink();
  const runner = new MotionRulesRunner({ link, settings: NO_RULES, log: logger().log, tickMs: 5 });
  runner.start();
  runner.update(rules([{ light: 'Hallway' }]));
  runner.update(rules([{ light: 'Hallway' }], false));
  runner.update(rules([{ light: 'Hallway' }, { light: 'Stairs' }]));
  assert.equal(link.client.listenerCount('motion'), 1);
  assert.equal(link.client.listenerCount('onoff'), 1);
  runner.stop();
  assert.equal(link.client.listenerCount('motion'), 0);
});

test('live: a light whose rule was removed stays on, and a rule added again starts fresh instead of switching it off at once', async () => {
  const link = fakeLink();
  let now = 1_000_000;
  const l = logger();
  const runner = new MotionRulesRunner({ link, settings: rules([{ light: 'Hallway', holdMinutes: 1 }]), log: l.log, tickMs: 5, now: () => now });
  runner.start();
  link.client.emit('onoff', 5, false);
  link.client.emit('motion', 7, true);
  await settle();
  link.client.emit('onoff', 5, true);
  runner.update(rules([{ light: 'Stairs' }]));
  assert.ok(l.lines.some((x) => /no rule for Hallway any more\. It stays as it is now: if it is on, it stays on until you switch it off/.test(x)), l.lines.join(' / '));
  now += 3 * 3_600_000;
  await settle();
  assert.equal(link.client.calls.length, 1, 'never switched off');
  runner.update(rules([{ light: 'Hallway', holdMinutes: 1 }, { light: 'Stairs' }]));
  await settle();
  assert.equal(link.client.calls.length, 1, 'an hours-old "on by the rules" is not remembered');
  runner.stop();
});

test('live: a rule that keeps its light but is renamed in the settings is not reported as removed', () => {
  const link = fakeLink();
  const l = logger();
  const runner = new MotionRulesRunner({ link, settings: rules([{ light: 'Hallway' }]), log: l.log, tickMs: 5 });
  runner.start();
  runner.update(rules([{ light: '5' }]));
  assert.ok(!l.lines.some((x) => /any more/.test(x)), l.lines.join(' / '));
  runner.stop();
});

test('live: if applying throws, the same settings are tried again, not taken as applied', () => {
  const link = fakeLink();
  const runner = new MotionRulesRunner({ link, settings: NO_RULES, log: logger().log, tickMs: 5 });
  runner.start();
  const real = link.resolved;
  Object.defineProperty(link, 'resolved', { get() { throw new Error('boom'); }, configurable: true });
  assert.throws(() => runner.update(rules([{ light: 'Hallway' }])), /boom/);
  Object.defineProperty(link, 'resolved', { value: real, configurable: true });
  runner.update(rules([{ light: 'Hallway' }]));
  assert.deepEqual(runner.status().map((x) => x.name), ['Hallway']);
  runner.stop();
});

test('live: after stop() new settings are ignored', () => {
  const link = fakeLink();
  const runner = new MotionRulesRunner({ link, settings: NO_RULES, log: logger().log });
  runner.start();
  runner.stop();
  runner.update(rules([{ light: 'Hallway' }]));
  assert.equal(link.client.listenerCount('motion'), 0);
});

// ---- the file watcher

const block = (motionRules: unknown, extra: Record<string, unknown> = {}) => ({ platform: 'BrilliantLocal', name: 'Brilliant Local', ...extra, motionRules });
const file = (...platforms: unknown[]) => JSON.stringify({ bridge: { name: 'x' }, platforms });
const good = (light = 'Hallway', holdMinutes = 5) => ({ enabled: true, rules: [{ light, holdMinutes, profiles: [{ sensors: ['Entrance motion'], when: 'always' }] }] });

function watcher(startedWith: Record<string, unknown>, initial: string) {
  const state = { text: initial, applied: [] as MotionRulesSettings[] };
  const l = logger();
  const live = new LiveRules({ path: 'config.json', platform: 'BrilliantLocal', startedWith, apply: (s) => state.applied.push(s), log: l.log, read: () => state.text });
  return { state, live, l };
}

test('watcher: changed rules are applied once, the same ones again are not', () => {
  const started = block(good());
  const { state, live, l } = watcher(started, file(started));
  live.check(true);
  assert.equal(state.applied.length, 0);
  state.text = file(block(good('Stairs', 2)));
  live.check();
  live.check();
  assert.equal(state.applied.length, 1);
  assert.equal(state.applied[0].rules[0].light, 'Stairs');
  assert.equal(state.applied[0].rules[0].holdMinutes, 2);
  assert.ok(l.lines.some((x) => /applying the rules now/.test(x)));
});

test('watcher: other settings changing say a restart is needed, once, and the rules still apply', () => {
  const started = block(good(), { mesh: { enabled: true } });
  const { state, live, l } = watcher(started, file(started));
  live.check(true);
  state.text = file(block(good('Stairs'), { mesh: { enabled: false } }));
  live.check();
  live.check();
  assert.equal(state.applied.length, 1);
  assert.equal(l.lines.filter((x) => /restart the plugin/.test(x)).length, 1);
});

test('watcher: a file that is not valid for a moment is not a change, and recovers', () => {
  const started = block(good());
  const { state, live, l } = watcher(started, file(started));
  live.check(true);
  state.text = '{"platforms": [';
  live.check();
  live.check();
  assert.equal(state.applied.length, 0);
  assert.equal(l.lines.filter((x) => /can't be read/.test(x)).length, 1);
  state.text = file(block(good('Stairs')));
  live.check();
  assert.equal(state.applied.length, 1);
});

test('watcher: with two blocks for the platform it follows the one that is the same apart from the rules', () => {
  const mine = block(good(), { name: 'Mine', mesh: { enabled: true } });
  const other = block(good('Stairs'), { name: 'Other' });
  const { state, live } = watcher(mine, file(other, mine));
  live.check(true);
  state.text = file(other, block(good('Stairs', 9), { name: 'Mine', mesh: { enabled: true } }));
  live.check();
  assert.equal(state.applied.length, 1);
  assert.equal(state.applied[0].rules[0].holdMinutes, 9);
});

test('watcher: two blocks that cannot be told apart are left alone, with one warning', () => {
  const mine = block(good());
  const { state, live, l } = watcher(mine, file(mine, mine));
  live.check(true);
  state.text = file(block(good('Stairs')), block(good('Hallway', 3)));
  live.check();
  live.check();
  assert.equal(state.applied.length, 0);
  assert.equal(l.lines.filter((x) => /can't be told apart/.test(x)).length, 1);
});

test('watcher: a mistake in the rules is reported and the valid part still applies; a file without the block does nothing', () => {
  const started = block(good());
  const { state, live, l } = watcher(started, file(started));
  live.check(true);
  state.text = file(block({ enabled: true, rules: [{ light: 'Hallway', profiles: [{ sensors: ['x'], when: 'always' }] }, { light: 'Stairs', mode: 'sideways', profiles: [{ sensors: ['x'], when: 'always' }] }] }));
  live.check();
  assert.equal(state.applied.length, 1);
  assert.ok(l.lines.some((x) => /Settings: /.test(x)));
  state.text = JSON.stringify({ platforms: [{ platform: 'Other' }] });
  live.check();
  assert.equal(state.applied.length, 1);
});

test('watcher: a file that already differs when watching starts is applied at once', () => {
  const started = block(good());
  const { state, live } = watcher(started, file(block(good('Stairs', 7))));
  live.check(true);
  assert.equal(state.applied.length, 1);
  assert.equal(state.applied[0].rules[0].light, 'Stairs');
});

test('watcher: a real file, saved the way the settings page saves it, is noticed and stop() ends it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'live-'));
  const path = join(dir, 'config.json');
  const started = block(good());
  writeFileSync(path, file(started));
  const applied: MotionRulesSettings[] = [];
  const live = new LiveRules({ path, platform: 'BrilliantLocal', startedWith: started, apply: (s) => applied.push(s), log: logger().log, intervalMs: 20 });
  live.start();
  await settle(60);
  writeFileSync(path, file(block(good('Stairs', 4))));
  for (let i = 0; i < 100 && applied.length === 0; i++) await settle(20);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].rules[0].light, 'Stairs');
  live.stop();
  writeFileSync(path, file(block(good('Hallway', 8))));
  await settle(120);
  assert.equal(applied.length, 1, 'nothing after stop()');
});

test('watcher: a file saved with its keys in another order, or with _bridge added, is not "other settings" and not a change', () => {
  const started = block(good(), { mesh: { enabled: true, keysFile: '/k' } });
  const { state, live, l } = watcher(started, file(started));
  live.check(true);
  state.text = JSON.stringify({ platforms: [{ motionRules: { rules: [{ profiles: [{ when: 'always', sensors: ['Entrance motion'] }], holdMinutes: 5, light: 'Hallway' }], enabled: true }, mesh: { keysFile: '/k', enabled: true }, name: 'Brilliant Local', platform: 'BrilliantLocal', _bridge: { username: 'AA:BB' } }] });
  live.check();
  assert.equal(state.applied.length, 0);
  assert.ok(!l.lines.some((x) => /restart the plugin/.test(x)), l.lines.join(' / '));
});

test('watcher: when applying throws it is warned, and the same rules are applied at the next change', () => {
  const started = block(good());
  let fail = true;
  const l = logger();
  const applied: MotionRulesSettings[] = [];
  let text = file(block(good('Stairs')));
  const live = new LiveRules({ path: 'config.json', platform: 'BrilliantLocal', startedWith: started, apply: (s) => { if (fail) throw new Error('boom'); applied.push(s); }, log: l.log, read: () => text });
  live.check();
  assert.ok(l.lines.some((x) => /couldn't check the settings for changes \(boom\)/.test(x)), l.lines.join(' / '));
  fail = false;
  live.check();
  assert.equal(applied.length, 1);
  text = file(block(good('Stairs')));
  live.check();
  assert.equal(applied.length, 1);
});

test('watcher: a save caught half-written is looked at again a moment later, with no new change needed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'live-'));
  const path = join(dir, 'config.json');
  const started = block(good());
  writeFileSync(path, '{"platforms": [');
  const applied: MotionRulesSettings[] = [];
  const live = new LiveRules({ path, platform: 'BrilliantLocal', startedWith: started, apply: (s) => applied.push(s), log: logger().log, intervalMs: 5000 });
  live.start(); // the first look finds it half-written
  assert.equal(applied.length, 0);
  writeFileSync(path, file(block(good('Stairs', 4))));
  for (let i = 0; i < 80 && applied.length === 0; i++) await settle(50);
  live.stop();
  assert.equal(applied.length, 1);
});
