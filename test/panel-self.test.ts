// Changes to a panel's own settings (motion thresholds, screen brightness, volumes): the page's
// request is checked, the answer says what happened, and a failure is in the log.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Logging } from 'homebridge';
import { LIMITS_FOLDER, MAX_LIMIT } from '../src/limits.js';
import * as msg from '../src/mesh/messages.js';
import { WRITABLE_RANGES } from '../src/mesh/messages.js';
import { PANEL_RANGES, panelValueProblem } from '../src/panelCopies.js';
import { RANGES, rangesScript } from '../src/ranges.js';
import { PanelClient } from '../src/panels/client.js';
import { PANEL_SELF_FILE, PANEL_SELF_KEYS, PANEL_SELF_RANGES, PANEL_SELF_REQUEST_FILE, PanelSelf, panelLoadProblem, panelSelfProblem, parsePanelSelfRequest, type PanelSelfState } from '../src/panelSelf.js';
import { SetupRoutes, type Deps } from '../src/homebridge-ui/routes.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) assert.fail('timed out waiting');
    await wait(5);
  }
}

function setup(client: { isUp: boolean; ownConfig(key: string, value: number): Promise<{ before: number | null; now: number }>; loadConfig?(load: string, key: string, value: number): Promise<{ before: number | null; now: number }> }) {
  const warns: string[] = [];
  const infos: string[] = [];
  const log = { debug: () => undefined, warn: (m: string) => warns.push(m), info: (m: string) => infos.push(m), error: () => undefined } as unknown as Logging;
  const dir = join(mkdtempSync(join(tmpdir(), 'panelself-')), LIMITS_FOLDER);
  mkdirSync(dir, { recursive: true });
  let changed = 0;
  const self = new PanelSelf({ dir, panels: () => [{ name: 'Hall panel', client }], log, onChanged: () => void changed++, pollMs: 10 });
  const state = (): PanelSelfState => JSON.parse(readFileSync(join(dir, PANEL_SELF_FILE), 'utf8')) as PanelSelfState;
  const send = async (r: Record<string, unknown>) => {
    const id = `r${Math.random().toString(36).slice(2, 8)}`;
    writeFileSync(join(dir, PANEL_SELF_REQUEST_FILE), JSON.stringify({ id, at: Date.now(), action: 'set', ...r }));
    await until(() => state().result?.id === id);
    return state().result!;
  };
  return { self, dir, state, send, warns, infos, changed: () => changed };
}

test('panel settings: only the listed settings, within their ranges', () => {
  for (const [k, v] of [['motionLow', 0], ['motionHigh', 100], ['brightness', 1], ['brightness', 15], ['mediaVolume', 0], ['alertVolume', 100], ['motionScore', 0], ['motionScore', 1]]) assert.equal(panelSelfProblem(k, v), null, `${k}=${v}`);
  for (const [k, v] of [['motionLow', 256], ['brightness', 0], ['brightness', 16], ['muted', 1], ['mediaVolume', 5.5], ['mediaVolume', '5'], ['reboot', 1], ['screen_on_config', 1], ['', 1],
    ['motionScore', 2], ['motionScore', -1], ['motionScore', true], ['enable_pir_motion_score', 1], ['confirmMotion', 0]]) assert.ok(panelSelfProblem(k, v), `${k}=${v}`);
  assert.deepEqual([...PANEL_SELF_KEYS], ['motionLow', 'motionHigh', 'motionScore', 'brightness', 'mediaVolume', 'alertVolume']);
});

test('panel settings request: only a valid, recent one is taken', () => {
  const now = 1_000_000;
  const ok = { id: 'a-1', at: now, action: 'set', panel: 'Hall panel', key: 'brightness', value: 9 };
  assert.deepEqual(parsePanelSelfRequest(JSON.stringify(ok), now), { id: 'a-1', panel: 'Hall panel', action: 'set', key: 'brightness', value: 9 });
  const bad: unknown[] = ['nope', null, { ...ok, at: now - 61_000 }, { ...ok, at: now + 6000 }, { ...ok, id: '../x' }, { ...ok, key: 'reboot' }, { ...ok, value: 99 }, { ...ok, panel: '' }, { ...ok, panel: 'x'.repeat(65) }, { ...ok, action: 'undo' }];
  for (const r of bad) assert.equal(parsePanelSelfRequest(typeof r === 'string' ? r : JSON.stringify(r), now), null, JSON.stringify(r));
});

test('panel settings: a change is made, answered, logged and the panels are read again', async () => {
  const calls: [string, number][] = [];
  const t = setup({ isUp: true, ownConfig: async (k, v) => (calls.push([k, v]), { before: 7, now: v }) });
  t.self.start();
  try {
    const r = await t.send({ panel: 'Hall panel', key: 'brightness', value: 9 });
    assert.equal(r.ok, true);
    assert.equal(r.value, 9, 'what the panel shows now, for the page to show at once');
    assert.match(r.message, /Hall panel: screen brightness is now 9 \(was 7\)/);
    assert.deepEqual(calls, [['brightness', 9]]);
    assert.equal(t.changed(), 1);
    assert.match(t.infos.join('\n'), /Hall panel screen brightness changed from 7 to 9/);
  } finally {
    t.self.stop();
  }
});

