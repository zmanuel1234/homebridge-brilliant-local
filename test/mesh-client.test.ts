// The mesh client, keys file, sequence store and message formats, against simulated switches.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MeshClient, MeshTimeoutError, RefusedTargetError, SupersededError, type MeshTrace } from '../src/mesh/client.js';
import { formatTrace } from '../src/meshLink.js';
import { loadKeysFile, parseKeys } from '../src/mesh/keys.js';
import * as msg from '../src/mesh/messages.js';
import { SequenceStore, SequenceExhaustedError, MAX_SEQ } from '../src/mesh/sequence.js';
import { SimulatedMesh, SAMPLE_KEYS } from './helpers/simulated-mesh.js';
import { decodeNetworkPdu, encodeAccessMessage, encodeNetworkPdu, MeshCredentials } from '../src/mesh/pdu.js';

const PLUGIN = 0x7f01;

class Counter {
  n = 1;
  take(count = 1): number {
    const first = this.n;
    this.n += count;
    return first;
  }
}

function setup(options: { attempts?: number } = {}) {
  const mesh = new SimulatedMesh();
  const seq = new Counter();
  const client = new MeshClient(mesh.creds, mesh, seq, { address: PLUGIN, replyTimeoutMs: 50, attempts: options.attempts ?? 4 });
  return { mesh, client, seq };
}

test('client: a companion is never sent anything, whatever asks', async () => {
  const mesh = new SimulatedMesh();
  const seq = new Counter();
  const client = new MeshClient(mesh.creds, mesh, seq, { address: PLUGIN, replyTimeoutMs: 50, neverSend: [35] });
  const sw = mesh.addSwitch(35);
  await assert.rejects(client.setOnOff(35, true), RefusedTargetError);
  await assert.rejects(client.getLevel(35), RefusedTargetError);
  assert.equal(sw.received.length, 0);
  assert.equal(seq.n, 1, 'no sequence number used');
});

test('client: on/off and brightness commands reach the switch and return its new state', async () => {
  const { mesh, client } = setup();
  const sw = mesh.addSwitch(31);
  assert.equal(await client.setOnOff(31, true), true);
  assert.equal(sw.on, true);
  assert.equal(await client.setLevel(31, 780), 780);
  assert.equal(sw.level, 780);
  assert.equal(await client.getOnOff(31), true);
  assert.equal(await client.getLevel(31), 780);
  assert.equal(await client.setOnOff(31, false), false);
  assert.equal(sw.on, false);
});

test('client: a property read asks for that property only, changes nothing, and ignores other reports meanwhile', async () => {
  const { mesh, client } = setup();
  const sw = mesh.addSwitch(52, { properties: { 0x0b: 17, 0x05: 8, 0x06: 20 } });
  assert.equal(await client.getProperty(52, 0x0b), 17);
  assert.equal(await client.getProperty(52, 0x05), 8);
  assert.equal(client.pending, 0);
  // Only gets were sent: nothing was set, and every message to the switch was "11 <property>".
  const brilliant = sw.received.filter((a) => a[0] === 0xc1);
  assert.deepEqual(brilliant.map((a) => a.subarray(3).toString('hex')), ['110b', '1105']);
  // A report of another property to the plugin (a motion report, say) isn't the answer: it times out.
  const quiet = mesh.addSwitch(53, { properties: { 0x0c: 1 } });
  mesh.on('pdu', () => undefined);
  await assert.rejects(client.getProperty(53, 0x0b), MeshTimeoutError);
  assert.ok(quiet.received.length >= 1);
  // A report of another property arriving while 0x0b is awaited doesn't answer it, but the real one does.
  const slow = mesh.addSwitch(54, { properties: { 0x0b: 9 }, drop: 1 });
  const pending = client.getProperty(54, 0x0b);
  mesh.from(54, PLUGIN, Buffer.from([0xc1, 0x20, 0x08, 0x13, 0x0c, 0x01, 0x00, 0x00]));
  assert.equal(await pending, 9);
  assert.ok(slow.received.length >= 2, 'it was asked again: the motion report did not answer it');
  // A companion may be asked a property read (it changes nothing), but never a command.
  const guarded = new MeshClient(mesh.creds, mesh, new Counter(), { address: PLUGIN, replyTimeoutMs: 50, neverSend: [60] });
  const companion = mesh.addSwitch(60, { properties: { 0x0b: 21 } });
  assert.equal(await guarded.getProperty(60, 0x0b), 21);
  assert.deepEqual(companion.received.filter((a) => a[0] === 0xc1).map((a) => a.subarray(3).toString('hex')), ['110b']);
  await assert.rejects(guarded.setOnOff(60, true), RefusedTargetError);
  await assert.rejects(guarded.getLevel(60), RefusedTargetError);
  await assert.rejects(guarded.setLevel(60, 500), RefusedTargetError);
  await assert.rejects(guarded.getOnOff(60), RefusedTargetError);
  assert.equal(companion.received.filter((a) => a[0] === 0xc1).length, 1, 'only the one property read was sent');
  assert.equal(companion.on, false, 'nothing was set');
});

