// A tile's name in Home: ours at first, then a name chosen in the Home app wins; only a name the
// plugin gave itself earlier follows a rename in the Brilliant app.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as hap from '@homebridge/hap-nodejs';
import type { API, PlatformAccessory } from 'homebridge';
import { keepOrUpdate, nameService, parseResetNamesRequest, resetNames } from '../src/names.js';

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

test('nameService: a name the plugin gave several renames ago still follows the next rename', () => {
  const t = tile();
  nameService(t.api, t.accessory, t.service, 'Corridor Switch Test');
  nameService(t.api, t.accessory, t.service, 'Hallway Corridor Light Test');
  t.service.getCharacteristic(hap.Characteristic.ConfiguredName).updateValue('Corridor Switch Test'); // Home still holds an older name of ours
  nameService(t.api, t.accessory, t.service, 'Hallway Corridor Light');
  assert.equal(t.configured(), 'Hallway Corridor Light');
  assert.deepEqual((t.accessory.context as { givenNames?: string[] }).givenNames, ['Corridor Switch Test', 'Hallway Corridor Light Test', 'Hallway Corridor Light']);
});

test('nameService: only the last 20 names are kept', () => {
  const t = tile();
  for (let i = 0; i < 30; i++) nameService(t.api, t.accessory, t.service, `Name ${i}`);
  assert.equal((t.accessory.context as { givenNames?: string[] }).givenNames?.length, 20);
});

test('resetNames: a tile takes the plugin\'s name again, even one chosen in the Home app', () => {
  const t = tile();
  const services = [t.service];
  (t.accessory as unknown as { services: unknown[] }).services = services;
  nameService(t.api, t.accessory, t.service, 'Hallway Corridor Light');
  t.service.getCharacteristic(hap.Characteristic.ConfiguredName).updateValue('Staircase');
  assert.equal(resetNames(t.api, t.accessory), 1);
  assert.equal(t.configured(), 'Hallway Corridor Light');
  assert.equal(resetNames(t.api, t.accessory), 0, 'nothing left to change');
});

test('parseResetNamesRequest: only a fresh, plain request counts', () => {
  const now = Date.now();
  assert.equal(parseResetNamesRequest(JSON.stringify({ id: 'a-1', at: now }), now), true);
  assert.equal(parseResetNamesRequest(JSON.stringify({ id: 'a-1', at: now - 120_000 }), now), false);
  assert.equal(parseResetNamesRequest(JSON.stringify({ id: 'a b', at: now }), now), false);
  assert.equal(parseResetNamesRequest('nope', now), false);
});