test('panel settings: a refused or failed change says why, is in the log, and changes nothing else', async () => {
  let up = true;
  const t = setup({
    get isUp() {
      return up;
    },
    ownConfig: async () => {
      throw new Error('the panel kept 7');
    },
  });
  t.self.start();
  try {
    const failed = await t.send({ panel: 'Hall panel', key: 'brightness', value: 9 });
    assert.equal(failed.ok, false);
    assert.match(failed.message, /was not changed \(the panel kept 7\)/);
    assert.match(t.warns.join('\n'), /screen brightness not changed: the panel kept 7/);
    const unknown = await t.send({ panel: 'Other panel', key: 'brightness', value: 9 });
    assert.match(unknown.message, /no panel called "Other panel"/);
    up = false;
    const down = await t.send({ panel: 'Hall panel', key: 'brightness', value: 9 });
    assert.match(down.message, /not connected, so nothing was changed/);
    assert.equal(t.changed(), 0);
    // An invalid request is answered as dropped, and nothing is written.
    writeFileSync(join(t.dir, PANEL_SELF_REQUEST_FILE), JSON.stringify({ id: 'zz', at: Date.now(), action: 'set', panel: 'Hall panel', key: 'reboot', value: 1 }));
    await wait(80);
    assert.equal(t.state().result?.id, 'zz');
    assert.equal(t.state().result?.ok, false);
  } finally {
    t.self.stop();
  }
});

test('panel settings: the page\'s routes check the request and write it for the plugin', () => {
  const dir = mkdtempSync(join(tmpdir(), 'panelself-routes-'));
  mkdirSync(join(dir, LIMITS_FOLDER), { recursive: true });
  const r = new SetupRoutes({ storagePath: dir } as unknown as Deps);
  for (const body of [undefined, {}, { panel: 'P', key: 'reboot', value: 1 }, { panel: 'P', key: 'brightness', value: 0 }, { panel: '', key: 'brightness', value: 5 }, { key: 'brightness', value: 5 }]) {
    assert.equal(r.panelSelfRequest(body as never).ok, false, JSON.stringify(body));
  }
  assert.equal(r.panelSelf().state, null);
  const ok = r.panelSelfRequest({ panel: 'P', key: 'brightness', value: 5 });
  assert.equal(ok.ok, true);
  const written = JSON.parse(readFileSync(join(dir, LIMITS_FOLDER, PANEL_SELF_REQUEST_FILE), 'utf8')) as Record<string, unknown>;
  assert.equal(written.id, ok.id);
  assert.equal(written.key, 'brightness');
  // A second one while the first still waits is refused.
  assert.equal(r.panelSelfRequest({ panel: 'P', key: 'brightness', value: 6 }).ok, false);
});

test('panel settings: the motion level keep-alive is told before the write, not after (so it never undoes a Turn off)', async () => {
  const order: string[] = [];
  const warns: string[] = [];
  const log = { debug: () => undefined, warn: (m: string) => warns.push(m), info: () => undefined, error: () => undefined } as unknown as Logging;
  const dir = join(mkdtempSync(join(tmpdir(), 'panelself-')), LIMITS_FOLDER);
  mkdirSync(dir, { recursive: true });
  const client = { isUp: true, ownConfig: async (k: string, v: number) => (order.push(`write ${k}=${v}`), { before: 1, now: v }) };
  const self = new PanelSelf({ dir, panels: () => [{ name: 'Hall panel', client }], log, onChanged: () => undefined, onBeforeSet: (p, k, v) => order.push(`before ${p} ${k}=${v}`), pollMs: 10 });
  self.start();
  try {
    writeFileSync(join(dir, PANEL_SELF_REQUEST_FILE), JSON.stringify({ id: 'r1', at: Date.now(), action: 'set', panel: 'Hall panel', key: 'motionScore', value: 0 }));
    await until(() => order.length === 2);
    assert.deepEqual(order, ['before Hall panel motionScore=0', 'write motionScore=0']);
  } finally {
    self.stop();
  }
});

test('panel settings: motion level reporting is said as on or off, and an agent from before it says what to do', async () => {
  const calls: [string, number][] = [];
  let old: false | 'words' | 'code' = false;
  // As the panel client rejects it: "the panel refused: " and the agent's words, or (a newer agent) a code with any words.
  const refusal = (): Error => (old === 'code' ? Object.assign(new Error('the panel refused: worded some other way'), { refusal: 'unsupported' }) : new Error('the panel refused: not a setting this agent changes'));
  const t = setup({ isUp: true, ownConfig: async (k, v) => { if (old) throw refusal(); calls.push([k, v]); return { before: 1 - v, now: v }; } });
  t.self.start();
  try {
    const on = await t.send({ panel: 'Hall panel', key: 'motionScore', value: 1 });
    assert.equal(on.ok, true);
    assert.equal(on.value, 1);
    assert.equal(on.message, 'Hall panel: motion level reporting is now on (was off).');
    assert.match(t.infos.join('\n'), /Hall panel motion level reporting changed from off to on/);
    const off = await t.send({ panel: 'Hall panel', key: 'motionScore', value: 0 });
    assert.equal(off.message, 'Hall panel: motion level reporting is now off (was on).');
    assert.deepEqual(calls, [['motionScore', 1], ['motionScore', 0]]);
    assert.equal((await t.send({ panel: 'Hall panel', key: 'motionScore', value: 2 })).ok, false, 'out of range: refused before the panel');
    assert.equal(calls.length, 2);
    for (const how of ['words', 'code'] as const) {
      old = how;
      const refused = await t.send({ panel: 'Hall panel', key: 'motionScore', value: 1 });
      assert.equal(refused.ok, false);
      assert.match(refused.message, /too old for this setting: install it again on the Setup tab/, how);
    }
  } finally {
    t.self.stop();
  }
});

