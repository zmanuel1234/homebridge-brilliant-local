// Firmware versions on the Details tab, from what the panels already report (read only).
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildText, decodeSwitchFirmware, firmwareOf } from '../src/firmware.js';
import type { PanelDetails } from '../src/panels/client.js';

// As a panel stores a switch's firmware: version id "af0001028671100c", build 202404230, and a third field.
const SWITCH_FW = 'CwABAAAAEGFmMDAwMTAyODY3MTEwMGMKAAIAAAAADBBxhggAAwAAAAIA';

const vars = (o: Record<string, string>) => Object.entries(o).map(([k, v]) => ({ k, v, s: false }));
const details = (over: Partial<PanelDetails> = {}): PanelDetails => ({
  sensor: { low: 20, high: 60, level: 0, levelOn: false, screen: true, lights: false },
  temps: { cpu: 50, faceplateMin: 30, faceplateMax: 40, modules: [] },
  meshLights: null,
  lightMotion: null,
  panelAll: [
    { device: 'own', id: 'faceplate_uart_status_peripheral', name: '', vars: vars({ firmware_update_status: '0', reported_firmware_git_version: '725a4f25e', target_firmware_git_version: 'ade862d4e' }) },
    { device: 'own', id: 'gangbox_uart_status_peripheral_1', name: '', vars: vars({ firmware_update_status: '0', reported_firmware_git_version: 'a7858a790', target_firmware_git_version: '' }) },
    { device: 'own', id: 'gangbox_uart_status_peripheral_0', name: '', vars: vars({ firmware_update_status: '0', reported_firmware_git_version: 'a7858a790', target_firmware_git_version: '' }) },
    { device: 'own', id: 'hardware_peripheral', name: '', vars: vars({ current_release_tag: 'v26.12.02.1', current_boot_version_timestamp: '1796855919000' }) },
  ],
  meshAll: [
    { device: 'ble_mesh', id: 'a', name: 'Hall Switch', vars: vars({ firmware_version: SWITCH_FW, last_firmware_updated_timestamp: '1734678827864', dfu_relay_app_version: '202404230' }) },
    { device: 'ble_mesh', id: 'b', name: 'Hall Switch', vars: vars({ firmware_version: SWITCH_FW }) }, // a second entry of the same switch
    { device: 'ble_mesh', id: 'c', name: 'New Switch', vars: vars({ firmware_version: SWITCH_FW, last_firmware_updated_timestamp: '0', dfu_relay_app_version: '0' }) },
    { device: 'ble_mesh', id: 'd', name: 'Odd Switch', vars: vars({ firmware_version: 'not base64!', dfu_relay_app_version: '202301150' }) },
  ],
  ...over,
});

test('firmware: a switch record decodes to its version id and build date; anything else gives nulls, never an error', () => {
  assert.deepEqual(decodeSwitchFirmware(SWITCH_FW), { version: 'af0001028671100c', build: '2024-04-23' });
  for (const bad of ['', 'not base64!', 'AAAA', 'CwABAAAA', 'CwABAAAA/w==', 'x'.repeat(500)]) {
    const r = decodeSwitchFirmware(bad);
    assert.ok(r.version === null || typeof r.version === 'string', bad);
  }
  assert.deepEqual(decodeSwitchFirmware('CwABAAAA/w=='), { version: null, build: null }, 'a length past the end');
  assert.equal(buildText('202404230'), '2024-04-23');
  assert.equal(buildText(12345), '12345', 'a number that is not a date stays a number');
  assert.equal(buildText('202413010'), '202413010', 'no 13th month');
});

test("firmware: a panel's software, its faceplate with a target that differs, its light modules in order, and its switches once each", () => {
  const fw = firmwareOf(details());
  assert.ok(fw);
  assert.equal(fw.software, 'v26.12.02.1');
  assert.equal(fw.since, new Date(1796855919000).toISOString());
  assert.deepEqual(fw.parts.map((p) => [p.label, p.reported, p.target, p.differs]), [
    ['Faceplate', '725a4f25e', 'ade862d4e', true],
    ['Light module 1', 'a7858a790', null, false],
    ['Light module 2', 'a7858a790', null, false],
  ]);
  assert.deepEqual(fw.switches, [
    { name: 'Hall Switch', version: 'af0001028671100c', build: '2024-04-23', updatedAt: new Date(1734678827864).toISOString() },
    { name: 'New Switch', version: 'af0001028671100c', build: '2024-04-23', updatedAt: null },
    { name: 'Odd Switch', version: null, build: '2023-01-15', updatedAt: null },
  ]);
  // the same version as the target: no difference
  const done = firmwareOf(details({ panelAll: [{ device: 'own', id: 'faceplate_uart_status_peripheral', name: '', vars: vars({ reported_firmware_git_version: 'ade862d4e', target_firmware_git_version: 'ade862d4e' }) }] }));
  assert.equal(done?.parts[0]?.differs, false);
  // an older agent's details, with none of it
  assert.equal(firmwareOf(details({ panelAll: null, meshAll: null })), null);
  assert.equal(firmwareOf(undefined), null);
});
