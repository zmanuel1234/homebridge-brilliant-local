// The panels' copy of a switch's settings: kept in step (experimental), bounded, and every failure said.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Logging } from 'homebridge';
import { MeshClient } from '../src/mesh/client.js';
import { LIMITS_FOLDER } from '../src/limits.js';
import { PanelCopies, panelValueProblem, type PanelSource } from '../src/panelCopies.js';
import { DeviceTuning, TUNING_FILE, TUNING_REQUEST_FILE, parseTuningRequest, type TuningState } from '../src/tuning.js';
import { SimulatedMesh } from './helpers/simulated-mesh.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 6000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) assert.fail('timed out waiting');
    await wait(5);
  }
}
class Counter {
  n = 1;
  take(count = 1): number {
    const first = this.n;
    this.n += count;
    return first;
  }
}
const log = { debug: () => undefined, warn: () => undefined, info: () => undefined, error: () => undefined } as unknown as Logging;
const lines: string[] = [];
const copyLog = { info: (m: string) => void lines.push(m), warn: (m: string) => void lines.push(m) };

function fakePanel(name: string, up: boolean, fail?: string) {
  const calls: Array<[string, string, number]> = [];
  const source: PanelSource = {
    name,
    client: {
      isUp: up,
      meshConfig: async (switchName: string, key: string, value: number) => {
        calls.push([switchName, key, value]);
        if (fail) throw new Error(fail);
        return { before: 20, now: value };
      },
    } as unknown as PanelSource['client'],
  };
  return { source, calls };
}

test('panel copy: only the five settings, each within its range', () => {
  assert.equal(panelValueProblem('motionLow', 0), null);
  assert.equal(panelValueProblem('dimMax', 1000), null);
  for (const [k, v] of [['motionLow', 101], ['led', 1001], ['dimMin', 501], ['dimMax', 499], ['dimMax', 1001], ['reboot', 1], ['motionLow', 1.5], ['motionLow', '5'], [undefined, 1]]) assert.ok(panelValueProblem(k, v), `${k}=${v}`);
});

test('panel copy: written to every connected panel by the switch\'s Brilliant name; panels that are down are skipped', async () => {
  const a = fakePanel('Living', true);
  const b = fakePanel('Bedroom', true);
  const c = fakePanel('Away', false);
  const copies = new PanelCopies({ panels: () => [a.source, b.source, c.source], brilliantName: (address) => (address === 36 ? 'Stairs Light Downstairs' : null), log: copyLog });
  const r = await copies.write(36, 'motionLow', 25);
  assert.deepEqual([r.ok, r.before], [true, 20]);
  assert.match(r.message, /Living and Bedroom/);
  assert.deepEqual(a.calls, [['Stairs Light Downstairs', 'motionLow', 25]]);
  assert.deepEqual(c.calls, []);
});

test('panel copy: nothing is sent for an unknown switch, a bad value or no connected panel; a failure is reported, not thrown', async () => {
  const a = fakePanel('Living', true, 'the panel refused: bad value');
  const none = fakePanel('Away', false);
  const copies = new PanelCopies({ panels: () => [a.source], brilliantName: (address) => (address === 36 ? 'X' : null), log: copyLog });
  assert.match((await copies.write(7, 'led', 5)).message, /no name from the keys file/);
  assert.match((await copies.write(36, 'led', 5000)).message, /whole number from 0 to 1000/);
  const failed = await copies.write(36, 'led', 5);
  assert.equal(failed.ok, false);
  assert.match(failed.message, /not changed \(Living: the panel refused: bad value\)/);
  const nobody = new PanelCopies({ panels: () => [none.source], brilliantName: () => 'X', log: copyLog });
  assert.match((await nobody.write(36, 'led', 5)).message, /No panel is connected/);
  assert.deepEqual(none.calls, []);
});

test('panel copy: tuning requests for the panels\' copy are checked', () => {
  const now = 1_000_000;
  const ok = { id: 'p-1', at: now, action: 'panel-set', address: 52, key: 'dimMin', value: 300 };
  assert.deepEqual(parseTuningRequest(JSON.stringify(ok), now), ok);
  const undo = { id: 'p-2', at: now, action: 'panel-undo', address: 52, key: 'dimMax' };
  assert.deepEqual(parseTuningRequest(JSON.stringify(undo), now), undo);
  for (const r of [{ ...ok, value: 600 }, { ...ok, key: 'reboot' }, { ...ok, address: 0 }, { ...undo, key: 'x' }, { ...ok, value: 'a' }]) assert.equal(parseTuningRequest(JSON.stringify(r), now), null, JSON.stringify(r));
});