test("panel settings: an agent from before this existed says so, at once, instead of timing out", async () => {
  const client = new PanelClient({ host: '127.0.0.1', port: 1, token: 'a'.repeat(64) });
  const inner = client as unknown as { up: boolean; send: (b: unknown) => void; body: (b: Record<string, unknown>) => void };
  inner.up = true;
  inner.send = () => undefined;
  const other = client.ownConfig('brightness', 9);
  inner.body({ ev: 'error', message: 'something else' }); // another error is not this request's
  let settled = false;
  void other.then(() => (settled = true), () => (settled = true));
  await wait(10);
  assert.equal(settled, false);
  inner.body({ ev: 'error', message: 'unknown request' });
  await assert.rejects(other, /agent is too old for this: install it again on the Setup tab/);
});

test('panel client: a change of only the motion level is a "level", not a new report of the lights; the first state after connecting always is', () => {
  const client = new PanelClient({ host: '127.0.0.1', port: 1, token: 'a'.repeat(64) });
  const inner = client as unknown as { body: (b: Record<string, unknown>) => void; stateSinceUp: boolean; up: boolean; markDown(reason: string): void };
  const seen: string[] = [];
  client.on('state', (s) => seen.push(`state ${s.motion} ${s.motionLevel}`));
  client.on('level', (l) => seen.push(`level ${l}`));
  const loads = [{ id: 'gangbox_peripheral_0', name: 'L', kind: 'light', on: true, level: 500, max: 1000, dimmable: true, online: true }];
  const state = (motion: boolean, motionLevel?: unknown) => inner.body({ ev: 'state', panel: 'p', loads, motion, ...(motionLevel === undefined ? {} : { motionLevel }) });
  state(false); // an older agent: no level at all
  assert.deepEqual(seen.splice(0), ['state false null']);
  state(false, 60);
  assert.deepEqual(seen.splice(0), ['level 60'], 'only the level moved');
  state(false, 89);
  state(false, 89);
  assert.deepEqual(seen.splice(0), ['level 89', 'state false 89'], 'the same again is a state as before (the agent only sends changes)');
  state(true, 74);
  assert.deepEqual(seen.splice(0), ['state true 74', 'level 74'], 'motion changed with it: both, the state first');
  for (const silly of [-1, 'x', null, Infinity, 1e9]) {
    state(true, silly);
    state(true, 74);
  }
  assert.deepEqual(seen.splice(0).filter((x) => x.startsWith('level')), Array(5).fill(['level null', 'level 74']).flat(), 'a silly level is no level');
  // The panel goes away: its level says nothing now (once), and the first state after it is a full one even if only the level differs.
  inner.up = true;
  inner.markDown('test');
  inner.markDown('test');
  assert.deepEqual(seen.splice(0).filter((x) => x.startsWith('level')), ['level null']);
  assert.equal(client.state?.motionLevel, null);
  inner.stateSinceUp = false; // as when the connection comes up again
  state(true, 74);
  assert.deepEqual(seen.splice(0), ['state true 74', 'level 74'], 'a full state after reconnecting, though only the level differs from before');
});

// A panel stand-in that keeps its two volumes, so "Mute on" and "Mute off" can be followed through.
function volumesPanel(start: { mediaVolume: number; alertVolume: number }, failOn?: { key: string; value: number }) {
  const now: Record<string, number> = { ...start };
  const calls: [string, number][] = [];
  return {
    now,
    calls,
    client: {
      isUp: true,
      ownConfig: async (key: string, value: number) => {
        calls.push([key, value]);
        if (failOn && failOn.key === key && failOn.value === value) throw new Error('the panel did not answer');
        const before = now[key] ?? null;
        now[key] = value;
        return { before, now: value };
      },
    },
  };
}

