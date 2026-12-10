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

/** A message as a switch with this mesh address would send it (the access payload is opaque here). */
function from(c: MeshCredentials, src: number, seq: number): Buffer {
  return encodeAccessMessage(c, Buffer.from('8201', 'hex'), { src, dst: 0x0022, ttl: 7, seq })[0]!;
}

test('an address is named after the switch most of its messages come from', () => {
  const map = new AddressMap(creds);
  for (let i = 0; i < 5; i++) map.add({ pdu: from(creds, 0x0010, 100 + i), rssi: -70, addr: 'AA:00:00:00:00:01' });
  for (let i = 0; i < 3; i++) map.add({ pdu: from(creds, 0x0011, 200 + i), rssi: -80, addr: 'AA:00:00:00:00:02' });
  const rows = map.rows(switches);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => [r.addr, r.name, r.share, r.packets, r.avgRssi]), [
    ['AA:00:00:00:00:01', 'Kitchen', 1, 5, -70],
    ['AA:00:00:00:00:02', 'Hall switch', 1, 3, -80],
  ]);
});

test('a repeater shows a mixed share, and the majority still wins', () => {
  const map = new AddressMap(creds);
  for (let i = 0; i < 3; i++) map.add({ pdu: from(creds, 0x0010, 10 + i), rssi: -60, addr: 'AA:00:00:00:00:01' });
  map.add({ pdu: from(creds, 0x0011, 50), rssi: -60, addr: 'AA:00:00:00:00:01' });
  const [row] = map.rows(switches);
  assert.equal(row?.name, 'Kitchen');
  assert.equal(row?.share, 0.75);
  assert.match(formatReport(map.rows(switches), 60, 0), /75% of 4/);
  const tie = new AddressMap(creds);
  tie.add({ pdu: from(creds, 0x0010, 1), rssi: -60, addr: 'AA:00:00:00:00:01' });
  tie.add({ pdu: from(creds, 0x0011, 2), rssi: -60, addr: 'AA:00:00:00:00:01' });
  assert.match(formatReport(tie.rows(switches), 60, 0), /MIXED/);
});

test('a neighbour\'s mesh is listed as not ours; an unlisted source shows its mesh address', () => {
  const map = new AddressMap(creds);
  map.add({ pdu: from(other, 0x0010, 1), rssi: -90, addr: 'BB:00:00:00:00:01' });
  map.add({ pdu: from(creds, 0x0abc, 1), rssi: -50, addr: 'AA:00:00:00:00:09' });
  const text = formatReport(map.rows(switches), 30, 0);
  assert.match(text, /BB:00:00:00:00:01 .*not on your mesh/);
  assert.match(text, /AA:00:00:00:00:09 .*0x0ABC \(not in the keys file's list\)/);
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
