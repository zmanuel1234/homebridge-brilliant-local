// The keep-alive for the panels' motion level reporting while the level log is on (src/panelLevelKeeper.ts), against
// a stand-in panel whose own timer turns reporting off 5 minutes after it was turned on, as a real panel's does.
import test from 'node:test';
import assert from 'node:assert/strict';

import { PanelLevelKeeper } from '../src/panelLevelKeeper.js';

const MIN = 60_000;

/** A panel with Brilliant's 5-minute timer. `restarts`: whether setting it on again while on restarts the timer. */
function panel(o: { restarts: boolean; agent?: 'old' | 'locked' | 'coded' | 'flaky' | 'silent'; latencyMs?: number }) {
  let t = 0;
  let onSince: number | null = null;
  const writes: number[] = [];
  /** Times the panel's own timer turned it off (a gap in the levels). */
  let offs = 0;
  let fail = o.agent === 'flaky' ? 2 : 0;
  let up = true;
  const client = {
    get isUp() {
      return up;
    },
    get state() {
      // 'silent': takes the setting, but no level ever comes (an unreadable level, say)
      return { motionLevel: onSince !== null && o.agent !== 'silent' ? 7 : null };
    },
    ownConfig: async (key: string, value: number) => {
      assert.deepEqual([key, value], ['motionScore', 1], 'the only write is turning reporting on');
      // As the panel client rejects them: the words with "the panel refused: " in front, and a code from a newer agent.
      if (o.agent === 'old') throw new Error('the panel refused: not a setting this agent changes');
      if (o.agent === 'locked') throw new Error('the panel refused: the panel does not let "enable_pir_motion_score" be changed');
      if (o.agent === 'coded') throw Object.assign(new Error('the panel refused: worded some other way'), { refusal: 'not_shown' });
      if (fail > 0) {
        fail--;
        throw new Error('the panel did not answer in time');
      }
      // A busy agent: the write reaches the panel this long after it was sent (the panel's timer keeps running meanwhile).
      if (o.latencyMs) {
        t += o.latencyMs;
        if (onSince !== null && t - onSince >= 5 * MIN) {
          onSince = null;
          offs++;
        }
      }
      writes.push(t);
      const before = onSince !== null ? 1 : 0;
      if (onSince === null || o.restarts) onSince = t;
      return { before, now: 1 };
    },
  };
  return {
    client,
    writes,
    get on() {
      return onSince !== null;
    },
    get offs() {
      return offs;
    },
    now: () => t,
    setUp(v: boolean) {
      up = v;
    },
    turnOn() {
      onSince = t;
    },
    /** Moves the clock, letting the panel's own timer turn reporting off. Returns true when it just went off. */
    advance(ms: number): boolean {
      t += ms;
      if (onSince !== null && t - onSince >= 5 * MIN) {
        onSince = null;
        offs++;
        return true;
      }
      return false;
    },
  };
}

const quiet = () => {
  const lines: string[] = [];
  const log = { info: (m: string) => lines.push(`info ${m}`), warn: (m: string) => lines.push(`warn ${m}`), debug: (m: string) => lines.push(`debug ${m}`) };
  return { log, lines };
};

/** Runs the keeper for `minutes`, a 15-second check each step as its timer would, telling it when the panel turned off. */
async function run(k: PanelLevelKeeper, p: ReturnType<typeof panel>, minutes: number, name = 'Living Room Panel') {
  let offTime = 0;
  for (let i = 0; i < (minutes * MIN) / 15_000; i++) {
    const wentOff = p.advance(15_000);
    if (wentOff) k.onLevel(name, null);
    else (k as unknown as { check(p: unknown): void }).check((k as unknown as { panels: Map<string, unknown> }).panels.get(name));
    await new Promise((r) => setImmediate(r));
    // Off for this step only if it is still off once the keeper has had its chance (the real gap is the agent's ~2 s).
    if (!p.on) offTime += 15_000;
  }
  return offTime;
}

