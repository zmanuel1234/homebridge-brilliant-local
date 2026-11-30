// A fake radio with simulated Brilliant switches behind it: they decrypt what the plugin sends
// with the mesh keys, act on it, and answer the way the real switches did on Nov 28 2026
// (OnOff Status with 2 extra bytes, Level Status with 3, the TID echoed).
import { EventEmitter } from 'node:events';
import { MeshCredentials, decodeNetworkPdu, encodeAccessMessage, splitOpcode, AccessDecoder } from '../../src/mesh/pdu.js';
import type { Radio, RadioEvents } from '../../src/mesh/radio.js';

export const SAMPLE_KEYS = {
  netKey: Buffer.from('7dd7364cd842ad18c17c2b820c84c3d6', 'hex'),
  appKey: Buffer.from('63964771734fbd76e3b40519d1d94a48', 'hex'),
  ivIndex: 0,
};

export interface SimSwitch {
  on: boolean;
  level: number;
  /** Messages to ignore before answering (lost on the air). */
  drop: number;
  /** Doesn't answer at all. */
  silent: boolean;
  /** Changes, but only its announcement to everyone is heard (its reply to the sender is lost). */
  announceOnly?: boolean;
  /** Brilliant properties it answers a get for (property id → value); others get no answer. */
  properties?: Record<number, number>;
  /** It doesn't take property sets (a set is received, nothing changes). */
  ignoreSets?: boolean | number[];
  received: Buffer[];
}

export class SimulatedMesh extends EventEmitter<RadioEvents> implements Radio {
  readonly creds = new MeshCredentials(SAMPLE_KEYS);
  readonly switches = new Map<number, SimSwitch>();
  readonly sent: Buffer[] = [];
  isUp = true;
  /** How long each send takes, like the helper advertising each PDU for 300 ms one at a time. */
  sendDelayMs = 0;
  private sending: Promise<void> = Promise.resolve();
  /** The next sequence number the simulated switches use (tests may set it, to replay old numbers). */
  switchSeq = 1000;
  private readonly decoder = new AccessDecoder(this.creds);

  addSwitch(address: number, state: Partial<SimSwitch> = {}): SimSwitch {
    const s: SimSwitch = { on: false, level: 500, drop: 0, silent: false, received: [], ...state };
    this.switches.set(address, s);
    return s;
  }

  send(pdu: Buffer): Promise<void> {
    if (!this.isUp) return Promise.reject(new Error('the radio helper is not connected'));
    if (this.sendDelayMs > 0) {
      // One at a time, like the real helper.
      const done = this.sending.then(() => new Promise<void>((r) => setTimeout(r, this.sendDelayMs))).then(() => this.deliver(pdu));
      this.sending = done;
      return done;
    }
    return this.deliver(pdu);
  }

  private deliver(pdu: Buffer): Promise<void> {
    this.sent.push(pdu);
    const n = decodeNetworkPdu(this.creds, pdu);
    const m = n && this.decoder.decode(n);
    const sw = m ? this.switches.get(m.dst) : undefined;
    if (m && sw) {
      sw.received.push(m.access);
      if (sw.drop > 0) sw.drop--;
      else if (!sw.silent) setImmediate(() => this.answer(m.dst, m.src, sw, m.access));
    }
    return Promise.resolve();
  }

  close(): void {
    this.isUp = false;
  }

  /** A switch sends an access message (as if heard on the air). */
  from(src: number, dst: number, access: Buffer, ttl = 4): Buffer {
    const [pdu] = encodeAccessMessage(this.creds, access, { seq: this.switchSeq++, src, dst, ttl });
    this.emit('pdu', pdu, -70);
    return pdu;
  }

  onOffStatus(sw: SimSwitch, tid: number): Buffer {
    return Buffer.from([0x82, 0x04, sw.on ? 1 : 0, 0x6b, 0x02, tid]);
  }

  levelStatus(sw: SimSwitch, tid: number): Buffer {
    const b = Buffer.from([0x82, 0x08, 0, 0, 0x04, 0x00, 0x29, tid]);
    b.writeUInt16LE(sw.level, 2);
    return b;
  }

  private answer(address: number, to: number, sw: SimSwitch, access: Buffer): void {
    const split = splitOpcode(access);
    if (!split) return;
    const p = split.params;
    switch (split.opcode) {
      case 0x8201:
        this.from(address, to, this.onOffStatus(sw, 0));
        break;
      case 0x8202:
        sw.on = p[0] === 1;
        this.from(address, sw.announceOnly ? 0xffff : to, this.onOffStatus(sw, p[1]));
        break;
      case 0x8205:
        this.from(address, to, this.levelStatus(sw, 0));
        break;
      case 0x8206:
        sw.level = p.readUInt16LE(0);
        this.from(address, sw.announceOnly ? 0xffff : to, this.levelStatus(sw, p[2]));
        break;
      case 0xc12008: {
        // 11 <property>: a get; the report is 13 <property> <value, 2 bytes LE> 00
        // 12 <property> <value, 2 bytes LE>: a set (a switch that ignores sets keeps `ignoreSets`)
        if (p[0] === 0x12 && sw.properties && !(sw.ignoreSets === true || (Array.isArray(sw.ignoreSets) && sw.ignoreSets.includes(p[1])))) sw.properties[p[1]] = p.readUInt16LE(2);
        const value = p[0] === 0x11 ? sw.properties?.[p[1]] : undefined;
        if (value !== undefined) {
          const b = Buffer.from([0xc1, 0x20, 0x08, 0x13, p[1], 0, 0, 0x00]);
          b.writeUInt16LE(value, 5);
          this.from(address, to, b);
        }
        break;
      }
      default:
        break;
    }
  }
}