test('mute: Mute on remembers the volumes in the plugin, Mute off puts them back (also after a restart)', async () => {
  const p = volumesPanel({ mediaVolume: 49, alertVolume: 50 });
  const t = setup(p.client);
  t.self.start();
  let dir = t.dir;
  try {
    const on = await t.send({ panel: 'Hall panel', action: 'mute', on: true });
    assert.equal(on.ok, true);
    assert.equal(on.key, 'mute');
    assert.deepEqual(on.volumes, { mediaVolume: 0, alertVolume: 0 });
    assert.deepEqual(p.now, { mediaVolume: 0, alertVolume: 0 });
    assert.deepEqual(t.state().saved, { 'Hall panel': { mediaVolume: 49, alertVolume: 50 } });
    assert.match(t.infos.join('\n'), /Hall panel muted \(both volumes; they were media 49, alert 50\)/);
    // Pressing it again while muted must not overwrite what was remembered with zeros.
    const again = await t.send({ panel: 'Hall panel', action: 'mute', on: true });
    assert.match(again.message, /already 0/);
    assert.deepEqual(t.state().saved, { 'Hall panel': { mediaVolume: 49, alertVolume: 50 } });
  } finally {
    t.self.stop();
  }
  // A new plugin run (same folder) still knows the volumes.
  const warns: string[] = [];
  const log = { debug: () => undefined, warn: (m: string) => warns.push(m), info: () => undefined, error: () => undefined } as unknown as Logging;
  const self2 = new PanelSelf({ dir, panels: () => [{ name: 'Hall panel', client: p.client }], log, onChanged: () => undefined, pollMs: 10 });
  self2.start();
  try {
    const read = (): PanelSelfState => JSON.parse(readFileSync(join(dir, PANEL_SELF_FILE), 'utf8')) as PanelSelfState;
    const id = 'off1';
    writeFileSync(join(dir, PANEL_SELF_REQUEST_FILE), JSON.stringify({ id, at: Date.now(), action: 'mute', panel: 'Hall panel', on: false }));
    await until(() => read().result?.id === id);
    assert.equal(read().result?.ok, true);
    assert.deepEqual(p.now, { mediaVolume: 49, alertVolume: 50 });
    assert.equal(read().saved?.['Hall panel'], undefined, 'nothing left to put back');
    // Mute off with nothing remembered changes nothing.
    const calls = p.calls.length;
    writeFileSync(join(dir, PANEL_SELF_REQUEST_FILE), JSON.stringify({ id: 'off2', at: Date.now(), action: 'mute', panel: 'Hall panel', on: false }));
    await until(() => read().result?.id === 'off2');
    assert.equal(read().result?.ok, false);
    assert.match(read().result!.message, /no earlier volumes are saved/);
    assert.equal(p.calls.length, calls);
  } finally {
    self2.stop();
  }
  dir = '';
});

test('mute: when the second volume cannot be set, the first is put back; when that fails too, Mute off can still finish', async () => {
  const p = volumesPanel({ mediaVolume: 49, alertVolume: 50 }, { key: 'alertVolume', value: 0 });
  const t = setup(p.client);
  t.self.start();
  try {
    const r = await t.send({ panel: 'Hall panel', action: 'mute', on: true });
    assert.equal(r.ok, false);
    assert.match(r.message, /mute was not done/);
    assert.deepEqual(p.now, { mediaVolume: 49, alertVolume: 50 }, 'the media volume was put back');
    assert.equal(t.state().saved?.['Hall panel'], undefined);
  } finally {
    t.self.stop();
  }
  let failBack = true;
  const now: Record<string, number> = { mediaVolume: 49, alertVolume: 50 };
  const client = {
    isUp: true,
    ownConfig: async (key: string, value: number) => {
      if (key === 'alertVolume' && value === 0) throw new Error('the panel did not answer');
      if (key === 'mediaVolume' && value === 49 && failBack) throw new Error('the panel did not answer');
      const before = now[key]!;
      now[key] = value;
      return { before, now: value };
    },
  };
  const t2 = setup(client);
  t2.self.start();
  try {
    const r = await t2.send({ panel: 'Hall panel', action: 'mute', on: true });
    assert.equal(r.ok, false);
    assert.match(r.message, /media volume is still 0/);
    assert.deepEqual(t2.state().saved, { 'Hall panel': { mediaVolume: 49, alertVolume: null } });
    failBack = false;
    const off = await t2.send({ panel: 'Hall panel', action: 'mute', on: false });
    assert.equal(off.ok, true);
    assert.equal(now.mediaVolume, 49);
    assert.equal(t2.state().saved?.['Hall panel'], undefined);
  } finally {
    t2.self.stop();
  }
});

