// The radio helper (helper/brilliant_mesh_radio.py): its own Python tests, then the real helper
// with its fake Bluetooth controller talking to the plugin's real HelperRadio over a unix socket.
// PYTHON picks the interpreter (python.yml runs these on Python 3.9, as on the Pi).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HelperRadio } from '../src/mesh/radio.js';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const PYTHON = process.env.PYTHON || 'python3';
const helper = join(root, 'helper', 'brilliant_mesh_radio.py');
const pythonVersion = spawnSync(PYTHON, ['--version'], { encoding: 'utf8' });
const skip = pythonVersion.status === 0 ? false : `${PYTHON} isn't available`;
const PDU = Buffer.from('68eca487516765b5e5bfdacbaf6cb7fb6bff871f035444ce83a670df', 'hex');

test('helper: its Python tests pass', { skip }, () => {
  const run = spawnSync(PYTHON, ['-m', 'unittest', 'discover', '-s', join(root, 'test', 'helper')], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(run.status, 0, `${pythonVersion.stdout.trim()}\n${run.stderr}`);
});

function startHelper(socketPath: string, advertiseMs = 20): ChildProcess {
  return spawn(PYTHON, [helper, '--fake-controller', '--socket', socketPath, '--advertise-ms', String(advertiseMs)], { stdio: ['ignore', 'ignore', 'pipe'] });
}

test('helper: the plugin\'s radio client sends and hears through the real helper, and reconnects', { skip, timeout: 30_000 }, async () => {
  const socketPath = join(mkdtempSync(join(tmpdir(), 'radio-')), 'radio.sock');
  let child = startHelper(socketPath);
  const radio = new HelperRadio(socketPath, 3000);
  try {
    radio.start();
    await once(radio, 'up');
    assert.equal(radio.isUp, true);

    const heard = once(radio, 'pdu') as Promise<[Buffer, number]>;
    await radio.send(PDU);
    const [pdu, rssi] = await heard;
    assert.deepEqual(pdu, PDU, 'the fake controller hears what was advertised');
    assert.equal(rssi, -60);

    // The helper stops (a restart by systemd, say): the radio goes down, then comes back.
    const down = once(radio, 'down');
    child.kill();
    await down;
    assert.equal(radio.isUp, false);
    await assert.rejects(radio.send(PDU), /not connected/);
    child = startHelper(socketPath);
    await once(radio, 'up');
    await radio.send(PDU);
  } finally {
    radio.close();
    child.kill();
  }
});

test('helper: a burst of sends longer than the send timeout all go through, one at a time', { skip, timeout: 60_000 }, async () => {
  const socketPath = join(mkdtempSync(join(tmpdir(), 'radio-')), 'radio.sock');
  const child = startHelper(socketPath, 250); // 25 × 250 ms ≈ 6 s, more than the 5 s send timeout
  const radio = new HelperRadio(socketPath, 5000);
  try {
    radio.start();
    await once(radio, 'up');
    const results = await Promise.allSettled(Array.from({ length: 25 }, () => radio.send(PDU)));
    assert.deepEqual(results.filter((r) => r.status === 'rejected'), [], 'none timed out while queued');
    // Each reports its own air time (about the helper's 250 ms) and the wait behind the others.
    const timings = results.map((r) => (r.status === 'fulfilled' ? r.value : null));
    assert.ok(timings.every((t) => t && t.airMs >= 200 && t.airMs < 2000), JSON.stringify(timings.slice(0, 3)));
    assert.ok(timings[24]!.waitedMs >= 20 * 200, `the last one waited for the other 24 (${timings[24]!.waitedMs} ms)`);
  } finally {
    radio.close();
    child.kill();
  }
});