test('client: each transaction gets a new TID; retries of one command keep it, with new sequence numbers', async () => {
  const { mesh, client, seq } = setup();
  const sw = mesh.addSwitch(34, { drop: 2 });
  await client.setOnOff(34, true);
  assert.equal(sw.received.length, 3, 'two lost, the third answered');
  const tids = sw.received.map((a) => a[3]);
  assert.equal(new Set(tids).size, 1, 'same TID on every retry');
  assert.equal(seq.n, 4, 'a fresh sequence number per transmission');
  await client.setOnOff(34, false);
  assert.notEqual(sw.received[3][3], tids[0], 'the next command has a new TID');
});

test('client: timing trace: each try, with its wait, air time and reply (or none); each message heard, with its signal', async () => {
  const mesh = new SimulatedMesh();
  const events: MeshTrace[] = [];
  const client = new MeshClient(mesh.creds, mesh, new Counter(), { address: PLUGIN, replyTimeoutMs: 50, attempts: 4, trace: (e) => events.push(e) });
  mesh.addSwitch(34, { drop: 1 });
  await client.setLevel(34, 600);
  const tries = events.filter((e) => e.kind === 'attempt');
  assert.deepEqual(
    tries.map((e) => [e.target, e.what, e.attempt, e.attempts, e.replyMs === null]),
    [
      [34, 'level 600', 1, 4, true],
      [34, 'level 600', 2, 4, false],
    ],
  );
  for (const t of tries) assert.ok(t.waitedMs >= 0 && t.airMs >= 0 && t.timeoutMs === 50);
  const heard = events.filter((e) => e.kind === 'heard');
  assert.ok(heard.some((e) => e.src === 34 && e.dst === PLUGIN && e.rssi === -70 && e.status?.kind === 'level'));
  // No signal strength from the adapter (0, or 127 for "not available"): left out, not shown as 0 dBm.
  events.length = 0;
  for (const rssi of [0, 127]) mesh.emit('pdu', encodeAccessMessage(mesh.creds, Buffer.from('8204016b0207', 'hex'), { seq: 5000 + rssi, src: 38, dst: 41, ttl: 4 })[0], rssi);
  assert.deepEqual(events.filter((e) => e.kind === 'heard').map((e) => e.rssi), [null, null]);
});

test('client: a switch that never answers fails with a timeout after every attempt', async () => {
  const { mesh, client } = setup({ attempts: 3 });
  const sw = mesh.addSwitch(36, { silent: true });
  await assert.rejects(client.setOnOff(36, true), MeshTimeoutError);
  assert.equal(sw.received.length, 3);
});

test('client: with the radio down, commands fail with the radio error', async () => {
  const { mesh, client } = setup({ attempts: 2 });
  mesh.addSwitch(31);
  mesh.isUp = false;
  await assert.rejects(client.setOnOff(31, true), /not connected/);
});

test('client: the reply timeout runs from the actual send, so queued commands are not retried for nothing', async () => {
  const { mesh, client } = setup();
  mesh.sendDelayMs = 80; // longer than the 50 ms reply timeout, as 300 ms sends are longer than a scene's queue allows
  for (const a of [31, 34, 36, 38, 50]) mesh.addSwitch(a);
  await Promise.all([31, 34, 36, 38, 50].map((a) => client.setOnOff(a, true)));
  assert.equal(mesh.sent.length, 5, 'one send per command, no retries');
});

