// The mesh security and PDU layer against three independent references: RFC 4493 (AES-CMAC),
// the Bluetooth Mesh specification's sample data, and test/vectors/mesh-vectors.json, generated
// by test/vectors/reference.py from the Python code that controlled real Brilliant switches.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { aesCmac, k2, k4, s1 } from '../src/mesh/crypto.js';
import { AccessDecoder, MeshCredentials, decodeNetworkPdu, encodeAccessMessage, splitOpcode } from '../src/mesh/pdu.js';

const hex = (s: string) => Buffer.from(s, 'hex');

interface Vectors {
  spec: { s1_test: string; k2: { n: string; nid: number; enc: string; priv: string }[]; k4: { n: string; aid: number }[] };
  keys: { net: string; app: string; nid: number; aid: number };
  messages: { iv: number; src: number; ttl: number; access: string; seq: number; dst: number; pdu: string }[];
  segmented: { iv: number; src: number; ttl: number; access: string; seq: number; dst: number; szmic: number; pdus: string[] }[];
}
const v = JSON.parse(readFileSync(new URL('./vectors/mesh-vectors.json', import.meta.url), 'utf8')) as Vectors;
const creds = (iv: number) => new MeshCredentials({ netKey: hex(v.keys.net), appKey: hex(v.keys.app), ivIndex: iv });

test('AES-CMAC matches RFC 4493', () => {
  const key = hex('2b7e151628aed2a6abf7158809cf4f3c');
  assert.equal(aesCmac(key, Buffer.alloc(0)).toString('hex'), 'bb1d6929e95937287fa37d129b756746');
  assert.equal(aesCmac(key, hex('6bc1bee22e409f96e93d7e117393172a')).toString('hex'), '070a16b46b4d4144f79bdd9dd04a287c');
  assert.equal(
    aesCmac(key, hex('6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e5130c81c46a35ce411')).toString('hex'),
    'dfa66747de9ae63030ca32611497c827',
  );
  assert.equal(
    aesCmac(
      key,
      hex('6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e5130c81c46a35ce411e5fbc1191a0a52eff69f2445df4f9b17ad2b417be66c3710'),
    ).toString('hex'),
    '51f0bebf7e3b9d92fc49741779363cfe',
  );
});

test('s1, k2 and k4 match the mesh specification sample data', () => {
  assert.equal(s1('test').toString('hex'), 'b73cefbd641ef2ea598c2b6efb62f79c');
  assert.equal(v.spec.s1_test, 'b73cefbd641ef2ea598c2b6efb62f79c', 'the reference agrees');
  for (const k of v.spec.k2) {
    const out = k2(hex(k.n));
    assert.equal(out.nid, 0x7f);
    assert.equal(out.nid, k.nid);
    assert.equal(out.encryptionKey.toString('hex'), '9f589181a0f50de73c8070c7a6d27f46');
    assert.equal(out.encryptionKey.toString('hex'), k.enc);
    assert.equal(out.privacyKey.toString('hex'), '4c715bd4a64b938f99b453351653124f');
    assert.equal(out.privacyKey.toString('hex'), k.priv);
  }
  for (const k of v.spec.k4) assert.equal(k4(hex(k.n)), 0x38);
  // The sample network and application keys used for the messages: NID 0x68, AID 0x26.
  assert.equal(creds(0).nid, 0x68);
  assert.equal(creds(0).aid, 0x26);
});

test('access messages encrypt to exactly what the proven Pi code sent', () => {
  for (const m of v.messages) {
    const pdus = encodeAccessMessage(creds(m.iv), hex(m.access), { seq: m.seq, src: m.src, dst: m.dst, ttl: m.ttl });
    assert.equal(pdus.length, 1, m.access);
    assert.equal(pdus[0].toString('hex'), m.pdu, `${m.access} to ${m.dst}`);
  }
});

test('access messages from the proven Pi code decrypt back to the same message', () => {
  for (const m of v.messages) {
    const c = creds(m.iv);
    const n = decodeNetworkPdu(c, hex(m.pdu));
    assert.ok(n, m.access);
    assert.deepEqual([n.src, n.dst, n.seq, n.ttl, n.ctl], [m.src, m.dst, m.seq, m.ttl, 0]);
    const a = new AccessDecoder(c).decode(n);
    assert.equal(a?.access.toString('hex'), m.access);
  }
});

test('segmented messages: encoded like the reference, reassembled in any order', () => {
  for (const s of v.segmented) {
    const c = creds(s.iv);
    if (!s.szmic) {
      const ours = encodeAccessMessage(c, hex(s.access), { seq: s.seq, src: s.src, dst: s.dst, ttl: s.ttl });
      assert.deepEqual(ours.map((p) => p.toString('hex')), s.pdus);
    }
    const dec = new AccessDecoder(c);
    const results = [...s.pdus].reverse().map((p) => {
      const n = decodeNetworkPdu(c, hex(p));
      assert.ok(n);
      return dec.decode(n);
    });
    const done = results.filter((r) => r !== null);
    assert.equal(done.length, 1, 'one message when the last segment arrives');
    assert.equal(done[0]?.access.toString('hex'), s.access);
    assert.equal(done[0]?.seq, s.seq);
    assert.equal(done[0]?.segmented, true);
    // The same segments again (relayed copies) don't deliver the message twice.
    for (const p of s.pdus) assert.equal(dec.decode(decodeNetworkPdu(c, hex(p))!), null);
  }
});

test('PDUs for another network, tampered or truncated, are rejected', () => {
  const m = v.messages[0];
  const c = creds(m.iv);
  const pdu = hex(m.pdu);
  const other = new MeshCredentials({ netKey: Buffer.alloc(16, 1), appKey: Buffer.alloc(16, 2), ivIndex: 0 });
  assert.equal(decodeNetworkPdu(other, pdu), null);
  const tampered = Buffer.from(pdu);
  tampered[pdu.length - 1] ^= 1;
  assert.equal(decodeNetworkPdu(c, tampered), null);
  assert.equal(decodeNetworkPdu(c, pdu.subarray(0, 12)), null);
});

test('an IV index one ahead still reads messages sent with the previous one (IV update)', () => {
  const m = v.messages.find((x) => x.iv === 0x12345679)!;
  const n = decodeNetworkPdu(creds(0x1234567a), hex(m.pdu));
  assert.ok(n);
  assert.equal(n.ivIndex, 0x12345679);
});

test('opcodes are split by their first byte', () => {
  assert.deepEqual(splitOpcode(hex('8204016b0205')), { opcode: 0x8204, params: hex('016b0205') });
  assert.deepEqual(splitOpcode(hex('c12008130c0100')), { opcode: 0xc12008, params: hex('130c0100') });
  assert.deepEqual(splitOpcode(hex('0201')), { opcode: 0x02, params: hex('01') });
  assert.equal(splitOpcode(hex('7f')), null);
  assert.equal(splitOpcode(hex('c120')), null);
});