test('mute: requests are checked, and the page\'s route writes them', () => {
  const now = Date.now();
  assert.deepEqual(parsePanelSelfRequest(JSON.stringify({ id: 'a1', at: now, action: 'mute', panel: 'P', on: true }), now), { id: 'a1', panel: 'P', action: 'mute', on: true, which: 'all', was: { mediaVolume: null, alertVolume: null } });
  for (const bad of [{ on: 'yes' }, {}, { on: 1 }, { on: true, which: 'both' }, { on: true, which: 5 }]) assert.equal(parsePanelSelfRequest(JSON.stringify({ id: 'a1', at: now, action: 'mute', panel: 'P', ...bad }), now), null);
  const dir = mkdtempSync(join(tmpdir(), 'panelself-mute-'));
  mkdirSync(join(dir, LIMITS_FOLDER), { recursive: true });
  const r = new SetupRoutes({ storagePath: dir } as unknown as Deps);
  assert.equal(r.panelSelfRequest({ panel: 'P', action: 'mute' } as never).ok, false);
  assert.equal(r.panelSelfRequest({ panel: 'P', action: 'mute', on: 'x' } as never).ok, false);
  assert.equal(r.panelSelfRequest({ panel: 'P', action: 'mute', on: true, which: 'both' } as never).ok, false);
  assert.equal(r.panelSelfRequest({ panel: 'P', action: 'mute', on: false } as never).ok, true);
  const written = JSON.parse(readFileSync(join(dir, LIMITS_FOLDER, PANEL_SELF_REQUEST_FILE), 'utf8')) as Record<string, unknown>;
  assert.equal(written.action, 'mute');
  assert.equal(written.on, false);
  assert.equal(written.which, 'all');
  rmSync(join(dir, LIMITS_FOLDER, PANEL_SELF_REQUEST_FILE));
  assert.equal(r.panelSelfRequest({ panel: 'P', action: 'mute', on: true, which: 'alert', was: { mediaVolume: 49, alertVolume: 500 } } as never).ok, true);
  const w = JSON.parse(readFileSync(join(dir, LIMITS_FOLDER, PANEL_SELF_REQUEST_FILE), 'utf8')) as Record<string, unknown>;
  assert.equal(w.which, 'alert');
  assert.deepEqual(w.was, { mediaVolume: 49, alertVolume: null }, 'a value out of range is dropped');
});

test('mute: after an unfinished mute, pressing Mute on again keeps the remembered volume instead of the 0', async () => {
  let failMedia = true;
  const now: Record<string, number> = { mediaVolume: 49, alertVolume: 50 };
  const client = {
    isUp: true,
    ownConfig: async (key: string, value: number) => {
      if (key === 'alertVolume' && value === 0 && failMedia) throw new Error('the panel did not answer');
      if (key === 'mediaVolume' && value === 49 && failMedia) throw new Error('the panel did not answer');
      const before = now[key]!;
      now[key] = value;
      return { before, now: value };
    },
  };
  const t = setup(client);
  t.self.start();
  try {
    const first = await t.send({ panel: 'Hall panel', action: 'mute', on: true });
    assert.equal(first.ok, false);
    assert.deepEqual(t.state().saved, { 'Hall panel': { mediaVolume: 49, alertVolume: null } });
    failMedia = false;
    const second = await t.send({ panel: 'Hall panel', action: 'mute', on: true });
    assert.equal(second.ok, true);
    assert.deepEqual(t.state().saved, { 'Hall panel': { mediaVolume: 49, alertVolume: 50 } }, 'the 49 was kept, the alert volume learned');
    const off = await t.send({ panel: 'Hall panel', action: 'mute', on: false });
    assert.equal(off.ok, true);
    assert.deepEqual(now, { mediaVolume: 49, alertVolume: 50 });
  } finally {
    t.self.stop();
  }
});

test('mute: the first volume is remembered on disk before the second is written, and a panel named like an object property is harmless', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'panelself-name-')), LIMITS_FOLDER);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'panel-volumes.json'), '{"__proto__":{"mediaVolume":5,"alertVolume":5},"ok":{"mediaVolume":1,"alertVolume":null}}');
  let seenOnDisk: unknown = null;
  const client = {
    isUp: true,
    ownConfig: async (key: string, value: number) => {
      if (key === 'alertVolume') seenOnDisk = JSON.parse(readFileSync(join(dir, 'panel-volumes.json'), 'utf8'));
      return { before: 40, now: value };
    },
  };
  const log = { debug: () => undefined, warn: () => undefined, info: () => undefined, error: () => undefined } as unknown as Logging;
  const self = new PanelSelf({ dir, panels: () => [{ name: 'constructor', client }], log, onChanged: () => undefined, pollMs: 10 });
  self.start();
  try {
    const state = (): PanelSelfState => JSON.parse(readFileSync(join(dir, PANEL_SELF_FILE), 'utf8')) as PanelSelfState;
    writeFileSync(join(dir, PANEL_SELF_REQUEST_FILE), JSON.stringify({ id: 'n1', at: Date.now(), action: 'mute', panel: 'constructor', on: false }));
    await until(() => state().result?.id === 'n1');
    assert.equal(state().result?.ok, false, 'nothing remembered for that name');
    assert.match(state().result!.message, /no earlier volumes are saved/);
    writeFileSync(join(dir, PANEL_SELF_REQUEST_FILE), JSON.stringify({ id: 'n2', at: Date.now(), action: 'mute', panel: 'constructor', on: true }));
    await until(() => state().result?.id === 'n2');
    assert.deepEqual((seenOnDisk as Record<string, unknown>).constructor, { mediaVolume: 40, alertVolume: null });
    assert.deepEqual(state().saved?.ok, { mediaVolume: 1, alertVolume: null });
  } finally {
    self.stop();
  }
});