test('client: a failure that is not the radio (the sequence file) is not retried', async () => {
  const mesh = new SimulatedMesh();
  mesh.addSwitch(31);
  const failing = { take: (): number => { throw new Error('EROFS: read-only file system'); } };
  const client = new MeshClient(mesh.creds, mesh, failing, { address: PLUGIN, replyTimeoutMs: 50 });
  await assert.rejects(client.setOnOff(31, true), /read-only file system/);
  assert.equal(mesh.sent.length, 0);
});

test('client: statuses sent to the panels update state too (wall and panel changes)', () => {
  const { mesh, client } = setup();
  const seen: string[] = [];
  client.on('onoff', (a, on) => seen.push(`${a} on=${on}`));
  client.on('level', (a, l) => seen.push(`${a} level=${l}`));
  client.on('motion', (a, d) => seen.push(`${a} motion=${d}`));
  mesh.from(38, 41, Buffer.from('8204016b0207', 'hex')); // to panel 1
  mesh.from(38, 41, Buffer.from('82080e03040029', 'hex'));
  mesh.from(31, 0xffff, Buffer.from('c12008130c0100', 'hex')); // motion broadcast
  mesh.from(31, 0xffff, Buffer.from('c12008130c0000', 'hex'));
  assert.deepEqual(seen, ['38 on=true', '38 level=782', '31 motion=true', '31 motion=false']);
});

test('client: relayed copies and the plugin\'s own messages are ignored', () => {
  const { mesh, client } = setup();
  let count = 0;
  client.on('onoff', () => count++);
  const pdu = mesh.from(38, 41, Buffer.from('8204016b0207', 'hex'));
  mesh.emit('pdu', pdu, -80); // the same PDU relayed
  mesh.emit('pdu', pdu, -90);
  assert.equal(count, 1);
  mesh.from(PLUGIN, 41, Buffer.from('8204016b0207', 'hex'));
  assert.equal(count, 1);
});

test('client: replay protection: a message not newer than the last from its source is ignored, and reported once', () => {
  const { mesh, client } = setup();
  const seen: string[] = [];
  const replays: string[] = [];
  client.on('motion', (a, d) => seen.push(`${a} motion=${d}`));
  client.on('replay', (a, ignored) => replays.push(`${a}:${ignored}`));
  mesh.switchSeq = 500;
  mesh.from(31, 0xffff, Buffer.from('c12008130c0100', 'hex')); // seq 500: motion
  mesh.from(31, 0xffff, Buffer.from('c12008130c0000', 'hex')); // seq 501: clear
  mesh.switchSeq = 400; // an old recording played back, past the duplicate filter
  mesh.from(31, 0xffff, Buffer.from('c12008130c0100', 'hex'));
  mesh.from(31, 0xffff, Buffer.from('c12008130c0100', 'hex'));
  mesh.from(32, 0xffff, Buffer.from('c12008130c0100', 'hex')); // another source keeps its own count
  mesh.switchSeq = 502;
  mesh.from(31, 0xffff, Buffer.from('c12008130c0100', 'hex')); // newer again: accepted
  assert.deepEqual(seen, ['31 motion=true', '31 motion=false', '32 motion=true', '31 motion=true']);
  assert.deepEqual(replays, ['31:1'], 'reported once (then at most hourly), with the count');
});

test('client: replay protection: a segmented message counts by its newest segment (one resent after a later message)', () => {
  const { mesh, client } = setup();
  const got: string[] = [];
  client.on('message', (m) => got.push(`${m.seq}${m.segmented ? 's' : ''}`));
  const long = Buffer.concat([Buffer.from([0xc1, 0x20, 0x08]), Buffer.alloc(17, 7)]); // two segments
  const [seg0, seg1] = encodeAccessMessage(mesh.creds, long, { seq: 100, src: 31, dst: PLUGIN, ttl: 4 });
  mesh.emit('pdu', seg0, -70); // segment 0 at 100
  mesh.switchSeq = 105;
  mesh.from(31, PLUGIN, Buffer.from('8204016b0207', 'hex')); // an unsegmented message at 105
  // Segment 1 was lost and is resent with a new sequence number, 106.
  const n1 = decodeNetworkPdu(mesh.creds, seg1)!;
  mesh.emit('pdu', encodeNetworkPdu(mesh.creds, { ctl: 0, ttl: 4, seq: 106, src: 31, dst: PLUGIN }, n1.lowerTransport), -70);
  assert.deepEqual(got, ['105', '100s']);
});