test('keeper: a panel whose timer restarts when set on again is refreshed before its 5 minutes are up: never off', async () => {
  const p = panel({ restarts: true });
  const { log, lines } = quiet();
  const k = new PanelLevelKeeper({ log, now: p.now, checkMs: 1e9 });
  k.add('Living Room Panel', p.client);
  k.start(); // reporting is off: turned on at once
  await new Promise((r) => setImmediate(r));
  assert.equal(p.on, true);
  const off = await run(k, p, 60);
  k.stop();
  assert.equal(off, 0, 'never off in an hour');
  assert.ok(p.writes.length >= 13 && p.writes.length <= 17, `about one write per 4 minutes, got ${p.writes.length}`);
  assert.doesNotMatch(lines.join('\n'), /doesn't restart/);
});

test("keeper: a panel whose timer doesn't restart is noticed, and then only turned on again when it goes off", async () => {
  const p = panel({ restarts: false });
  const { log, lines } = quiet();
  const k = new PanelLevelKeeper({ log, now: p.now, checkMs: 1e9 });
  k.add('Living Room Panel', p.client);
  k.start();
  await new Promise((r) => setImmediate(r));
  const off = await run(k, p, 60);
  k.stop();
  assert.match(lines.join('\n'), /info \[Living Room Panel\] The panel doesn't restart its 5-minute motion level timer/);
  assert.equal(off, 0, 'turned on again as soon as the panel turned it off');
  assert.ok(p.writes.length >= 12 && p.writes.length <= 14, `about one write per 5 minutes, got ${p.writes.length}`);
});

test('keeper: turned off on the settings page, it is left off until turned on there again', async () => {
  const p = panel({ restarts: true });
  const { log, lines } = quiet();
  const k = new PanelLevelKeeper({ log, now: p.now, checkMs: 1e9 });
  k.add('Living Room Panel', p.client);
  k.start();
  await new Promise((r) => setImmediate(r));
  k.onUserSet('Living Room Panel', false);
  p.advance(5 * MIN); // the user's off, or the panel's timer: either way it is off now
  k.onLevel('Living Room Panel', null);
  const writes = p.writes.length;
  await run(k, p, 20);
  assert.equal(p.writes.length, writes, 'nothing written while paused');
  assert.match(lines.join('\n'), /turned off on the settings page: not kept on/);
  p.turnOn();
  k.onUserSet('Living Room Panel', true);
  const off = await run(k, p, 20);
  assert.equal(off, 0, 'kept on again');
  k.stop();
});

test('keeper: after stop() nothing is written, so the panel turns it off by itself', async () => {
  const p = panel({ restarts: true });
  const { log } = quiet();
  const k = new PanelLevelKeeper({ log, now: p.now, checkMs: 1e9 });
  k.add('Living Room Panel', p.client);
  k.start();
  await new Promise((r) => setImmediate(r));
  k.stop();
  const writes = p.writes.length;
  for (let i = 0; i < 40; i++) {
    if (p.advance(15_000)) k.onLevel('Living Room Panel', null);
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(p.writes.length, writes);
  assert.equal(p.on, false, 'off within 5 minutes, by the panel');
});

test('keeper: an agent too old for the setting, or a panel that does not let it be changed, is warned about once and left alone', async () => {
  for (const agent of ['old', 'locked', 'coded'] as const) {
    const p = panel({ restarts: true, agent });
    const { log, lines } = quiet();
    const k = new PanelLevelKeeper({ log, now: p.now, checkMs: 1e9 });
    k.add('Living Room Panel', p.client);
    k.start();
    await new Promise((r) => setImmediate(r));
    await run(k, p, 30);
    k.stop();
    const warns = lines.filter((l) => l.startsWith('warn'));
    assert.equal(warns.length, 1, agent);
    assert.match(warns[0], /can't be kept on .*Install the agent again on the Setup tab/);
  }
});

test('keeper: a write that fails is tried again later, waiting longer each time, with one warning', async () => {
  const p = panel({ restarts: true, agent: 'flaky' });
  const { log, lines } = quiet();
  const k = new PanelLevelKeeper({ log, now: p.now, checkMs: 1e9, backoffMs: 30_000 });
  k.add('Living Room Panel', p.client);
  k.start();
  await new Promise((r) => setImmediate(r));
  assert.equal(p.on, false, 'the first try failed');
  await run(k, p, 3);
  assert.equal(p.on, true, 'on after the panel answered again');
  assert.equal(lines.filter((l) => l.startsWith('warn')).length, 1, 'warned once, not at every try');
  k.stop();
});

test('keeper: nothing is written while the panel is not connected; it is looked at again when it connects', async () => {
  const p = panel({ restarts: true });
  const { log } = quiet();
  const k = new PanelLevelKeeper({ log, now: p.now, checkMs: 1e9 });
  k.add('Living Room Panel', p.client);
  p.setUp(false);
  k.start();
  await run(k, p, 10);
  assert.equal(p.writes.length, 0);
  p.setUp(true);
  k.onUp('Living Room Panel');
  await new Promise((r) => setTimeout(r, 3100));
  assert.equal(p.writes.length, 1);
  k.stop();
});

test('keeper: the page\'s Turn off is not undone: the keeper is paused before the write, so the panel going off is left alone', async () => {
  const p = panel({ restarts: true });
  const { log } = quiet();
  const k = new PanelLevelKeeper({ log, now: p.now, checkMs: 1e9 });
  k.add('Living Room Panel', p.client);
  k.start();
  await new Promise((r) => setImmediate(r));
  const writes = p.writes.length;
  // As PanelSelf does it: told before the write; the agent then pushes the state with no level during its read-back.
  k.onUserSet('Living Room Panel', false);
  p.advance(5 * MIN);
  k.onLevel('Living Room Panel', null);
  await new Promise((r) => setImmediate(r));
  assert.equal(p.writes.length, writes, 'not turned on again');
  k.stop();
});

test('keeper: a panel that takes the setting but reports no level is not written to every 15 s: it backs off', async () => {
  const p = panel({ restarts: true, agent: 'silent' });
  const { log, lines } = quiet();
  const k = new PanelLevelKeeper({ log, now: p.now, checkMs: 1e9 });
  k.add('Living Room Panel', p.client);
  k.start();
  await run(k, p, 60);
  k.stop();
  assert.ok(p.writes.length <= 8, `a few writes an hour, backing off, not 240: got ${p.writes.length}`);
  assert.equal(lines.filter((l) => l.startsWith('warn')).length, 1);
  assert.match(lines.find((l) => l.startsWith('warn')) ?? '', /took the setting but reported no level/);
});

test("keeper: a disconnect soon after a refresh is not taken for the panel's timer", async () => {
  const p = panel({ restarts: true });
  const { log, lines } = quiet();
  const k = new PanelLevelKeeper({ log, now: p.now, checkMs: 1e9 });
  k.add('Living Room Panel', p.client);
  k.start();
  await new Promise((r) => setImmediate(r));
  await run(k, p, 4.75); // past the first refresh at 4.5 minutes
  p.setUp(false);
  k.onLevel('Living Room Panel', null); // the client says "no level" when the connection drops
  p.setUp(true);
  await run(k, p, 30);
  k.stop();
  assert.doesNotMatch(lines.join('\n'), /doesn't restart/);
  const gaps = p.writes.slice(1).map((w, i) => w - p.writes[i]);
  assert.ok(gaps.every((g) => g < 5 * MIN), 'still refreshing before the 5 minutes');
});

test('keeper: a connection that keeps dropping and coming back does not skip the back-off', async () => {
  const p = panel({ restarts: true, agent: 'locked' });
  const { log } = quiet();
  const k = new PanelLevelKeeper({ log, now: p.now, checkMs: 1e9 });
  k.add('Living Room Panel', p.client);
  const inner = (k as unknown as { panels: Map<string, { nextTryAt: number; failures: number }> }).panels.get('Living Room Panel')!;
  inner.failures = 3;
  inner.nextTryAt = p.now() + 10 * MIN;
  k.onUp('Living Room Panel');
  assert.equal(inner.nextTryAt, p.now() + 10 * MIN);
  k.stop();
});

test('keeper: the refresh leaves room before the panel\'s 5 minutes even when the agent takes 20 s to write it', async () => {
  const p = panel({ restarts: true, latencyMs: 20_000 });
  const { log } = quiet();
  const k = new PanelLevelKeeper({ log, now: p.now, checkMs: 1e9 });
  k.add('Living Room Panel', p.client);
  k.start();
  await new Promise((r) => setImmediate(r));
  await run(k, p, 120);
  k.stop();
  assert.equal(p.offs, 0, 'the panel never turned it off in two hours');
  const gaps = p.writes.slice(1).map((w, i) => w - p.writes[i]);
  assert.ok(gaps.every((g) => g <= 4 * MIN + 15_000 + 20_000), `every refresh within 4 minutes and a check, got ${Math.max(...gaps) / 1000} s`);
});
