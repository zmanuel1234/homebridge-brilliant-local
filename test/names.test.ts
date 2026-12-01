// A tile's name in Home: ours at first, then a name chosen in the Home app wins; only a name the
// plugin gave itself earlier follows a rename in the Brilliant app.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as hap from '@homebridge/hap-nodejs';
import type { API, PlatformAccessory } from 'homebridge';
import { keepOrUpdate, nameService } from '../src/names.js';

test('keepOrUpdate: ours on first use; the Home app\'s name after; an earlier name of ours is brought up to date', () => {
  assert.equal(keepOrUpdate(undefined, 'Hallway'), 'Hallway');
  assert.equal(keepOrUpdate('', 'Hallway'), 'Hallway');
  assert.equal(keepOrUpdate('Hallway', 'Hallway'), undefined);
  assert.equal(keepOrUpdate('hallway', 'Hallway'), 'Hallway'); // same name, other case
  assert.equal(keepOrUpdate('Corridor', 'Hallway'), undefined); // chosen in the Home app
  assert.equal(keepOrUpdate('Old Name', 'Hallway', ['Old Name']), 'Hallway'); // the plugin's own earlier name
  assert.equal(keepOrUpdate('Corridor', 'Hallway', ['Old Name']), undefined);
});

function tile() {
  const api = { hap } as unknown as API;
  const accessory = { context: {} } as unknown as PlatformAccessory;
  const service = new hap.Service.Lightbulb('x');
  return { api, accessory, service, configured: () => service.getCharacteristic(hap.Characteristic.ConfiguredName).value };
}

test('nameService: names the tile on first use and notes the name it gave', () => {
  const t = tile();
  nameService(t.api, t.accessory, t.service, 'Stairs Light');
  assert.equal(t.configured(), 'Stairs Light');
  assert.equal(t.service.getCharacteristic(hap.Characteristic.Name).value, 'Stairs Light');
  assert.equal((t.accessory.context as { givenName?: string }).givenName, 'Stairs Light');
});

test('nameService: a switch renamed in the Brilliant app renames a tile still named by the plugin', () => {
  const t = tile();
  nameService(t.api, t.accessory, t.service, 'Stairs Light');
  nameService(t.api, t.accessory, t.service, 'Stairs Lamp');
  assert.equal(t.configured(), 'Stairs Lamp');
});

test('nameService: a name chosen in the Home app is kept, through restarts and renames in the Brilliant app', () => {
  const t = tile();
  nameService(t.api, t.accessory, t.service, 'Stairs Light');
  t.service.getCharacteristic(hap.Characteristic.ConfiguredName).updateValue('Staircase'); // chosen in Home
  nameService(t.api, t.accessory, t.service, 'Stairs Light'); // a restart
  assert.equal(t.configured(), 'Staircase');
  nameService(t.api, t.accessory, t.service, 'Stairs Lamp'); // renamed in the Brilliant app
  assert.equal(t.configured(), 'Staircase');
});
