// tools/extract-mesh.py, which writes the keys file on a panel: run on made-up panel state, with
// stand-ins for the panel's message bus (test/agent/stubs). python.yml runs it on Python 3.9.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDevices } from '../src/mesh/devices.js';
import { parseKeys } from '../src/mesh/keys.js';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const PYTHON = process.env.PYTHON || 'python3';
const skip = spawnSync(PYTHON, ['--version']).status === 0 ? false : `${PYTHON} isn't available`;
const ID = (n: number) => 'a'.repeat(31) + String(n);

function run(mode: 'raw' | 'b64', env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'panel-'));
  const made = spawnSync(PYTHON, [join(root, 'test', 'extract', 'make_snapshot.py'), dir, mode], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  return spawnSync(PYTHON, [join(root, 'tools', 'extract-mesh.py')], {
    encoding: 'utf8',
    timeout: 90_000,
    env: { ...process.env, BRILLIANT_STATE_DIR: dir, ...env },
  });
}

for (const mode of ['raw', 'b64'] as const) {
  test(`extract-mesh (${mode} records): keys and switches on stdout, a summary without keys on stderr`, { skip }, () => {
    const r = run(mode, { PYTHONPATH: join(root, 'test', 'agent', 'stubs'), BRILLIANT_STUB_BLE_MESH: JSON.stringify({ [ID(1)]: 'Main Hallway', [ID(2)]: 'Hallway Light ', [ID(9)]: 'Ghost' }) });
    assert.equal(r.status, 0, r.stderr);
    const data = JSON.parse(r.stdout) as Record<string, unknown>;
    assert.doesNotThrow(() => parseKeys(r.stdout), 'the plugin reads the keys');
    assert.deepEqual(parseDevices(data), {
      devices: [
        { address: 31, name: 'Main Hallway', role: 'light' },
        { address: 52, name: 'Hallway Light', role: 'companion' },
      ],
      problems: [],
    });
    assert.match(r.stderr, /2 switches:\n\s+31 {2}light\s+Main Hallway\n\s+52 {2}companion\s+Hallway Light/);
    assert.match(r.stderr, /skipped 1 saved switch record\(s\) the bus does not list/);
    assert.match(r.stderr, /with no saved address: Ghost/);
    assert.doesNotMatch(r.stderr, /1111|0001020304|abab/, 'no key material on stderr');
  });
}

test('extract-mesh: notes which switches have motion set up in Brilliant (a light_config entry in their settings)', { skip }, () => {
  const r = run('raw', {
    PYTHONPATH: join(root, 'test', 'agent', 'stubs'),
    BRILLIANT_STUB_BLE_MESH: JSON.stringify({ [ID(1)]: 'Main Hallway', [ID(2)]: 'Hallway Light' }),
    BRILLIANT_STUB_SWITCH_CONFIG: JSON.stringify({ [ID(1)]: [ID(1)], [ID(2)]: [] }),
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(parseDevices(JSON.parse(r.stdout) as Record<string, unknown>).devices, [
    { address: 31, name: 'Main Hallway', role: 'light', motion: true },
    { address: 52, name: 'Hallway Light', role: 'companion', motion: false },
  ]);
  assert.match(r.stderr, /31 {2}light\s+Main Hallway {2}motion set up\n\s+52 {2}companion\s+Hallway Light {2}no motion in Brilliant/);
});

test('extract-mesh: a switch name that differs from the light name is kept next to it', { skip }, () => {
  const r = run('raw', {
    PYTHONPATH: join(root, 'test', 'agent', 'stubs'),
    BRILLIANT_STUB_BLE_MESH: JSON.stringify({ [ID(1)]: 'Hallway Ceiling Lights', [ID(2)]: 'Hallway Ceiling Lights - (Line)' }),
    BRILLIANT_STUB_SWITCH_CONFIG: JSON.stringify({ [ID(1)]: [ID(1)], [ID(2)]: [] }),
    BRILLIANT_STUB_SWITCH_NAMES: JSON.stringify({ [ID(1)]: 'Hallway Living Switch' }),
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(parseDevices(JSON.parse(r.stdout) as Record<string, unknown>).devices, [
    { address: 31, name: 'Hallway Ceiling Lights', switchName: 'Hallway Living Switch', role: 'light', motion: true },
    { address: 52, name: 'Hallway Ceiling Lights - (Line)', role: 'companion', motion: false },
  ]);
});

test('extract-mesh: a switch the panel lists with an empty name is still kept, unnamed', { skip }, () => {
  const r = run('raw', {
    PYTHONPATH: join(root, 'test', 'agent', 'stubs'),
    BRILLIANT_STUB_BLE_MESH: JSON.stringify({ [ID(1)]: '', [ID(2)]: 'Hallway Light' }),
    BRILLIANT_STUB_SWITCH_CONFIG: JSON.stringify({ [ID(1)]: [ID(1)] }),
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(parseDevices(JSON.parse(r.stdout) as Record<string, unknown>).devices, [
    { address: 31, name: null, role: 'light', motion: true },
    { address: 52, name: 'Hallway Light', role: 'companion' },
  ]);
});

test('extract-mesh: without the panel\'s switch list nothing is written (removed switches can\'t be told apart)', { skip }, () => {
  const r = run('raw', { PYTHONPATH: join(root, 'test', 'extract', 'no-such-dir') });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /could not read the switch list from the panel \(ModuleNotFoundError\); nothing written/);
});

test('extract-mesh: a switch list that matches no saved switch writes nothing', { skip }, () => {
  const r = run('raw', { PYTHONPATH: join(root, 'test', 'agent', 'stubs'), BRILLIANT_STUB_BLE_MESH: JSON.stringify({ [ID(9)]: 'Ghost' }) });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /matched none of its saved switches/);
});

test('extract-mesh: no saved state means a clear message, nothing on stdout and a failed exit', { skip }, () => {
  const r = spawnSync(PYTHON, [join(root, 'tools', 'extract-mesh.py')], { encoding: 'utf8', env: { ...process.env, BRILLIANT_STATE_DIR: mkdtempSync(join(tmpdir(), 'empty-')) } });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /no saved state found on this panel/);
});
