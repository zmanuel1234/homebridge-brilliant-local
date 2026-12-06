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
  /** Addresses never sent a command (companions): a second guard besides the accessories list. Read-only property reads (the sensor log's) may still go to them. */
  neverSend?: Iterable<number>;
  /** Timing of every command and every message heard, for the debug log. */
  trace?: (event: MeshTrace) => void;
}

/** What the debug log's timing lines are made from. */
export type MeshTrace =
  | {
      kind: 'attempt';
      target: number;
      /** "on", "off", "level 600", "read on/off", "read level". */
      what: string;
      attempt: number;
      attempts: number;
      /** Waiting behind earlier sends, then on the air (as long as the helper advertises it). */
      waitedMs: number;
      airMs: number;
      /** From going on the air to the switch's reply; null: no reply in time. */
      replyMs: number | null;
      /** What confirmed it: the switch's reply to the plugin, or its announcement to everyone. */
      via?: 'reply' | 'announcement';
      timeoutMs: number;
    }
  | { kind: 'heard'; src: number; dst: number; rssi: number | null; status: msg.Status | null; access: Buffer };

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

/**
 * A newer command of the same kind for the same light took over before this one was confirmed:
 * it stops retrying, since its retries would undo the newer change. Not a failure.
 */
export class SupersededError extends Error {
  constructor(readonly target: number) {
    super(`a newer command for switch ${target} took over`);
  }
}

/** What answers a set: the value asked for (from anyone), or the plugin's own transaction id. */
interface SetAnswer {
  /** "onoff" or "level": a newer set of the same kind supersedes this one. */
  kind: 'onoff' | 'level';
  /** An on/off set "off": it and a level set contradict each other, so each supersedes the other. */
  off?: boolean;
  tid: number;
  shows: (status: msg.Status) => boolean;
}

/** The newest set per light and kind: an older one still retrying gives way to it. */
interface Turn {
  superseded: boolean;
  cancel?: () => void;
  /** This set turns the light off (an on/off set "off"). */
  off: boolean;
}

/** A level status this close to the level asked for confirms it (0.5 %). */
const LEVEL_MATCH = 5;

interface Waiter {
  from: number;
  /** Whether this message answers the command. */
  /** `stale`: an older report of its kind, delivered late. */
  answers: (m: AccessMessage, opcode: number, params: Buffer, status: msg.Status | null, stale: boolean) => boolean;
  done: (m: AccessMessage) => void;
}

/**
 * Replay protection window, in network sequence numbers per source: relays deliver a source's
 * messages out of order, so a message up to this far behind the newest is taken once (its exact
 * number is remembered); anything older, or a number already taken, is refused.
 */
const REPLAY_WINDOW = 64;
const WINDOW_MASK = (1n << BigInt(REPLAY_WINDOW)) - 1n;

/** Per source: the newest network sequence number taken, and which of the 63 before it were too. */
interface ReplayWindow {
  iv: number;
  top: number;
  /** Bit d set: sequence number top - d was taken. */
  taken: bigint;
}

export class MeshClient extends EventEmitter<MeshClientEvents> {
  readonly address: number;
  private readonly ttl: number;
  private readonly replyTimeoutMs: number;
  private readonly attempts: number;
  private readonly decoder: AccessDecoder;
  /** Per source, the replay window (a sliding bitmap anchored at the newest sequence number). */
  private readonly windows = new Map<number, ReplayWindow>();
  /** Per source and message kind (opcode, and property for vendor reports), the newest taken: a late, older status of that kind changes nothing. */
  private readonly newestByKind = new Map<string, { iv: number; seq: number }>();
  private readonly replays = new Map<number, { ignored: number; reportedAt: number }>();
  private readonly waiters = new Set<Waiter>();
  private readonly neverSend: ReadonlySet<number>;
  private tid = Math.floor(Math.random() * 256);
  /** The read-compare-write-readback sequences of the settings page and the hourly reads, one at a time across modules. */
  private exclusiveTail: Promise<unknown> = Promise.resolve();
  private readonly turns = new Map<string, Turn>();
  private readonly trace?: (event: MeshTrace) => void;