test('mute: media and alert volume can each be muted and unmuted on their own', async () => {
  const p = volumesPanel({ mediaVolume: 49, alertVolume: 50 });
  const t = setup(p.client);
  t.self.start();
  try {
    const m = await t.send({ panel: 'Hall panel', action: 'mute', on: true, which: 'media' });
    assert.equal(m.ok, true);
    assert.deepEqual(p.now, { mediaVolume: 0, alertVolume: 50 }, 'the alert volume is untouched');
    assert.deepEqual(t.state().saved, { 'Hall panel': { mediaVolume: 49, alertVolume: null } });
    const a = await t.send({ panel: 'Hall panel', action: 'mute', on: true, which: 'alert' });
    assert.equal(a.ok, true);
    assert.deepEqual(p.now, { mediaVolume: 0, alertVolume: 0 });
    assert.deepEqual(t.state().saved, { 'Hall panel': { mediaVolume: 49, alertVolume: 50 } });
    // Unmuting the alert volume alone leaves the media volume muted and still remembered.
    const ua = await t.send({ panel: 'Hall panel', action: 'mute', on: false, which: 'alert' });
    assert.equal(ua.ok, true);
    assert.deepEqual(p.now, { mediaVolume: 0, alertVolume: 50 });
    assert.deepEqual(t.state().saved, { 'Hall panel': { mediaVolume: 49, alertVolume: null } });
    // Nothing remembered for the alert volume now: that is said, and nothing is written.
    const calls = p.calls.length;
    const again = await t.send({ panel: 'Hall panel', action: 'mute', on: false, which: 'alert' });
    assert.equal(again.ok, false);
    assert.equal(p.calls.length, calls);
    const all = await t.send({ panel: 'Hall panel', action: 'mute', on: false });
    assert.equal(all.ok, true);
    assert.deepEqual(p.now, { mediaVolume: 49, alertVolume: 50 });
    assert.equal(t.state().saved?.['Hall panel'], undefined);
    // A single volume that is already 0 and has nothing remembered is reported, not "remembered" as 0.
    const z = volumesPanel({ mediaVolume: 0, alertVolume: 50 });
    const t2 = setup(z.client);
    t2.self.start();
    try {
      const r = await t2.send({ panel: 'Hall panel', action: 'mute', on: true, which: 'media' });
      assert.match(r.message, /already 0/);
      assert.equal(t2.state().saved?.['Hall panel'], undefined);
    } finally {
      t2.self.stop();
    }
  } finally {
    t.self.stop();
  }
});

test('mute: a volume set by hand replaces what was remembered, so Mute off never undoes it', async () => {
  const p = volumesPanel({ mediaVolume: 49, alertVolume: 50 });
  const t = setup(p.client);
  t.self.start();
  try {
    await t.send({ panel: 'Hall panel', action: 'mute', on: true, which: 'media' });
    assert.deepEqual(t.state().saved, { 'Hall panel': { mediaVolume: 49, alertVolume: null } });
    const set = await t.send({ panel: 'Hall panel', key: 'mediaVolume', value: 30 });
    assert.equal(set.ok, true);
    assert.equal(t.state().saved?.['Hall panel'], undefined, 'the old 49 is no longer remembered');
    await t.send({ panel: 'Hall panel', action: 'mute', on: true, which: 'alert' });
    assert.deepEqual(t.state().saved, { 'Hall panel': { mediaVolume: null, alertVolume: 50 } });
    const off = await t.send({ panel: 'Hall panel', action: 'mute', on: false });
    assert.equal(off.ok, true);
    assert.deepEqual(p.now, { mediaVolume: 30, alertVolume: 50 }, 'the media volume the person set stays');
  } finally {
    t.self.stop();
  }
});

test('mute: a write whose answer was lost is still remembered (from what the page showed), and a volume already 0 is not remembered as 0', async () => {
  const now: Record<string, number> = { mediaVolume: 49, alertVolume: 50 };
  const client = {
    isUp: true,
    ownConfig: async (key: string, value: number) => {
      const before = now[key]!;
      now[key] = value;
      if (key === 'mediaVolume' && value === 0) throw new Error('the panel did not answer'); // written, but the answer was lost
      return { before, now: value };
    },
  };
  const t = setup(client);
  t.self.start();
  try {
    const r = await t.send({ panel: 'Hall panel', action: 'mute', on: true, which: 'media', was: { mediaVolume: 49, alertVolume: 50 } });
    assert.equal(r.ok, false);
    assert.match(r.message, /may have changed/);
    assert.deepEqual(now, { mediaVolume: 0, alertVolume: 50 });
    assert.deepEqual(t.state().saved, { 'Hall panel': { mediaVolume: 49, alertVolume: null } }, 'Unmute can still put the 49 back');
  } finally {
    t.self.stop();
  }
  const z = volumesPanel({ mediaVolume: 0, alertVolume: 50 });
  const t2 = setup(z.client);
  t2.self.start();
  try {
    const r = await t2.send({ panel: 'Hall panel', action: 'mute', on: true });
    assert.equal(r.ok, true);
    assert.deepEqual(t2.state().saved, { 'Hall panel': { mediaVolume: null, alertVolume: 50 } }, 'media 0 is not remembered as 0');
    const both = volumesPanel({ mediaVolume: 0, alertVolume: 0 });
    const t3 = setup(both.client);
    t3.self.start();
    try {
      const again = await t3.send({ panel: 'Hall panel', action: 'mute', on: true });
      assert.match(again.message, /already 0/);
      assert.equal(t3.state().saved?.['Hall panel'], undefined);
    } finally {
      t3.self.stop();
    }
  } finally {
    t2.self.stop();
  }
});