function tuningSetup(withCopies: boolean) {
  const mesh = new SimulatedMesh();
  const dir = join(mkdtempSync(join(tmpdir(), 'tuning-copies-')), LIMITS_FOLDER);
  mkdirSync(dir, { recursive: true });
  const client = new MeshClient(mesh.creds, mesh, new Counter(), { address: 0x7f01, replyTimeoutMs: 40, attempts: 3 });
  mesh.addSwitch(52, { properties: { 0x07: 500, 0x20: 50, 0x50: 1 } });
  const writes: Array<[number, string, number]> = [];
  let before: number | null = 500;
  let ok = true;
  let changed = 0;
  const copies = withCopies
    ? { write: async (address: number, key: string, value: number) => { writes.push([address, key, value]); return { ok, message: ok ? "The panels' copy was changed." : "The panels' copy was not changed (down).", before }; } }
    : null;
  const tuning = new DeviceTuning({ dir, switches: [{ address: 52, name: 'Hallway Bedroom', companion: false }], client, isUp: () => mesh.isUp, log, pollMs: 10, copies: copies as never, onPanelsChanged: () => void changed++ });
  const state = (): TuningState => JSON.parse(readFileSync(join(dir, TUNING_FILE), 'utf8')) as TuningState;
  const send = async (r: Record<string, unknown>) => {
    const id = `r${Math.random().toString(36).slice(2, 8)}`;
    writeFileSync(join(dir, TUNING_REQUEST_FILE), JSON.stringify({ id, at: Date.now(), ...r }));
    await until(() => state().result?.id === id);
    return state().result!;
  };
  return { mesh, tuning, writes, state, send, setOk: (v: boolean) => (ok = v), setBefore: (v: number | null) => (before = v), changes: () => changed };
}

test('tuning: the status light also goes to the panels\' copy; a copy that fails is said, the switch change stands', async () => {
  const t = tuningSetup(true);
  t.tuning.start();
  try {
    const r = await t.send({ action: 'set', address: 52, key: 'led', value: 300 });
    assert.equal(r.ok, true, r.message);
    assert.match(r.message, /copy was changed/);
    assert.deepEqual(t.writes, [[52, 'led', 300]]);
    assert.equal(t.state().switches[0].panelPrevious.led?.value, 500);
    t.setOk(false);
    const bad = await t.send({ action: 'set', address: 52, key: 'led', value: 200 });
    assert.equal(bad.ok, false);
    assert.match(bad.message, /The switch was changed\. The panels' copy was not changed/);
    assert.equal(t.mesh.switches.get(52)!.properties![0x07], 200);
    // The motion filter has no copy on the panels.
    t.writes.length = 0;
    await t.send({ action: 'set', address: 52, key: 'motionFilter', value: 3 });
    assert.deepEqual(t.writes, []);
  } finally {
    t.tuning.stop();
  }
});

test('tuning: the panels\' copy alone: set, undo to the value it had, refused when the option is off', async () => {
  const t = tuningSetup(true);
  t.tuning.start();
  try {
    t.setBefore(200);
    const set = await t.send({ action: 'panel-set', address: 52, key: 'dimMin', value: 300 });
    assert.equal(set.ok, true, set.message);
    assert.match(set.message, /\(200 → 300\)/);
    assert.equal(t.state().switches[0].panelPrevious.dimMin?.value, 200);
    assert.ok(t.changes() >= 1, 'the panels are asked to read again');
    t.setBefore(300);
    const undo = await t.send({ action: 'panel-undo', address: 52, key: 'dimMin' });
    assert.equal(undo.ok, true, undo.message);
    assert.deepEqual(t.writes.at(-1), [52, 'dimMin', 200]);
    const none = await t.send({ action: 'panel-undo', address: 52, key: 'dimMax' });
    assert.match(none.message, /no earlier value/);
  } finally {
    t.tuning.stop();
  }
  const off = tuningSetup(false);
  off.tuning.start();
  try {
    const r = await off.send({ action: 'panel-set', address: 52, key: 'dimMin', value: 300 });
    assert.equal(r.ok, false);
    assert.match(r.message, /Keep the panels in step/);
  } finally {
    off.tuning.stop();
  }
});
