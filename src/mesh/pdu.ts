// Mesh network and lower/upper transport PDUs for access messages (Mesh Profile 3.4–3.6),
// encrypted with one network key and one application key. Control messages (CTL = 1) are
// recognised and skipped: the plugin needs none of them.
import { aesEcb, ccmDecrypt, ccmEncrypt, k2, k4 } from './crypto.js';

export interface MeshKeys {
  netKey: Buffer;
  appKey: Buffer;
  ivIndex: number;
}

/** Keys plus everything derived from them, computed once. */
export class MeshCredentials {
  readonly nid: number;
  readonly aid: number;
  readonly encryptionKey: Buffer;
  readonly privacyKey: Buffer;

  constructor(readonly keys: MeshKeys) {
    if (keys.netKey.length !== 16 || keys.appKey.length !== 16) throw new Error('mesh keys must be 16 bytes');
    if (!Number.isInteger(keys.ivIndex) || keys.ivIndex < 0 || keys.ivIndex > 0xffffffff) throw new Error('bad IV index');
    const net = k2(keys.netKey);
    this.nid = net.nid;
    this.encryptionKey = net.encryptionKey;
    this.privacyKey = net.privacyKey;
    this.aid = k4(keys.appKey);
  }

  get ivIndex(): number {
    return this.keys.ivIndex;
  }
}

/** Largest upper transport PDU in one unsegmented access message: access payload + 4-byte MIC. */
export const MAX_UNSEGMENTED_UPPER = 15;
/** Upper transport bytes carried per segment. */
const SEGMENT_SIZE = 12;