test('client: replay protection: a newer IV index starts the count again; an older one is refused', () => {
  const mesh = new SimulatedMesh();
  const creds1 = new MeshCredentials({ ...SAMPLE_KEYS, ivIndex: 1 }); // the network moved to IV index 1
  const client = new MeshClient(creds1, mesh, new Counter(), { address: PLUGIN, replyTimeoutMs: 50, attempts: 1 });
  const seen: number[] = [];
  client.on('motion', (a) => seen.push(a));
  const send = (c: MeshCredentials, seq: number) => mesh.emit('pdu', encodeAccessMessage(c, Buffer.from('c12008130c0100', 'hex'), { seq, src: 31, dst: 0xffff, ttl: 4 })[0], -70);
  send(mesh.creds, 900); // IV index 0
  send(creds1, 5); // IV index 1: newer, though the number is lower
  send(mesh.creds, 950); // back to IV index 0: old
  assert.deepEqual(seen, [31, 31]);
});

test('client: a reply to someone else does not complete the plugin\'s own request', async () => {
  const { mesh, client } = setup({ attempts: 1 });
  mesh.addSwitch(50, { silent: true });
  const pending = client.getOnOff(50);
  mesh.from(50, 41, Buffer.from('8204006b0200', 'hex')); // answer to panel 1, not to the plugin
  await assert.rejects(pending, MeshTimeoutError);
});

test('messages: formats match what the switches use', () => {
  assert.equal(msg.onOffSet(true, 5).toString('hex'), '82020105');
  assert.equal(msg.levelSet(1000, 6).toString('hex'), '8206e80306');
  assert.equal(msg.levelSet(300, 1).toString('hex'), '82062c0101');
  assert.equal(msg.propertyGet(0x0b).toString('hex'), 'c12008110b');
  assert.equal(msg.propertySet(0x05, 32).toString('hex'), 'c120081205' + '2000', 'as sniffed from the Brilliant app');
  assert.equal(msg.propertySet(0x06, 72).toString('hex'), 'c120081206' + '4800', 'as sniffed from the Brilliant app');
  // The status light takes a 3-byte value: the app's 600 and 500, byte for byte. With 2 bytes the switch ignores the write.
  assert.equal(msg.propertySet(0x07, 600).toString('hex'), 'c120081207' + '580200', 'as sniffed from the Brilliant app');
  assert.equal(msg.propertySet(0x07, 500).toString('hex'), 'c120081207' + 'f40100', 'as sniffed from the Brilliant app');
  assert.equal(msg.propertySet(0x07, 0).toString('hex'), 'c120081207' + '000000');
  assert.equal(msg.propertySet(0x07, 1000).toString('hex'), 'c120081207' + 'e80300');
  // 0x20 and 0x50 were never sniffed: they keep 2 bytes (if a switch ignores them, this is the first thing to check)
  assert.equal(msg.propertySet(0x20, 5).toString('hex'), 'c120081220' + '0500');
  assert.equal(msg.propertySet(0x50, 5).toString('hex'), 'c120081250' + '0500');
  assert.deepEqual(msg.parseStatus(0x8204, Buffer.from('016b0205', 'hex')), { kind: 'onoff', on: true });
  assert.deepEqual(msg.parseStatus(0x8208, Buffer.from('0e03040029', 'hex')), { kind: 'level', level: 782 });
  assert.deepEqual(msg.parseStatus(0xc12008, Buffer.from('130c0100', 'hex')), { kind: 'property', property: 0x0c, value: 1 });
  assert.deepEqual(msg.parseStatus(0xc12008, Buffer.from('130520' + '0000', 'hex')), { kind: 'property', property: 0x05, value: 32 });
  assert.equal(msg.parseStatus(0x8201, Buffer.alloc(0)), null);
  assert.equal(msg.parseStatus(0x8204, Buffer.from('07', 'hex')), null);
  assert.throws(() => msg.levelSet(1001, 0), RangeError);
});