  /** Runs `task` when no other exclusive task is running (a failure of an earlier one doesn't stop it). */
  exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.exclusiveTail.then(task, task);
    this.exclusiveTail = run.catch(() => undefined);
    return run;
  }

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
    this.trace = options.trace;
    this.radio.on('pdu', (pdu, rssi) => this.receive(pdu, rssi));
    // One listener per accessory: many accessories are normal, not a leak.
    this.setMaxListeners(0);
  }

  /** Turns a switch's output on or off; resolves with the state the switch reports. */
  async setOnOff(target: number, on: boolean): Promise<boolean> {
    const tid = this.nextTid();
    const reply = await this.request(target, msg.onOffSet(on, tid), msg.OP_ONOFF_STATUS, on ? 'on' : 'off', {
      kind: 'onoff',
      off: !on,
      tid,
      shows: (s) => s.kind === 'onoff' && s.on === on,
    });
    return this.expect(reply, 'onoff').on;
  }

  async getOnOff(target: number): Promise<boolean> {
    const reply = await this.request(target, msg.onOffGet(), msg.OP_ONOFF_STATUS, 'read on/off');
    return this.expect(reply, 'onoff').on;
  }

  /** Sets a light's brightness level (0–1000); resolves with the level the switch reports. */
  async setLevel(target: number, level: number): Promise<number> {
    const tid = this.nextTid();
    const reply = await this.request(target, msg.levelSet(level, tid), msg.OP_LEVEL_STATUS, `level ${level}`, {
      kind: 'level',
      tid,
      shows: (s) => s.kind === 'level' && Math.abs(s.level - level) <= LEVEL_MATCH,
    });
    return this.expect(reply, 'level').level;
  }

  async getLevel(target: number): Promise<number> {
    const reply = await this.request(target, msg.levelGet(), msg.OP_LEVEL_STATUS, 'read level');
    return this.expect(reply, 'level').level;
  }

  /**
   * Reads one of a switch's Brilliant properties (a motion threshold, say). Read-only: a get
   * changes nothing on the switch, so it's the one thing a companion may be sent. The reply must be for that property, so a motion report
   * arriving meanwhile isn't taken for it.
   */
  async getProperty(target: number, property: number, attempts?: number): Promise<number> {
    const hex = `0x${(property & 0xff).toString(16).padStart(2, '0')}`;
    const reply = await this.request(target, msg.propertyGet(property), msg.OP_BRILLIANT, `read property ${hex}`, undefined, (s) => s?.kind === 'property' && s.property === property, attempts, true);
    return this.expect(reply, 'property').value;
  }

  /**
   * Sets one of a switch's two motion thresholds and reads it back, sending again (up to `tries`
   * times) until the switch reports the value. These are the only properties that may ever be
   * written (`propertySet` refuses the rest and values outside 0–255). A companion may be sent
   * this: it changes a sensor setting, not the relay, which still never gets a command.
   */
  async setProperty(target: number, property: number, value: number, tries = 3): Promise<number> {
    const access = msg.propertySet(property, value);
    // One switch only: not a group, everyone, or the plugin itself.
    if (!Number.isInteger(target) || target < 1 || target > 0x7fff || target === this.address) throw new Error(`${target} is not a switch address`);
    const hex = `0x${(property & 0xff).toString(16).padStart(2, '0')}`;
    let seen: number | null = null;
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= tries; attempt++) {
      try {
        await this.transmit(target, access);
      } catch (err) {
        if (!(err instanceof RadioError)) throw err;
        lastError = err;
        await new Promise((r) => setTimeout(r, 200));
        continue;
      }
      // Give the switch a moment to take it before asking.
      await new Promise((r) => setTimeout(r, 300));
      try {
        seen = await this.getProperty(target, property, 2);
        if (seen === value) return seen;
      } catch (err) {
        if (!(err instanceof MeshTimeoutError)) throw err;
        lastError = err;
      }
    }
    if (seen !== null) throw new Error(`switch ${target} kept ${seen} for property ${hex} instead of ${value}`);
    throw lastError instanceof Error ? lastError : new MeshTimeoutError(target);
  }

  /** Commands sent and still waiting for their answer: anything optional (a log reading) waits for this to be 0. */
  get pending(): number {
    return this.waiters.size;
  }

  /**
   * Sends a message and waits for the target's answer, sending again (with a new sequence number,
   * the same transaction id) until it comes or the attempts run out.
   *
   * A read is answered by a status of its kind sent to the plugin. A set is answered by a status
   * showing the value asked for, whoever it's sent to (the switch's reply to the plugin, or the
   * announcement it sends everyone when it changes: whichever arrives first), or by a reply to the
   * plugin carrying this command's transaction id. A reply to an older command isn't its answer.
   * Only the newest set of each kind per light keeps going: a newer one supersedes it, so a stale
   * retry can't undo the newer change.
   */
  private async request(
    target: number,
    access: Buffer,
    replyOpcode: number,
    what: string,
    set?: SetAnswer,
    /** A read's reply must also pass this (a vendor reply says which property it is). */
    accept?: (status: msg.Status | null) => boolean,
    /** Fewer tries than usual, for optional reads that shouldn't hold the radio. */
    attempts?: number,
    /** A property get changes nothing on the switch, so a companion may be asked it (and nothing else). */
    propertyGet = false,
  ): Promise<AccessMessage> {
    if (this.neverSend.has(target) && !propertyGet) throw new RefusedTargetError(target);
    const answers: Waiter['answers'] = set
      ? (m, opcode, params, status, stale) =>
          opcode === replyOpcode &&
          // A late, older report showing the value proves nothing about now: only this command's own TID does.
          ((!stale && status !== null && set.shows(status)) || (m.dst === this.address && msg.statusTid(opcode, params) === set.tid))
      : (m, opcode, _params, status) => opcode === replyOpcode && m.dst === this.address && (!accept || accept(status));
    if (!set) return this.attemptAll(target, access, what, answers, undefined, attempts);
    const key = `${target}:${set.kind}`;
    const supersede = (t: Turn | undefined) => {
      if (!t) return;
      t.superseded = true;
      t.cancel?.();
    };
    supersede(this.turns.get(key));
    // On/off and level sets go together (Home sends On and Brightness at once), except when they
    // contradict: "off" and a level (which turns the light on) give way to each other.
    if (set.kind === 'level') {
      const onoff = this.turns.get(`${target}:onoff`);
      if (onoff?.off) supersede(onoff);
    } else if (set.off) {
      supersede(this.turns.get(`${target}:level`));
    }
    const turn: Turn = { superseded: false, off: set.off === true };
    this.turns.set(key, turn);
    try {
      return await this.attemptAll(target, access, what, answers, turn);
    } finally {
      if (this.turns.get(key) === turn) this.turns.delete(key);
    }
  }

  private async attemptAll(target: number, access: Buffer, what: string, answers: Waiter['answers'], turn?: Turn, attempts = this.attempts): Promise<AccessMessage> {
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (turn?.superseded) throw new SupersededError(target);
      // Listening starts before the send (a fast reply isn't missed); the reply timeout only once
      // the radio has actually sent it, since the helper sends one message at a time.
      const reply = this.waitFor(target, answers);
      if (turn) turn.cancel = reply.cancel;
      const asked = Date.now();
      let timing: { waitedMs: number; airMs: number };
      try {
        timing = await this.transmit(target, access);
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
      if (this.trace && (m || !turn?.superseded)) {
        const onAir = asked + timing.waitedMs;
        const replyMs = m ? Math.max(0, reply.arrivedAt() - onAir) : null;
        const via = m ? (m.dst === this.address ? 'reply' : 'announcement') : undefined;
        this.trace({ kind: 'attempt', target, what, attempt, attempts, ...timing, replyMs, via, timeoutMs: this.replyTimeoutMs });
      }
      if (m) return m;
      if (turn?.superseded) throw new SupersededError(target);
    }
    if (turn?.superseded) throw new SupersededError(target);
    throw lastError instanceof Error && !this.radio.isUp ? lastError : new MeshTimeoutError(target);
  }

  /** Sends a message's PDUs; resolves with how long the first waited and how long all were on the air. */
  private async transmit(target: number, access: Buffer): Promise<{ waitedMs: number; airMs: number }> {
    const upperLength = access.length + 4;
    const count = upperLength <= 15 ? 1 : Math.ceil(upperLength / 12);
    const first = this.seq.take(count);
    const pdus = encodeAccessMessage(this.creds, access, { seq: first, src: this.address, dst: target, ttl: this.ttl });
    const started = Date.now();
    let waitedMs: number | null = null;
    let airMs = 0;
    for (const pdu of pdus) {
      const before = Date.now();
      let t;
      try {
        t = await this.radio.send(pdu);
      } catch (err) {
        throw new RadioError((err as Error).message);
      }
      waitedMs ??= t ? t.waitedMs : 0;
      airMs += t ? t.airMs : Date.now() - before;
    }
    return { waitedMs: waitedMs ?? 0, airMs: pdus.length ? airMs : Date.now() - started };
  }

  /** Waits for a reply; the timeout runs from start(), so it can begin after the send. */
  private waitFor(
    from: number,
    answers: Waiter['answers'],
  ): { start: (timeoutMs: number) => Promise<AccessMessage | null>; cancel: () => void; arrivedAt: () => number } {
    let timer: NodeJS.Timeout | undefined;
    let arrived = 0;
    let settled: AccessMessage | null | undefined;
    let resolveStarted: ((m: AccessMessage | null) => void) | undefined;
    const finish = (m: AccessMessage | null) => {
      if (settled !== undefined) return;
      settled = m;
      if (m) arrived = Date.now();
      if (timer) clearTimeout(timer);
      this.waiters.delete(waiter);
      resolveStarted?.(m);
    };
    const waiter: Waiter = { from, answers, done: (m) => finish(m) };
    this.waiters.add(waiter);
    return {
      start: (timeoutMs) =>
        new Promise<AccessMessage | null>((resolve) => {
          if (settled !== undefined) return resolve(settled);
          resolveStarted = resolve;
          timer = setTimeout(() => finish(null), timeoutMs);
        }),
      cancel: () => finish(null),
      arrivedAt: () => arrived,
    };
  }

  private expect<K extends msg.Status['kind']>(m: AccessMessage, kind: K): Extract<msg.Status, { kind: K }> {
    const split = splitOpcode(m.access);
    const status = split ? msg.parseStatus(split.opcode, split.params) : null;
    if (!status || status.kind !== kind) throw new Error(`switch ${m.src} sent an unexpected reply`);
    return status as Extract<msg.Status, { kind: K }>;
  }

  /** 1–255: 0 is left out, as replies to reads may end in 0 where a set's reply carries its TID. */
  private nextTid(): number {
    this.tid = (this.tid % 255) + 1;
    return this.tid;
  }

  /** A PDU heard on the air. Exposed for tests. */
  receive(pdu: Buffer, rssi?: number): void {
    // A real signal strength is negative; 0 or 127 mean the adapter didn't give one.
    const signal = typeof rssi === 'number' && rssi < 0 && rssi >= -127 ? rssi : null;
    const n = decodeNetworkPdu(this.creds, pdu);
    if (!n || n.src === this.address) return;
    // Replay protection and duplicates, per network PDU, before anything is decoded or kept: each
    // (source, IV index, sequence number) is taken once, and only within the window.
    const verdict = this.admit(n.src, n.ivIndex, n.seq);
    if (verdict === 'duplicate') return; // a relayed copy of one already taken
    if (verdict === 'replay') {
      const r = this.replays.get(n.src) ?? { ignored: 0, reportedAt: -Infinity };
      r.ignored++;
      if (Date.now() - r.reportedAt >= 3_600_000) {
        r.reportedAt = Date.now();
        this.emit('replay', n.src, r.ignored);
      }
      this.replays.set(n.src, r);
      return;
    }
    const m = this.decoder.decode(n);
    if (!m) return;
    this.handle(m, signal, n.ivIndex);
  }

  /** The sliding-window check (as IPsec's): new, a duplicate, or a replay (too old). */
  private admit(src: number, iv: number, seq: number): 'new' | 'duplicate' | 'replay' {
    const w = this.windows.get(src);
    if (!w || iv > w.iv) {
      this.windows.set(src, { iv, top: seq, taken: 1n });
      return 'new';
    }
    if (iv < w.iv) return 'replay';
    const d = w.top - seq;
    if (d < 0) {
      const shift = -d;
      w.taken = shift >= REPLAY_WINDOW ? 1n : ((w.taken << BigInt(shift)) | 1n) & WINDOW_MASK;
      w.top = seq;
      return 'new';
    }
    if (d >= REPLAY_WINDOW) return 'replay';
    const bit = 1n << BigInt(d);
    if (w.taken & bit) return 'duplicate';
    w.taken |= bit;
    return 'new';
  }

  private handle(m: AccessMessage, rssi: number | null, ivIndex: number): void {
    this.emit('message', m);
    const split = splitOpcode(m.access);
    if (!split) return;
    const status = msg.parseStatus(split.opcode, split.params);
    // A status older than one of the same kind already taken from that source (a relay delivering
    // late) mustn't undo the newer state: it can still answer a command, but changes nothing.
    // Brilliant's vendor reports share one opcode across properties (motion, temperature...): each
    // property counts as its own kind.
    const kind = `${m.src}:${split.opcode}${status?.kind === 'property' ? `:${status.property}` : ''}`;
    const before = this.newestByKind.get(kind);
    const stale = !!before && ivIndex === before.iv && m.newest <= before.seq;
    if (!stale) this.newestByKind.set(kind, { iv: ivIndex, seq: m.newest });
    // Every command this message answers (a set's value can answer a set and a read alike).
    for (const w of [...this.waiters]) if (w.from === m.src && w.answers(m, split.opcode, split.params, status, stale)) w.done(m);
    this.trace?.({ kind: 'heard', src: m.src, dst: m.dst, rssi, status, access: m.access });
    if (!status || stale) return;
    if (status.kind === 'onoff') this.emit('onoff', m.src, status.on);
    else if (status.kind === 'level') this.emit('level', m.src, status.level);
    else if (status.property === msg.PROP_MOTION_DETECTED) this.emit('motion', m.src, status.value !== 0);
  }
}