const u16 = (v: number) => Buffer.from([(v >> 8) & 0xff, v & 0xff]);
const u24 = (v: number) => Buffer.from([(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff]);
const u32 = (v: number) => Buffer.from([(v >>> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff]);

function networkNonce(ctlTtl: number, seq: number, src: number, ivIndex: number): Buffer {
  return Buffer.concat([Buffer.from([0x00, ctlTtl]), u24(seq), u16(src), Buffer.from([0, 0]), u32(ivIndex)]);
}

function applicationNonce(szmic: number, seq: number, src: number, dst: number, ivIndex: number): Buffer {
  return Buffer.concat([Buffer.from([0x01, szmic << 7]), u24(seq), u16(src), u16(dst), u32(ivIndex)]);
}

function privacyPattern(c: MeshCredentials, ivIndex: number, encrypted: Buffer): Buffer {
  return aesEcb(c.privacyKey, Buffer.concat([Buffer.alloc(5), u32(ivIndex), encrypted.subarray(0, 7)]));
}

export interface NetworkHeader {
  ctl: 0 | 1;
  ttl: number;
  seq: number;
  src: number;
  dst: number;
}

/** One network PDU: header + lower transport PDU, obfuscated and encrypted. */
export function encodeNetworkPdu(c: MeshCredentials, h: NetworkHeader, lowerTransport: Buffer): Buffer {
  const iv = c.ivIndex;
  const ctlTtl = (h.ctl << 7) | (h.ttl & 0x7f);
  const encrypted = ccmEncrypt(c.encryptionKey, networkNonce(ctlTtl, h.seq, h.src, iv), Buffer.concat([u16(h.dst), lowerTransport]), h.ctl ? 8 : 4);
  const pecb = privacyPattern(c, iv, encrypted);
  const header = Buffer.concat([Buffer.from([ctlTtl]), u24(h.seq), u16(h.src)]);
  for (let i = 0; i < 6; i++) header[i] ^= pecb[i];
  return Buffer.concat([Buffer.from([((iv & 1) << 7) | c.nid]), header, encrypted]);
}

export interface NetworkPdu extends NetworkHeader {
  /** The IV index the PDU was sent with. */
  ivIndex: number;
  lowerTransport: Buffer;
}

/** Decrypts a network PDU heard on the air; null if it isn't ours or doesn't authenticate. */
export function decodeNetworkPdu(c: MeshCredentials, pdu: Buffer): NetworkPdu | null {
  if (pdu.length < 14 || pdu.length > 29 || (pdu[0] & 0x7f) !== c.nid) return null;
  // During an IV update a node may still send with the previous IV index (the IVI bit tells which).
  let ivIndex = c.ivIndex;
  if ((pdu[0] >> 7) !== (ivIndex & 1)) {
    if (ivIndex === 0) return null;
    ivIndex -= 1;
  }
  const encrypted = pdu.subarray(7);
  const pecb = privacyPattern(c, ivIndex, encrypted);
  const h = Buffer.alloc(6);
  for (let i = 0; i < 6; i++) h[i] = pdu[1 + i] ^ pecb[i];
  const ctl = (h[0] >> 7) as 0 | 1;
  const seq = h.readUIntBE(1, 3);
  const src = h.readUInt16BE(4);
  const plain = ccmDecrypt(c.encryptionKey, networkNonce(h[0], seq, src, ivIndex), encrypted, ctl ? 8 : 4);
  if (!plain || plain.length < 3) return null;
  return { ctl, ttl: h[0] & 0x7f, seq, src, dst: plain.readUInt16BE(0), ivIndex, lowerTransport: plain.subarray(2) };
}

export interface AccessSend {
  /** First sequence number to use; a segmented message uses one per segment. */
  seq: number;
  src: number;
  dst: number;
  ttl: number;
}

/**
 * Encrypts an access message with the application key and splits it into network PDUs:
 * one when it fits unsegmented, otherwise one per segment (each with the next sequence number).
 */
export function encodeAccessMessage(c: MeshCredentials, access: Buffer, s: AccessSend): Buffer[] {
  const iv = c.ivIndex;
  const upper = ccmEncrypt(c.keys.appKey, applicationNonce(0, s.seq, s.src, s.dst, iv), access, 4);
  if (upper.length <= MAX_UNSEGMENTED_UPPER) {
    return [encodeNetworkPdu(c, { ctl: 0, ttl: s.ttl, seq: s.seq, src: s.src, dst: s.dst }, Buffer.concat([Buffer.from([0x40 | c.aid]), upper]))];
  }
  const segments = Math.ceil(upper.length / SEGMENT_SIZE);
  if (segments > 32) throw new Error('access message too long');
  const segN = segments - 1;
  const seqZero = s.seq & 0x1fff;
  const out: Buffer[] = [];
  for (let segO = 0; segO < segments; segO++) {
    const header = Buffer.from([0x80 | 0x40 | c.aid, (seqZero >> 6) & 0x7f, ((seqZero & 0x3f) << 2) | (segO >> 3), ((segO & 0x07) << 5) | segN]);
    const chunk = upper.subarray(segO * SEGMENT_SIZE, (segO + 1) * SEGMENT_SIZE);
    out.push(encodeNetworkPdu(c, { ctl: 0, ttl: s.ttl, seq: s.seq + segO, src: s.src, dst: s.dst }, Buffer.concat([header, chunk])));
  }
  return out;
}

export interface AccessMessage {
  src: number;
  dst: number;
  /** The message's sequence number (for a segmented one, that of its first segment: SeqAuth). */
  seq: number;
  /** The highest network sequence number among its PDUs (for replay protection: a segment resent later has a newer one). */
  newest: number;
  ttl: number;
  access: Buffer;
  segmented: boolean;
}

interface Pending {
  parts: Map<number, Buffer>;
  segN: number;
  started: number;
  newest: number;
}

/**
 * Turns decrypted network PDUs into access messages: unsegmented ones at once, segmented ones
 * when every segment has arrived (in any order). Incomplete messages are dropped after a while.
 * Messages sent with a device key (not the application key) can't be read and are skipped.
 */
export class AccessDecoder {
  private readonly pending = new Map<string, Pending>();
  private readonly done = new Map<string, number>();

  constructor(
    private readonly c: MeshCredentials,
    private readonly now: () => number = Date.now,
    private readonly timeoutMs = 10_000,
  ) {}

  decode(n: NetworkPdu): AccessMessage | null {
    if (n.ctl) return null;
    const l = n.lowerTransport;
    if (l.length < 1) return null;
    const akf = (l[0] >> 6) & 1;
    const aid = l[0] & 0x3f;
    if (!(l[0] & 0x80)) {
      if (!akf || aid !== this.c.aid) return null;
      const access = ccmDecrypt(this.c.keys.appKey, applicationNonce(0, n.seq, n.src, n.dst, n.ivIndex), l.subarray(1), 4);
      return access ? { src: n.src, dst: n.dst, seq: n.seq, newest: n.seq, ttl: n.ttl, access, segmented: false } : null;
    }
    if (l.length < 5) return null;
    const szmic = l[1] >> 7;
    const seqZero = ((l[1] & 0x7f) << 6) | (l[2] >> 2);
    const segO = ((l[2] & 0x03) << 3) | (l[3] >> 5);
    const segN = l[3] & 0x1f;
    if (segO > segN) return null;
    let first = (n.seq & ~0x1fff) | seqZero;
    if (first > n.seq) first -= 0x2000;
    const key = `${n.src}:${n.dst}:${first}`;
    this.expire();
    if (this.done.has(key)) return null;
    let p = this.pending.get(key);
    if (!p) {
      p = { parts: new Map(), segN, started: this.now(), newest: n.seq };
      this.pending.set(key, p);
    }
    if (p.segN !== segN) return null;
    p.parts.set(segO, l.subarray(4));
    p.newest = Math.max(p.newest, n.seq);
    if (p.parts.size < segN + 1) return null;
    this.pending.delete(key);
    this.done.set(key, this.now());
    if (!akf || aid !== this.c.aid) return null;
    const data = Buffer.concat([...Array(segN + 1).keys()].map((i) => p.parts.get(i) as Buffer));
    const access = ccmDecrypt(this.c.keys.appKey, applicationNonce(szmic, first, n.src, n.dst, n.ivIndex), data, szmic ? 8 : 4);
    return access ? { src: n.src, dst: n.dst, seq: first, newest: p.newest, ttl: n.ttl, access, segmented: true } : null;
  }

  private expire(): void {
    const limit = this.now() - this.timeoutMs;
    for (const [k, p] of this.pending) if (p.started < limit) this.pending.delete(k);
    for (const [k, t] of this.done) if (t < limit) this.done.delete(k);
  }
}

/** Splits an access payload into its opcode (1, 2 or 3 bytes) and parameters. */
export function splitOpcode(access: Buffer): { opcode: number; params: Buffer } | null {
  if (access.length < 1) return null;
  const b0 = access[0];
  const len = b0 >= 0xc0 ? 3 : b0 & 0x80 ? 2 : 1;
  if (b0 === 0x7f || access.length < len) return null;
  return { opcode: access.readUIntBE(0, len), params: access.subarray(len) };
}
