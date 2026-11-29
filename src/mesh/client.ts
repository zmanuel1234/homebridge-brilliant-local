// Sends commands to Brilliant switches and turns everything heard on the mesh into state:
// replies to the plugin, but also the switches' replies to the panels and their motion
// broadcasts, so changes made at the wall, on a panel or in Brilliant's app show up at once.
import { EventEmitter } from 'node:events';

import * as msg from './messages.js';
import { AccessDecoder, decodeNetworkPdu, encodeAccessMessage, splitOpcode, type AccessMessage, type MeshCredentials } from './pdu.js';
import type { Radio } from './radio.js';
import type { SequenceSource } from './sequence.js';

export interface MeshClientEvents {
  /** A switch reported its on/off state (to anyone). */
  onoff: [address: number, on: boolean];
  /** A switch reported its brightness level, 0–1000 (to anyone). */
  level: [address: number, level: number];
  /** A switch reported motion, or the end of it. */
  motion: [address: number, detected: boolean];
  /** Every access message read, for debugging. */
  message: [message: AccessMessage];
  /** Messages from a source older than one already heard from it (replays): ignored. Reported at
   * the first, then at most hourly while they continue, with the number ignored so far. */
  replay: [address: number, ignored: number];
}

export interface MeshClientOptions {
  /** The plugin's own unicast address on the mesh. */
  address: number;
  ttl?: number;
  /** How long to wait for a switch's reply before sending again. */
  replyTimeoutMs?: number;
  /** How many times a command is sent before giving up. */
  attempts?: number;
  /** Addresses never sent anything (companions): a second guard besides the accessories list. */
  neverSend?: Iterable<number>;
}

/** A command for an address the plugin must never send to (a companion). */
export class RefusedTargetError extends Error {
  constructor(readonly target: number) {
    super(`switch ${target} is a companion: never sent a command`);
  }
}

/** The radio (helper) couldn't send. */
export class RadioError extends Error {}

export class MeshTimeoutError extends Error {
  constructor(readonly target: number) {
    super(`switch ${target} didn't answer`);
  }
}

interface Waiter {
  from: number;
  opcode: number;
  done: (m: AccessMessage) => void;
}

/** How many sequence numbers per source are remembered to drop relayed duplicates. */
const SEEN_PER_SOURCE = 64;

export class MeshClient extends EventEmitter<MeshClientEvents> {
  readonly address: number;
  private readonly ttl: number;
  private readonly replyTimeoutMs: number;
  private readonly attempts: number;
  private readonly decoder: AccessDecoder;
  private readonly seen = new Map<number, number[]>();
  /** Per source, the newest message heard (IV index, then sequence number): anything not newer is a replay. */
  private readonly newest = new Map<number, { iv: number; seq: number }>();
  private readonly replays = new Map<number, { ignored: number; reportedAt: number }>();
  private readonly waiters = new Set<Waiter>();
  private readonly neverSend: ReadonlySet<number>;
  private tid = Math.floor(Math.random() * 256);

  constructor(
    private readonly creds: MeshCredentials,
    private readonly radio: Radio,
    private readonly seq: SequenceSource,
    options: MeshClientOptions,
  ) {
    super();
    this.address = options.address;
    this.ttl = options.ttl ?? 7;
    this.replyTimeoutMs = options.replyTimeoutMs ?? 1500;
    this.attempts = options.attempts ?? 4;
    this.neverSend = new Set(options.neverSend ?? []);
    this.decoder = new AccessDecoder(creds);
    this.radio.on('pdu', (pdu) => this.receive(pdu));
    // One listener per accessory: many accessories are normal, not a leak.
    this.setMaxListeners(0);
  }

  /** Turns a switch's output on or off; resolves with the state the switch reports. */
  async setOnOff(target: number, on: boolean): Promise<boolean> {
    const reply = await this.request(target, msg.onOffSet(on, this.nextTid()), msg.OP_ONOFF_STATUS);
    return this.expect(reply, 'onoff').on;
  }

  async getOnOff(target: number): Promise<boolean> {
    const reply = await this.request(target, msg.onOffGet(), msg.OP_ONOFF_STATUS);
    return this.expect(reply, 'onoff').on;
  }

  /** Sets a light's brightness level (0–1000); resolves with the level the switch reports. */
  async setLevel(target: number, level: number): Promise<number> {
    const reply = await this.request(target, msg.levelSet(level, this.nextTid()), msg.OP_LEVEL_STATUS);
    return this.expect(reply, 'level').level;
  }

  async getLevel(target: number): Promise<number> {
    const reply = await this.request(target, msg.levelGet(), msg.OP_LEVEL_STATUS);
    return this.expect(reply, 'level').level;
  }