test('messages: only five properties can ever be written, each within its own range', () => {
  for (const dangerous of [0x03, 0x04, 0x1a, 0x27, 0x31, 0x32, 0x19, 0x1b, 0x57, 0x1f, 0x2e, 0x2f]) {
    assert.throws(() => msg.propertySet(dangerous, 1), /not allowed/, `0x${dangerous.toString(16)}`);
  }
  assert.deepEqual([...msg.WRITABLE_PROPERTIES].sort((a, b) => a - b), [0x05, 0x06, 0x07, 0x20, 0x50]);
  assert.throws(() => msg.propertySet(0x05, 256), RangeError);
  assert.throws(() => msg.propertySet(0x07, 1001), RangeError);
  assert.throws(() => msg.propertySet(0x20, 0), RangeError);
  assert.throws(() => msg.propertySet(0x50, 10), RangeError);
  assert.doesNotThrow(() => msg.propertySet(0x07, 500));
});

test('messages: brightness converts between HomeKit percent and Brilliant level', () => {
  assert.equal(msg.percentToLevel(78), 780);
  assert.equal(msg.percentToLevel(150), 1000);
  assert.equal(msg.levelToPercent(782), 78);
  assert.equal(msg.levelToPercent(1000), 100);
  assert.equal(msg.levelToPercent(4), 0);
});

test('sequence: numbers are reserved on disk before use and never reused after a restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'seq-'));
  const file = join(dir, 'sub', 'sequence.json');
  const a = new SequenceStore(file, 10);
  assert.equal(a.take(), 1);
  assert.equal((JSON.parse(readFileSync(file, 'utf8')) as { reservedUpTo: number }).reservedUpTo, 11, 'reserved before 1 was handed out');
  for (let i = 0; i < 5; i++) a.take();
  assert.equal(a.take(3), 7);
  const b = new SequenceStore(file, 10); // a restart (or a crash) mid-block
  assert.ok(b.take() > 9, 'continues after everything handed out before');
  writeFileSync(file, JSON.stringify({ reservedUpTo: MAX_SEQ - 1 }));
  const c = new SequenceStore(file, 10);
  assert.equal(c.take(), MAX_SEQ, 'the last valid number');
  assert.throws(() => c.take(), SequenceExhaustedError);
});