test('panel light dim range: only a light of the panel, the two dim settings, within their ranges', () => {
  for (const [l, k, v] of [['gangbox_peripheral_0', 'dimMin', 0], ['gangbox_peripheral_3', 'dimMin', 500], ['gangbox_peripheral_12', 'dimMax', 500], ['gangbox_peripheral_0', 'dimMax', 1000]]) assert.equal(panelLoadProblem(l, k, v), null, `${l} ${k}=${v}`);
  for (const [l, k, v] of [['gangbox_peripheral_0', 'dimMin', 1001], ['gangbox_peripheral_0', 'dimMax', -1], ['gangbox_peripheral_0', 'intensity', 5], ['gangbox_peripheral_0', 'dimMin', 5.5],
    ['hardware_peripheral', 'dimMin', 5], ['gangbox_peripheral_123', 'dimMin', 5], ['../gangbox_peripheral_0', 'dimMin', 5], ['gangbox_peripheral_0 ', 'dimMin', 5], [undefined, 'dimMin', 5]]) assert.ok(panelLoadProblem(l, k, v), `${l} ${k}=${v}`);
  const now = 1_000_000;
  const ok = { id: 'a-1', at: now, action: 'load', panel: 'Hall panel', load: 'gangbox_peripheral_1', key: 'dimMin', value: 200 };
  assert.deepEqual(parsePanelSelfRequest(JSON.stringify(ok), now), { id: 'a-1', panel: 'Hall panel', action: 'load', load: 'gangbox_peripheral_1', key: 'dimMin', value: 200 });
  for (const r of [{ ...ok, load: 'x' }, { ...ok, key: 'motionLow' }, { ...ok, value: 1001 }]) assert.equal(parsePanelSelfRequest(JSON.stringify(r), now), null, JSON.stringify(r));
});

test('panel light dim range: a change is made, answered and logged; an agent without it says so', async () => {
  const calls: [string, string, number][] = [];
  const t = setup({ isUp: true, ownConfig: async () => ({ before: 0, now: 0 }), loadConfig: async (l, k, v) => (calls.push([l, k, v]), { before: 0, now: v }) });
  t.self.start();
  try {
    const r = await t.send({ action: 'load', panel: 'Hall panel', load: 'gangbox_peripheral_2', key: 'dimMin', value: 200 });
    assert.equal(r.ok, true);
    assert.equal(r.value, 200);
    assert.match(r.message, /Hall panel: the lowest dim level is now 200 \(was 0\)/);
    assert.deepEqual(calls, [['gangbox_peripheral_2', 'dimMin', 200]]);
    assert.equal(t.changed(), 1);
  } finally {
    t.self.stop();
  }
  const old = setup({ isUp: true, ownConfig: async () => ({ before: 0, now: 0 }) });
  old.self.start();
  try {
    const r = await old.send({ action: 'load', panel: 'Hall panel', load: 'gangbox_peripheral_2', key: 'dimMax', value: 900 });
    assert.equal(r.ok, false);
    assert.match(r.message, /install it again/);
  } finally {
    old.self.stop();
  }
  const failing = setup({ isUp: true, ownConfig: async () => ({ before: 0, now: 0 }), loadConfig: async () => { throw new Error('the panel kept 0'); } });
  failing.self.start();
  try {
    const r = await failing.send({ action: 'load', panel: 'Hall panel', load: 'gangbox_peripheral_2', key: 'dimMax', value: 900 });
    assert.equal(r.ok, false);
    assert.match(r.message, /highest dim level was not changed \(the panel kept 0\)/);
    assert.equal(failing.warns.length, 1);
  } finally {
    failing.self.stop();
  }
});

test('panel light dim range: the page asks for it with a light, a key and a value, all checked', () => {
  const dir = mkdtempSync(join(tmpdir(), 'panelself-load-'));
  mkdirSync(join(dir, LIMITS_FOLDER), { recursive: true });
  const r = new SetupRoutes({ storagePath: dir } as unknown as Deps);
  for (const body of [{ panel: 'P', action: 'load', key: 'dimMin', value: 5 }, { panel: 'P', action: 'load', load: 'hardware_peripheral', key: 'dimMin', value: 5 },
    { panel: 'P', action: 'load', load: 'gangbox_peripheral_0', key: 'intensity', value: 5 }, { panel: 'P', action: 'load', load: 'gangbox_peripheral_0', key: 'dimMin', value: 1001 }]) {
    assert.equal(r.panelSelfRequest(body as never).ok, false, JSON.stringify(body));
  }
  assert.equal(r.panelSelfRequest({ panel: 'P', action: 'load', load: 'gangbox_peripheral_0', key: 'dimMax', value: 900 }).ok, true);
  const written = JSON.parse(readFileSync(join(dir, LIMITS_FOLDER, PANEL_SELF_REQUEST_FILE), 'utf8')) as Record<string, unknown>;
  assert.deepEqual([written.action, written.load, written.key, written.value], ['load', 'gangbox_peripheral_0', 'dimMax', 900]);
});