  /**
   * Sends a message and waits for the given reply from the target, sending again (with a new
   * sequence number, the same transaction id) until it comes or the attempts run out.
   */
  private async request(target: number, access: Buffer, replyOpcode: number): Promise<AccessMessage> {
    if (this.neverSend.has(target)) throw new RefusedTargetError(target);
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= this.attempts; attempt++) {
      // Listening starts before the send (a fast reply isn't missed); the reply timeout only once
      // the radio has actually sent it, since the helper sends one message at a time.
      const reply = this.waitFor(target, replyOpcode);
      try {
        await this.transmit(target, access);
      } catch (err) {
        reply.cancel();
        // Not a radio problem (the sequence file can't be written, say): retrying won't help.
        if (!(err instanceof RadioError)) throw err;
        lastError = err;
        // The radio itself failed: retrying at once rarely helps, but a short pause can.
        await new Promise((r) => setTimeout(r, 200));
        continue;
      }
      const m = await reply.start(this.replyTimeoutMs);
      if (m) return m;
    }
    throw lastError instanceof Error && !this.radio.isUp ? lastError : new MeshTimeoutError(target);
  }

  private async transmit(target: number, access: Buffer): Promise<void> {
    const upperLength = access.length + 4;
    const count = upperLength <= 15 ? 1 : Math.ceil(upperLength / 12);
    const first = this.seq.take(count);
    const pdus = encodeAccessMessage(this.creds, access, { seq: first, src: this.address, dst: target, ttl: this.ttl });
    for (const pdu of pdus) {
      try {
        await this.radio.send(pdu);
      } catch (err) {
        throw new RadioError((err as Error).message);
      }
    }
  }

  /** Waits for a reply; the timeout runs from start(), so it can begin after the send. */
  private waitFor(from: number, opcode: number): { start: (timeoutMs: number) => Promise<AccessMessage | null>; cancel: () => void } {
    let timer: NodeJS.Timeout | undefined;
    let settled: AccessMessage | null | undefined;
    let resolveStarted: ((m: AccessMessage | null) => void) | undefined;
    const finish = (m: AccessMessage | null) => {
      if (settled !== undefined) return;
      settled = m;
      if (timer) clearTimeout(timer);
      this.waiters.delete(waiter);
      resolveStarted?.(m);
    };
    const waiter: Waiter = { from, opcode, done: (m) => finish(m) };
    this.waiters.add(waiter);
    return {
      start: (timeoutMs) =>
        new Promise<AccessMessage | null>((resolve) => {
          if (settled !== undefined) return resolve(settled);
          resolveStarted = resolve;
          timer = setTimeout(() => finish(null), timeoutMs);
        }),
      cancel: () => finish(null),
    };
  }

  private expect<K extends msg.Status['kind']>(m: AccessMessage, kind: K): Extract<msg.Status, { kind: K }> {
    const split = splitOpcode(m.access);
    const status = split ? msg.parseStatus(split.opcode, split.params) : null;
    if (!status || status.kind !== kind) throw new Error(`switch ${m.src} sent an unexpected reply`);
    return status as Extract<msg.Status, { kind: K }>;
  }

  private nextTid(): number {
    this.tid = (this.tid + 1) & 0xff;
    return this.tid;
  }

  /** A PDU heard on the air. Exposed for tests. */
  receive(pdu: Buffer): void {
    const n = decodeNetworkPdu(this.creds, pdu);
    if (!n || n.src === this.address) return;
    // Relays repeat messages; keep only the first copy of each (source, sequence number).
    const seen = this.seen.get(n.src) ?? [];
    if (seen.includes(n.seq)) return;
    seen.push(n.seq);
    if (seen.length > SEEN_PER_SOURCE) seen.shift();
    this.seen.set(n.src, seen);
    const m = this.decoder.decode(n);
    if (!m) return;
    // Replay protection (as the mesh specification's): a message must be newer than the last one
    // from its source, so a recorded "motion" or "on" played back later is ignored. A segmented
    // message counts by its newest segment (one resent after a later message is still new).
    const last = this.newest.get(m.src);
    if (last && (n.ivIndex < last.iv || (n.ivIndex === last.iv && m.newest <= last.seq))) {
      const r = this.replays.get(m.src) ?? { ignored: 0, reportedAt: -Infinity };
      r.ignored++;
      if (Date.now() - r.reportedAt >= 3_600_000) {
        r.reportedAt = Date.now();
        this.emit('replay', m.src, r.ignored);
      }
      this.replays.set(m.src, r);
      return;
    }
    this.newest.set(m.src, { iv: n.ivIndex, seq: m.newest });
    this.handle(m);
  }

  private handle(m: AccessMessage): void {
    this.emit('message', m);
    const split = splitOpcode(m.access);
    if (!split) return;
    if (m.dst === this.address) {
      for (const w of this.waiters) {
        if (w.from === m.src && w.opcode === split.opcode) {
          w.done(m);
          break;
        }
      }
    }
    const status = msg.parseStatus(split.opcode, split.params);
    if (!status) return;
    if (status.kind === 'onoff') this.emit('onoff', m.src, status.on);
    else if (status.kind === 'level') this.emit('level', m.src, status.level);
    else if (status.property === msg.PROP_MOTION_DETECTED) this.emit('motion', m.src, status.value !== 0);
  }
}
