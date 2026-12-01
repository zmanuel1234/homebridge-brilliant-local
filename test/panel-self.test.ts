// Changes to a panel's own settings (motion thresholds, screen brightness, volumes, mute): the page's
// request is checked, the answer says what happened, and a failure is in the log.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Logging } from 'homebridge';
import { LIMITS_FOLDER } from '../src/limits.js';
import { PanelClient } from '../src/panels/client.js';
import { PANEL_SELF_FILE, PANEL_SELF_KEYS, PANEL_SELF_REQUEST_FILE, PanelSelf, panelSelfProblem, parsePanelSelfRequest, type PanelSelfState } from '../src/panelSelf.js';
import { SetupRoutes, type Deps } from '../src/homebridge-ui/routes.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) assert.fail('timed out waiting');
    await wait(5);
  }
}

function setup(client: { isUp: boolean; ownConfig(key: string, value: number): Promise<{ before: number | null; now: number }> }) {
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
  for (const [k, v] of [['motionLow', 0], ['motionHigh', 100], ['brightness', 1], ['brightness', 15], ['mediaVolume', 0], ['alertVolume', 100], ['muted', 1]]) assert.equal(panelSelfProblem(k, v), null, `${k}=${v}`);
  for (const [k, v] of [['motionLow', 101], ['brightness', 0], ['brightness', 16], ['muted', 2], ['mediaVolume', 5.5], ['mediaVolume', '5'], ['reboot', 1], ['screen_on_config', 1], ['', 1]]) assert.ok(panelSelfProblem(k, v), `${k}=${v}`);
  assert.deepEqual([...PANEL_SELF_KEYS], ['motionLow', 'motionHigh', 'brightness', 'mediaVolume', 'alertVolume', 'muted']);
});

test('panel settings request: only a valid, recent one is taken', () => {
  const now = 1_000_000;
  const ok = { id: 'a-1', at: now, action: 'set', panel: 'Hall panel', key: 'brightness', value: 9 };
  assert.deepEqual(parsePanelSelfRequest(JSON.stringify(ok), now), { id: 'a-1', panel: 'Hall panel', key: 'brightness', value: 9 });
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
    // An invalid request is dropped without an answer.
    writeFileSync(join(t.dir, PANEL_SELF_REQUEST_FILE), JSON.stringify({ id: 'zz', at: Date.now(), action: 'set', panel: 'Hall panel', key: 'reboot', value: 1 }));
    await wait(80);
    assert.notEqual(t.state().result?.id, 'zz');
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