test('panel settings: an old or invalid request is answered as dropped, so the page does not wait for nothing', async () => {
  const t = setup({ isUp: true, ownConfig: async (_k, v) => ({ before: 1, now: v }) });
  t.self.start();
  try {
    for (const [id, body] of [['old-1', { at: Date.now() - 10 * 60_000, panel: 'Hall panel', key: 'brightness', value: 9 }], ['bad-1', { at: Date.now(), panel: 'Hall panel', key: 'reboot', value: 1 }]] as const) {
      writeFileSync(join(t.dir, PANEL_SELF_REQUEST_FILE), JSON.stringify({ id, action: 'set', ...body }));
      await until(() => t.state().result?.id === id);
      const r = t.state().result!;
      assert.equal(r.ok, false, id);
      assert.match(r.message, /too old or not valid/, id);
    }
  } finally {
    t.self.stop();
  }
});

test('motion thresholds: 254 and 255 are accepted and sent whole, 256 is refused, in the plugin and the panel copy', () => {
  assert.equal(msg.propertySet(0x05, 255).toString('hex'), 'c120081205' + 'ff00');
  assert.equal(msg.propertySet(0x06, 254).toString('hex'), 'c120081206' + 'fe00');
  assert.throws(() => msg.propertySet(0x06, 256), RangeError);
  assert.equal(panelValueProblem('motionLow', 255), null);
  assert.equal(panelValueProblem('motionHigh', 255), null);
  assert.ok(panelValueProblem('motionHigh', 256));
  assert.equal(panelSelfProblem('motionLow', 255), null);
  assert.ok(panelSelfProblem('motionLow', 256));
});

test('ranges: the plugin, the page and the panel agent all follow the one table in src/ranges.ts', () => {
  // The page's copy is generated from the table and must be current (npm run gen:ranges).
  assert.equal(readFileSync(fileURLToPath(new URL('../src/homebridge-ui/public/ranges.js', import.meta.url)), 'utf8'), rangesScript());
  // The plugin's own checks take their numbers from it.
  assert.deepEqual([PANEL_RANGES.motionLow.min, PANEL_RANGES.motionLow.max], [RANGES.motionThreshold.min, RANGES.motionThreshold.max]);
  assert.deepEqual([PANEL_RANGES.motionHigh.min, PANEL_RANGES.motionHigh.max], [RANGES.motionThreshold.min, RANGES.motionThreshold.max]);
  assert.deepEqual([PANEL_RANGES.led.min, PANEL_RANGES.led.max], [RANGES.statusLight.min, RANGES.statusLight.max]);
  assert.deepEqual([PANEL_RANGES.dimMin.min, PANEL_RANGES.dimMin.max, PANEL_RANGES.dimMax.min, PANEL_RANGES.dimMax.max], [RANGES.dimMin.min, RANGES.dimMin.max, RANGES.dimMax.min, RANGES.dimMax.max]);
  assert.deepEqual([PANEL_SELF_RANGES.brightness.min, PANEL_SELF_RANGES.brightness.max], [RANGES.screenBrightness.min, RANGES.screenBrightness.max]);
  assert.deepEqual([PANEL_SELF_RANGES.mediaVolume.min, PANEL_SELF_RANGES.alertVolume.max], [RANGES.volume.min, RANGES.volume.max]);
  assert.equal(WRITABLE_RANGES.get(msg.PROP_MOTION_LOW_THRESHOLD)?.max, RANGES.motionThreshold.max);
  assert.equal(WRITABLE_RANGES.get(msg.PROP_MOTION_MEDIAN_FILTER)?.max, RANGES.motionMedianFilter.max);
  assert.equal(MAX_LIMIT, RANGES.motionThreshold.max);
  // The panel agent keeps its own table (a second check, on the panel): it must say the same.
  const agent = readFileSync(fileURLToPath(new URL('../agent/brilliant_local_agent.py', import.meta.url)), 'utf8');
  const entries = new Map<string, string[]>();
  for (const m of agent.matchAll(/'(motionLow|motionHigh|motionScore|led|dimMin|dimMax|brightness)': \('[a-z_]+', '[a-z_]+', (\d+), (\d+)\)/g)) entries.set(m[1], [...(entries.get(m[1]) ?? []), `${m[2]}-${m[3]}`]);
  const want = (r: { min: number; max: number }) => `${r.min}-${r.max}`;
  const expected: Record<string, string> = { motionLow: want(RANGES.motionThreshold), motionHigh: want(RANGES.motionThreshold), led: want(RANGES.statusLight), dimMin: want(RANGES.dimMin), dimMax: want(RANGES.dimMax), brightness: want(RANGES.screenBrightness), motionScore: want(RANGES.motionLevelReporting) };
  for (const [key, range] of Object.entries(expected)) {
    assert.ok((entries.get(key) ?? []).length > 0, `the agent has ${key}`);
    for (const got of entries.get(key)!) assert.equal(got, range, `the agent's ${key}`);
  }
  // The page uses the table, not numbers of its own.
  const page = readFileSync(fileURLToPath(new URL('../src/homebridge-ui/public/page.js', import.meta.url)), 'utf8');
  assert.match(page, /low >= RANGES\.motionThreshold\.min && high <= RANGES\.motionThreshold\.max/);
  assert.doesNotMatch(page, /max: (100|255),/);
});
