// The address map: which Bluetooth address belongs to which switch, from who sent the messages it advertises.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AddressMap, formatReport } from '../src/meshAddressMap.js';
import { MeshCredentials, encodeAccessMessage } from '../src/mesh/pdu.js';
import type { DiscoveredSwitch } from '../src/mesh/devices.js';

const hex = (s: string) => Buffer.from(s, 'hex');
const v = JSON.parse(readFileSync(new URL('./vectors/mesh-vectors.json', import.meta.url), 'utf8')) as { keys: { net: string; app: string } };
const creds = new MeshCredentials({ netKey: hex(v.keys.net), appKey: hex(v.keys.app), ivIndex: 0 });
const other = new MeshCredentials({ netKey: Buffer.alloc(16, 7), appKey: Buffer.alloc(16, 9), ivIndex: 0 });

const switches: DiscoveredSwitch[] = [
  { address: 0x0010, name: 'Kitchen', role: 'light' },
  { address: 0x0011, name: 'Hall', switchName: 'Hall switch', role: 'light' },
];

/** A message as a switch with this mesh address would send it (the access payload is opaque here); ttl 7 = its own, less = a repeat. */
function from(c: MeshCredentials, src: number, seq: number, ttl = 7): Buffer {
  return encodeAccessMessage(c, Buffer.from('8201', 'hex'), { src, dst: 0x0022, ttl, seq })[0]!;
}

test('an address is named after the switch whose own messages it sends', () => {
  const map = new AddressMap(creds);
  for (let i = 0; i < 5; i++) map.add({ pdu: from(creds, 0x0010, 100 + i), rssi: -70, addr: 'AA:00:00:00:00:01' });
  for (let i = 0; i < 4; i++) map.add({ pdu: from(creds, 0x0011, 200 + i), rssi: -80, addr: 'AA:00:00:00:00:02' });
  const rows = map.rows(switches);
  assert.deepEqual(rows.map((r) => [r.addr, r.name, r.share, r.packets, r.avgRssi]), [
    ['AA:00:00:00:00:01', 'Kitchen', 1, 5, -70],
    ['AA:00:00:00:00:02', 'Hall switch', 1, 4, -80],
  ]);
});

test('a repeater is named after its own switch, not the ones it repeats', () => {
  const map = new AddressMap(creds);
  // Kitchen's own messages (ttl 7) and the repeats of Hall's (ttl 6) all come from the same address ...
  for (let i = 0; i < 4; i++) map.add({ pdu: from(creds, 0x0010, 10 + i), rssi: -60, addr: 'AA:00:00:00:00:01' });
  for (let i = 0; i < 10; i++) map.add({ pdu: from(creds, 0x0011, 50 + i, 6), rssi: -60, addr: 'AA:00:00:00:00:01' });
  // ... and Hall's own messages come from its own address.
  for (let i = 0; i < 4; i++) map.add({ pdu: from(creds, 0x0011, 70 + i), rssi: -70, addr: 'AA:00:00:00:00:02' });
  const byAddr = new Map(map.rows(switches).map((r) => [r.addr, r] as const));
  assert.equal(byAddr.get('AA:00:00:00:00:01')?.name, 'Kitchen');
  assert.equal(byAddr.get('AA:00:00:00:00:01')?.share, 1);
  assert.equal(byAddr.get('AA:00:00:00:00:02')?.name, 'Hall switch');
});

test('a sender that is not a listed switch (the controller) never names an address', () => {
  const map = new AddressMap(creds);
  for (let i = 0; i < 6; i++) map.add({ pdu: from(creds, 0x7f01, i), rssi: -70, addr: 'AA:00:00:00:00:03' });
  const [row] = map.rows(switches);
  assert.equal(row?.source, null);
  assert.equal(row?.other, 0x7f01);
  assert.match(formatReport(map.rows(switches), 60, 0), /no switch's own messages heard \(mostly 0x7F01, a sender that isn't a listed switch\)/);
});

test('few own messages are flagged, and two switches sharing an address are mixed', () => {
  const few = new AddressMap(creds);
  few.add({ pdu: from(creds, 0x0010, 1), rssi: -60, addr: 'AA:00:00:00:00:01' });
  assert.match(formatReport(few.rows(switches), 60, 0), /FEW/);
  const mixed = new AddressMap(creds);
  for (let i = 0; i < 3; i++) mixed.add({ pdu: from(creds, 0x0010, 1 + i), rssi: -60, addr: 'AA:00:00:00:00:01' });
  for (let i = 0; i < 3; i++) mixed.add({ pdu: from(creds, 0x0011, 9 + i), rssi: -60, addr: 'AA:00:00:00:00:01' });
  assert.match(formatReport(mixed.rows(switches), 60, 0), /MIXED/);
});

test("a neighbour's mesh is listed as not ours", () => {
  const map = new AddressMap(creds);
  map.add({ pdu: from(other, 0x0010, 1), rssi: -90, addr: 'BB:00:00:00:00:01' });
  assert.match(formatReport(map.rows(switches), 30, 0), /BB:00:00:00:00:01 .*not on your mesh/);
});

test('a keys file without a device list names sources by their mesh address', () => {
  const map = new AddressMap(creds);
  for (let i = 0; i < 4; i++) map.add({ pdu: from(creds, 0x0abc, i), rssi: -50, addr: 'AA:00:00:00:00:09' });
  assert.match(formatReport(map.rows([]), 30, 0), /AA:00:00:00:00:09 .*0x0ABC \(not in the keys file's list\)/);
});

test('packets without an address are counted, and the report says what to update', () => {
  const map = new AddressMap(creds);
  map.add({ pdu: from(creds, 0x0010, 1), rssi: -70 });
  assert.equal(map.withoutAddress, 1);
  assert.match(formatReport(map.rows(switches), 5, map.withoutAddress), /Update the plugin/);
});

test('the number of addresses is capped', () => {
  const map = new AddressMap(creds);
  for (let i = 0; i < 300; i++) map.add({ pdu: from(creds, 0x0010, i), rssi: -70, addr: `CC:00:00:00:${(i >> 8).toString(16).padStart(2, '0')}:${(i & 255).toString(16).padStart(2, '0')}` });
  assert.equal(map.rows(switches).length, 200);
});