test('keys: the file is checked, problems named, key values never in a message', () => {
  const good = { net_key_index: 0, net_key: SAMPLE_KEYS.netKey.toString('hex'), app_key_index: 0, app_bound_net_index: 0, app_key: SAMPLE_KEYS.appKey.toString('hex'), iv_index: 0 };
  assert.deepEqual(parseKeys(JSON.stringify(good)), SAMPLE_KEYS);
  const bad = (change: object) => () => parseKeys(JSON.stringify({ ...good, ...change }));
  assert.throws(bad({ net_key: 'abc' }), /net_key must be 32 hex/);
  assert.throws(bad({ app_key: 7 }), /app_key must be 32 hex/);
  assert.throws(bad({ iv_index: -1 }), /iv_index/);
  assert.throws(bad({ net_key_index: 1 }), /only a mesh with one network key/);
  assert.throws(() => parseKeys('{'), /not valid JSON/);
  for (const thrown of [bad({ net_key: SAMPLE_KEYS.netKey.toString('hex') + 'ff' })]) {
    try {
      thrown();
    } catch (err) {
      assert.doesNotMatch((err as Error).message, /7dd7364c/);
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'keys-'));
  const file = join(dir, 'mesh.json');
  writeFileSync(file, JSON.stringify(good));
  chmodSync(file, 0o644);
  assert.match(loadKeysFile(file).warning ?? '', /chmod 600/);
  chmodSync(file, 0o600);
  assert.equal(loadKeysFile(file).warning, undefined);
  assert.throws(() => loadKeysFile(join(dir, 'missing.json')), /doesn't exist/);
});

test('timing lines: readable, with names, percent, signal and the reply or its absence', () => {
  const names = (a: number) => ({ 31: 'Main Hallway', 35: 'Stairs Top' })[a];
  const base = { kind: 'attempt' as const, target: 31, attempt: 2, attempts: 4, waitedMs: 12, airMs: 305, timeoutMs: 1500 };
  assert.equal(
    formatTrace({ ...base, what: 'level 600', replyMs: 410 }, names, PLUGIN),
    'Mesh timing: "Main Hallway" (31) 60 %: try 2 of 4, waited 12 ms, on air 305 ms, reply 410 ms after going on air.',
  );
  assert.equal(formatTrace({ ...base, what: 'on', replyMs: null }, names, PLUGIN), 'Mesh timing: "Main Hallway" (31) on: try 2 of 4, waited 12 ms, on air 305 ms, no reply within 1500 ms.');
  const heard = { kind: 'heard' as const, src: 35, dst: 0xffff, rssi: -71, access: Buffer.from('c12008130c0100', 'hex') };
  assert.equal(formatTrace({ ...heard, status: { kind: 'property', property: msg.PROP_MOTION_DETECTED, value: 1 } }, names, PLUGIN), 'Mesh heard: "Stairs Top" (35) → everyone: motion, signal -71 dBm.');
  assert.equal(formatTrace({ ...heard, src: 31, dst: PLUGIN, status: { kind: 'level', level: 782 } }, names, PLUGIN), 'Mesh heard: "Main Hallway" (31) → Homebridge: 78 %, signal -71 dBm.');
  assert.equal(formatTrace({ ...heard, src: 77, dst: 41, rssi: null, status: null }, names, PLUGIN), 'Mesh heard: 77 → 41: c12008130c0100.');
  // The answer to the plugin's own read of a switch's motion is not an event: it says so.
  assert.equal(formatTrace({ ...heard, dst: PLUGIN, status: { kind: 'property', property: msg.PROP_MOTION_DETECTED, value: 0 } }, names, PLUGIN), 'Mesh heard: "Stairs Top" (35) → Homebridge: motion now: no (property 0xc, a read), signal -71 dBm.');
  assert.equal(formatTrace({ ...heard, dst: 41, status: { kind: 'property', property: msg.PROP_MOTION_DETECTED, value: 0 } }, names, PLUGIN), 'Mesh heard: "Stairs Top" (35) → 41: motion cleared, signal -71 dBm.');
});

test('client: a set is confirmed by the switch\'s announcement to everyone when its reply to the plugin is lost', async () => {
  const mesh = new SimulatedMesh();
  const events: MeshTrace[] = [];
  const client = new MeshClient(mesh.creds, mesh, new Counter(), { address: PLUGIN, replyTimeoutMs: 200, attempts: 4, trace: (e) => events.push(e) });
  const sw = mesh.addSwitch(34, { announceOnly: true });
  assert.equal(await client.setOnOff(34, true), true);
  assert.equal(await client.setLevel(34, 400), 400);
  assert.equal(sw.received.length, 2, 'one send each: no retries');
  assert.deepEqual(
    events.filter((e) => e.kind === 'attempt').map((e) => e.via),
    ['announcement', 'announcement'],
  );
});

test('client: a reply to an older command (another value, another TID) does not answer a newer one', async () => {
  const { mesh, client } = setup();
  const sw = mesh.addSwitch(34, { silent: true });
  const pending = client.setLevel(34, 600);
  await new Promise((r) => setTimeout(r, 5));
  const otherTid = (sw.received[0][4] + 1) & 0xff;
  const stale = mesh.levelStatus({ on: true, level: 300, drop: 0, silent: false, received: [] }, otherTid);
  mesh.from(34, PLUGIN, stale); // 30 %, another TID: not this command's answer
  mesh.from(34, PLUGIN, mesh.levelStatus({ on: true, level: 600, drop: 0, silent: false, received: [] }, otherTid)); // 60 %: it is (by its value)
  assert.equal(await pending, 600);
});

test('client: a reply carrying the command\'s own TID answers it even with another value (the switch clamps)', async () => {
  const { mesh, client } = setup();
  const sw = mesh.addSwitch(34, { silent: true });
  const pending = client.setLevel(34, 5);
  await new Promise((r) => setTimeout(r, 5));
  const tid = sw.received[0][4];
  mesh.from(34, PLUGIN, mesh.levelStatus({ on: true, level: 20, drop: 0, silent: false, received: [] }, tid));
  assert.equal(await pending, 20);
});

test('client: a newer set of the same kind supersedes an older one still retrying; a set of the other kind does not', async () => {
  const { mesh, client } = setup({ attempts: 4 });
  const sw = mesh.addSwitch(34, { silent: true });
  const first = client.setLevel(34, 300);
  const on = client.setOnOff(34, true);
  await new Promise((r) => setTimeout(r, 5));
  sw.silent = false;
  const second = client.setLevel(34, 700);
  await assert.rejects(first, SupersededError, 'the older level stops');
  assert.equal(await second, 700);
  await new Promise((r) => setTimeout(r, 120));
  const levelsSent = sw.received.filter((a) => a[0] === 0x82 && a[1] === 0x06).map((a) => a.readUInt16LE(2));
  assert.equal(levelsSent.filter((l) => l === 300).length, 1, 'the older level was never sent again');
  assert.equal(await on, true, 'the on/off command is untouched');
});

test('client: "off" and a level contradict each other, so each supersedes the other; "on" and a level go together', async () => {
  const { mesh, client } = setup({ attempts: 4 });
  const sw = mesh.addSwitch(34, { silent: true });
  const off = client.setOnOff(34, false);
  await new Promise((r) => setTimeout(r, 5));
  const level = client.setLevel(34, 600); // dragging up turns the light on: the pending "off" must not win
  await assert.rejects(off, SupersededError);
  const off2 = client.setOnOff(34, false);
  await assert.rejects(level, SupersededError, 'and "off" stops a pending level');
  sw.silent = false;
  assert.equal(await off2, false);
  const on = client.setOnOff(34, true);
  const level2 = client.setLevel(34, 300);
  assert.equal(await on, true);
  assert.equal(await level2, 300);
});

test('client: a set superseded during its last pause after a radio error ends as superseded, not as a failure', async () => {
  const { mesh, client } = setup({ attempts: 1 });
  mesh.addSwitch(34);
  const realSend = mesh.send.bind(mesh);
  let failNext = true;
  mesh.send = (pdu: Buffer) => {
    if (failNext) {
      failNext = false;
      return Promise.reject(new Error('adapter busy'));
    }
    return realSend(pdu);
  };
  const first = client.setLevel(34, 200); // its only try fails on the radio, then it pauses
  await new Promise((r) => setTimeout(r, 20));
  const second = client.setLevel(34, 800);
  await assert.rejects(first, SupersededError);
  assert.equal(await second, 800);
});

test('client: transaction ids skip 0 (read replies may end in 0)', async () => {
  const { mesh, client } = setup();
  const sw = mesh.addSwitch(34);
  for (let i = 0; i < 300; i++) await client.setOnOff(34, i % 2 === 0);
  const tids = sw.received.map((a) => a[3]);
  assert.ok(!tids.includes(0));
  assert.equal(new Set(tids).size, 255);
});

test('client: replay protection: a message relayed late (a little older than the newest) is taken, not called a replay', () => {
  const { mesh, client } = setup();
  const seen: string[] = [];
  const replays: number[] = [];
  client.on('motion', (a, d) => seen.push(`${a} motion=${d}`));
  client.on('level', (a, l) => seen.push(`${a} level=${l}`));
  client.on('replay', (a) => replays.push(a));
  mesh.switchSeq = 700;
  mesh.from(31, 0xffff, Buffer.from('82080e03040029', 'hex')); // seq 700: a level report
  mesh.switchSeq = 698;
  mesh.from(31, 0xffff, Buffer.from('c12008130c0100', 'hex')); // seq 698, through a slower relay: motion
  assert.deepEqual(seen, ['31 level=782', '31 motion=true']);
  assert.deepEqual(replays, []);
});

test('client: a late, older on/off report never undoes a newer one', () => {
  const { mesh, client } = setup();
  const seen: boolean[] = [];
  client.on('onoff', (_a, on) => seen.push(on));
  mesh.switchSeq = 800;
  mesh.from(38, 0xffff, Buffer.from('8204006b0207', 'hex')); // seq 800: off
  mesh.switchSeq = 799;
  mesh.from(38, 0xffff, Buffer.from('8204016b0207', 'hex')); // seq 799, late: on (older)
  assert.deepEqual(seen, [false], 'the light stays off in Home');
});

test('replay window: a flood of old replays cannot make room for replaying a recent message', () => {
  const { mesh, client } = setup();
  const events: string[] = [];
  client.on('motion', (a, d) => events.push(`${a} ${d}`));
  mesh.switchSeq = 100;
  const old = Array.from({ length: 70 }, () => mesh.from(37, 0xffff, Buffer.from('c12008130c0000', 'hex'))); // 100..169
  mesh.switchSeq = 500;
  const recent = mesh.from(37, 0xffff, Buffer.from('c12008130c0100', 'hex')); // 500: motion
  events.length = 0;
  for (const pdu of old) mesh.emit('pdu', pdu, -70); // all far outside the window
  mesh.emit('pdu', recent, -70); // the recent one again
  assert.deepEqual(events, [], 'nothing is taken twice');
});

test('replay window: exactly 63 behind the newest is taken, 64 behind is refused', () => {
  const { mesh, client } = setup();
  const heard: number[] = [];
  const replays: number[] = [];
  client.on('level', (_a, l) => heard.push(l));
  client.on('replay', (a) => replays.push(a));
  const level = (l: number) => {
    const b = Buffer.from([0x82, 0x08, 0, 0, 0x04, 0x00, 0x29, 0x01]);
    b.writeUInt16LE(l, 2);
    return b;
  };
  mesh.switchSeq = 1000;
  mesh.from(31, 0xffff, level(500));
  mesh.switchSeq = 937; // 63 behind: a late relay
  mesh.from(40, 0xffff, level(1)); // (another source, so the stale guard isn't involved)
  mesh.switchSeq = 937;
  mesh.from(31, 0xffff, level(510));
  mesh.switchSeq = 936; // 64 behind: too old
  mesh.from(31, 0xffff, level(520));
  assert.deepEqual(heard, [500, 1], 'the 63-behind report is taken but, being older, changes nothing; the 64-behind one is refused');
  assert.deepEqual(replays, [31]);
});

test('replay window: a late, older report never confirms a set (only the command\'s own TID could)', async () => {
  const { mesh, client } = setup({ attempts: 1 });
  mesh.addSwitch(38, { silent: true });
  mesh.switchSeq = 510;
  mesh.from(38, 0xffff, Buffer.from('8204006b0207', 'hex')); // 510: off
  const pending = client.setOnOff(38, true);
  await new Promise((r) => setTimeout(r, 5));
  mesh.switchSeq = 505;
  mesh.from(38, 0xffff, Buffer.from('8204016b0207', 'hex')); // 505, late: "on" from before
  await assert.rejects(pending, MeshTimeoutError);
});

test('replay window: a late motion report is taken even after a newer temperature report (one opcode, two properties)', () => {
  const { mesh, client } = setup();
  const motion: boolean[] = [];
  client.on('motion', (_a, d) => motion.push(d));
  mesh.switchSeq = 700;
  mesh.from(37, 0xffff, Buffer.from('c12008130d1500', 'hex')); // 700: temperature
  mesh.switchSeq = 699;
  mesh.from(37, 0xffff, Buffer.from('c12008130c0100', 'hex')); // 699, late: motion
  assert.deepEqual(motion, [true]);
});

test('client: exclusive tasks run one at a time, in order, and a failure does not stop the next', async () => {
  const { client } = setup();
  const order: string[] = [];
  const slow = client.exclusive(async () => {
    order.push('a start');
    await new Promise((r) => setTimeout(r, 30));
    order.push('a end');
    throw new Error('a failed');
  });
  const next = client.exclusive(async () => {
    order.push('b start');
    return 'b';
  });
  await assert.rejects(slow, /a failed/);
  assert.equal(await next, 'b');
  assert.deepEqual(order, ['a start', 'a end', 'b start']);
});
