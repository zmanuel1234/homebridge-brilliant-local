// A log of each motion sensor's level, for tuning its sensitivity. Off unless the settings ask
// (mesh.logSensorLevels). It writes one CSV in the plugin's own folder in Homebridge's storage:
//
//   time,switch,address,event,level,low,high,signal,why
//
// - event: motion, cleared, on, off (what the switch announced about its light; a companion's on/off
//   isn't logged), level (a reading of its motion
//   level), limits (its thresholds for no motion and for motion, low and high, when first read or changed).
// - low, high: the thresholds last read, on every row, so a level is read against the limits in force.
// - why: for a level, what asked for it: "motion" (a reading right after the sensor reported
//   motion), "rest" (a regular one while nothing happens), "heard" (somebody else, a panel, asked
//   and the answer went by); for limits: "start", "motion", "hourly", "heard" or "changed".
// - A panel's own motion sensor has rows too, with "panel" as its address: its motion and cleared,
//   and, while the panel's motion level reporting is on, each level it pushes (why "pushed"), and a
//   "level" row with no level and why "stopped" when its level stops (reporting turned off, or the panel
//   went away), or why "connected" when the plugin connects to it (from then on its motion is logged).
// - A motion input (another sensor, a Ring one say) has rows too, with "input" as its address: its motion (why "home"
//   or "socket"), "cleared" if its sender says so, and a "connected" row when the log starts. No level, no thresholds. Nothing is asked of the panel for them; low and high are its thresholds as last read for
//   the Details tab.
//
// Readings are plain reads of switch properties: nothing is changed on a switch. They're
// optional work: one at a time, never while a command is waiting for its answer, and with few
// retries, so they don't get in the way of Home. The file shows when people move around the
// house, so it's private (0600), capped, and never part of the diagnostics report.
import type { Logging } from 'homebridge';
import { appendFileSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import type { MeshClient, MeshTrace } from './mesh/client.js';
import { PROP_MOTION_DETECTED, PROP_MOTION_HIGH_THRESHOLD, PROP_MOTION_LOW_THRESHOLD } from './mesh/messages.js';

/** The switch property that reads as the motion level (observed: values 5 to 17 while walking past). */
export const PROP_MOTION_LEVEL = 0x0b;

export const HEADER = 'time,switch,address,event,level,low,high,signal,why';

export interface Sensor {
  address: number;
  name: string;
  /** A companion switch (no light of its own): its on/off isn't the light's, so it isn't logged. */
  companion?: boolean;
}

export interface SensorLogOptions {
  file: string;
  sensors: Sensor[];
  /** The plugin's own mesh address: replies to it are ours, not a panel's. */
  plugin: number;
  client: Pick<MeshClient, 'getProperty' | 'pending'>;
  isUp: () => boolean;
  log: Logging;
  now?: () => number;
  maxBytes?: number;
  /** Between a sensor's readings while it reports motion. */
  readGapMs?: number;
  /** How long after "motion cleared" readings go on. */
  afterClearMs?: number;
  /** The longest a motion burst of readings lasts. */
  burstMaxMs?: number;
  /** Between a sensor's resting readings. */
  restEveryMs?: number;
  /** Between a sensor's threshold readings. */
  limitsEveryMs?: number;
  /** Tries per reading (the client's usual four would hold the radio for seconds). */
  attempts?: number;
  /** How often buffered rows are written to the file. */
  flushMs?: number;
  /** After starting: when the first threshold reading is (the first resting level is three times that), staggered per sensor. */
  firstReadMs?: number;
  /** The thresholds are also read elsewhere and handed over with noteLimits (the Sensors & tuning tab's reads): then this
   * log's own start-up and hourly reads wait for those, and only happen if none come (`limitsFallbackMs` after starting). */
  limitsFromElsewhere?: boolean;
  limitsFallbackMs?: number;
}

interface State {
  sensor: Sensor;
  low: number | null;
  high: number | null;
  /** When the thresholds were last read by the plugin. */
  limitsAt: number | null;
  burst: boolean;
  clearedAt: number | null;
  restDue: number;
  limitsDue: number;
  lastRssi: number | null;
  /** The last row of each heard kind, to merge a message repeated by the relays. */
  lastHeard: Map<string, { at: number; value: number }>;
}

const MERGE_MS = 2000;
/** How long a reading waits for a command in flight to finish, before it's skipped. */
const QUIET_WAIT_MS = 1500;
/** The thresholds are read at a motion only if they haven't been for this long. */
const LIMITS_FRESH_MS = 10 * 60_000;

/** Local time with milliseconds and the UTC offset: 2026-11-30T10:48:02.314-05:00. */
export function stamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  const off = -d.getTimezoneOffset();
  const sign = off < 0 ? '-' : '+';
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}` +
    `${sign}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`
  );
}

const csv = (v: string | number | null | undefined): string => {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export class SensorLog {
  private readonly states = new Map<number, State>();
  private readonly now: () => number;
  private readonly maxBytes: number;
  private readonly readGapMs: number;
  private readonly afterClearMs: number;
  private readonly burstMaxMs: number;
  private readonly restEveryMs: number;
  private readonly limitsEveryMs: number;
  private readonly attempts: number;
  private readonly flushMs: number;
  private buffer: string[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private tick: NodeJS.Timeout | null = null;
  private stopped = false;
  /** One reading at a time, across all sensors. */
  private chain: Promise<void> = Promise.resolve();
  private fileReady = false;

  constructor(private readonly o: SensorLogOptions) {
    this.now = o.now ?? Date.now;
    this.maxBytes = o.maxBytes ?? 5 * 1024 * 1024;
    this.readGapMs = o.readGapMs ?? 1000;
    this.afterClearMs = o.afterClearMs ?? 5000;
    this.burstMaxMs = o.burstMaxMs ?? 60_000;
    this.restEveryMs = o.restEveryMs ?? 5 * 60_000;
    this.limitsEveryMs = o.limitsEveryMs ?? 60 * 60_000;
    this.attempts = o.attempts ?? 2;
    this.flushMs = o.flushMs ?? 10_000;
    const t = this.now();
    const first = o.firstReadMs ?? 10_000;
    o.sensors.forEach((sensor, i) => {
      this.states.set(sensor.address, {
        sensor,
        low: null,
        high: null,
        limitsAt: null,
        burst: false,
        clearedAt: null,
        // Staggered, so the sensors aren't all read at once; later when another part reads them and hands them over.
        limitsDue: t + (o.limitsFromElsewhere ? (o.limitsFallbackMs ?? 120_000) : 0) + first + (i * first) / 3,
        restDue: t + 3 * first + (i * first) / 2,
        lastRssi: null,
        lastHeard: new Map(),
      });
    });
  }

  start(): void {
    if (this.tick || !this.states.size) return;
    this.tick = setInterval(() => this.schedule(), Math.min(10_000, this.restEveryMs));
    this.tick.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.tick) clearInterval(this.tick);
    this.tick = null;
    this.flush();
  }

  /** Fed every message the mesh client hears (the same events as the debug log). */
  onTrace(e: MeshTrace): void {
    if (this.stopped || e.kind !== 'heard') return;
    const st = this.states.get(e.src);
    if (!st) return;
    const ours = e.dst === this.o.plugin;
    if (ours && e.rssi !== null) st.lastRssi = e.rssi;
    const s = e.status;
    if (!s) return;
    if (s.kind === 'onoff') {
      // A reply to the plugin's own read is a state, not an event. A companion's on/off isn't the light's (it says
      // "on" now and then while the light is off), so only the switch with the light has these rows.
      if (!ours && !st.sensor.companion) this.heard(st, s.on ? 'on' : 'off', e.rssi);
    } else if (s.kind === 'property') {
      if (s.property === PROP_MOTION_DETECTED && !ours) {
        const detected = s.value !== 0;
        // A repeat of a message already taken (a relay's) changes nothing: it can't restart a burst or move its end.
        if (this.heard(st, detected ? 'motion' : 'cleared', e.rssi)) {
          if (detected) this.burst(st).catch(() => undefined);
          else st.clearedAt = this.now();
        }
      } else if (!ours && s.property === PROP_MOTION_LEVEL) {
        if (this.fresh(st, 'level', s.value)) this.row(st, 'level', { level: s.value, signal: e.rssi, why: 'heard' });
      } else if (!ours && (s.property === PROP_MOTION_LOW_THRESHOLD || s.property === PROP_MOTION_HIGH_THRESHOLD)) {
        if (this.fresh(st, `limit${s.property}`, s.value)) {
          if (s.property === PROP_MOTION_LOW_THRESHOLD) st.low = s.value;
          else st.high = s.value;
          this.row(st, 'limits', { signal: e.rssi, why: 'heard' });
        }
      }
    }
  }

  /** A message the sensor announced, merged with its own repeats. */
  private heard(st: State, event: 'motion' | 'cleared' | 'on' | 'off', rssi: number | null): boolean {
    if (!this.fresh(st, event, 1)) return false;
    // Motion then cleared then motion again is three messages, not repeats of one.
    if (event === 'motion') st.lastHeard.delete('cleared');
    if (event === 'cleared') st.lastHeard.delete('motion');
    this.row(st, event, { signal: rssi });
    return true;
  }

  /** False for the same kind of message again within MERGE_MS (the relays repeat each one). */
  private fresh(st: State, kind: string, value: number): boolean {
    const t = this.now();
    const before = st.lastHeard.get(kind);
    if (before && t - before.at < MERGE_MS && before.value === value) return false;
    st.lastHeard.set(kind, { at: t, value });
    return true;
  }

  /** A row for a motion input (another sensor, a Ring one say, passed on by Home or over the socket), with "input" as its
   * address: its motion (why "home" or "socket"), the end of it if the sender says so, and "connected" when the log starts
   * (from then on its motion is in the log). It has no level and no thresholds. */
  inputRow(name: string, event: 'motion' | 'cleared' | 'connected', why: string): void {
    if (this.stopped) return;
    const row = event === 'connected' ? ['level', 'connected'] : [event, why];
    this.push([stamp(this.now()), name, 'input', row[0], '', '', '', '', row[1]].map(csv).join(','));
  }

  /** A row for a panel's own motion sensor: what the panel pushed (nothing is read for it). `low`/`high`: its thresholds, if known. */
  panelRow(name: string, event: 'motion' | 'cleared' | 'level' | 'stopped' | 'connected', level: number | null, low: number | null, high: number | null): void {
    if (this.stopped) return;
    // A stop, and the moment the panel connected (from then on its motion is in the log), are level rows with no level,
    // so older reports (which skip a level that isn't a number) read them harmlessly.
    const row = event === 'stopped' || event === 'connected' ? ['level', '', event] : [event, level ?? '', event === 'level' ? 'pushed' : ''];
    this.push([stamp(this.now()), name, 'panel', row[0], row[1], low ?? '', high ?? '', '', row[2]].map(csv).join(','));
  }

  private row(st: State, event: string, f: { level?: number | null; signal?: number | null; why?: string }): void {
    if (this.stopped) return;
    this.push([stamp(this.now()), st.sensor.name, st.sensor.address, event, f.level ?? '', st.low ?? '', st.high ?? '', f.signal ?? '', f.why ?? ''].map(csv).join(','));
  }

  private push(line: string): void {
    this.buffer.push(line);
    if (this.buffer.length >= 50) this.flush();
    else this.flushTimer ??= setTimeout(() => this.flush(), this.flushMs);
    this.flushTimer?.unref?.();
  }

  // ------------------------------------------------------------------ readings

  /** Readings whose time has come: resting levels and thresholds. */
  private schedule(): void {
    if (this.stopped || !this.o.isUp()) return;
    const t = this.now();
    for (const st of this.states.values()) {
      if (st.limitsDue <= t) {
        st.limitsDue = t + this.limitsEveryMs;
        this.readLimits(st, st.low === null ? 'start' : 'hourly').catch(() => undefined);
      }
      if (st.restDue <= t) {
        // Not while motion is being read: that isn't the level at rest. Try again shortly.
        const busy = st.burst || (st.clearedAt !== null && t - st.clearedAt <= this.afterClearMs);
        st.restDue = t + (busy ? Math.min(10_000, this.restEveryMs) : this.restEveryMs);
        if (!busy) this.readLevel(st, 'rest').catch(() => undefined);
      }
    }
  }

  /** After a sensor reports motion: its limits once, then its level about every second until a few seconds after it clears. */
  private async burst(st: State): Promise<void> {
    st.clearedAt = null;
    if (st.burst || this.stopped) return;
    st.burst = true;
    const started = this.now();
    try {
      // The limits only change when you change them in the app: read them at a motion if they haven't been for a while.
      if (st.limitsAt === null || started - st.limitsAt > LIMITS_FRESH_MS) await this.readLimits(st, 'motion');
      while (!this.stopped && this.o.isUp()) {
        const t = this.now();
        if (t - started > this.burstMaxMs) break;
        if (st.clearedAt !== null && t - st.clearedAt > this.afterClearMs) break;
        await this.readLevel(st, 'motion');
        await new Promise((r) => {
          const timer = setTimeout(r, this.readGapMs);
          timer.unref?.();
        });
      }
    } finally {
      st.burst = false;
    }
  }

  private async readLevel(st: State, why: string): Promise<void> {
    const value = await this.read(st, PROP_MOTION_LEVEL);
    if (value !== null) this.row(st, 'level', { level: value, signal: st.lastRssi, why });
  }

  /** Thresholds read elsewhere (the Sensors & tuning tab's reads): taken as this log's own reading, so they aren't read twice. */
  noteLimits(address: number, low: number, high: number): void {
    const st = this.states.get(address);
    if (!st || this.stopped) return;
    this.takeLimits(st, low, high, st.low === null ? 'start' : 'hourly');
    st.limitsDue = this.now() + this.limitsEveryMs;
  }

  private takeLimits(st: State, low: number, high: number, why: string): void {
    st.limitsAt = this.now();
    const changed = st.low !== low || st.high !== high;
    const first = st.low === null;
    st.low = low;
    st.high = high;
    // Written when first read or changed; a reading that finds the same limits again isn't news.
    if (changed) this.row(st, 'limits', { signal: st.lastRssi, why: first ? why : 'changed' });
  }

  private async readLimits(st: State, why: string): Promise<void> {
    const low = await this.read(st, PROP_MOTION_LOW_THRESHOLD);
    const high = await this.read(st, PROP_MOTION_HIGH_THRESHOLD);
    if (low === null || high === null) return;
    this.takeLimits(st, low, high, why);
  }

  /** One property read, queued behind the others and skipped while a command is waiting. Null: no value. */
  private read(st: State, property: number): Promise<number | null> {
    const run = async (): Promise<number | null> => {
      // Home's commands first: wait a moment for the radio to be free, else skip this reading.
      for (let waited = 0; this.o.client.pending > 0 && waited < QUIET_WAIT_MS && !this.stopped; waited += 25) {
        await new Promise((r) => {
          const timer = setTimeout(r, 25);
          timer.unref?.();
        });
      }
      if (this.stopped || !this.o.isUp() || this.o.client.pending > 0) return null;
      try {
        return await this.o.client.getProperty(st.sensor.address, property, this.attempts);
      } catch (err) {
        this.o.log.debug(`[${st.sensor.name}] Sensor log: reading property 0x${property.toString(16)} failed: ${(err as Error).message}.`);
        return null;
      }
    };
    const result = this.chain.then(run, run);
    this.chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  // ------------------------------------------------------------------ the file

  /** Writes the buffered rows. Capped: past maxBytes the file becomes the one older copy (.1). */
  flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (!this.buffer.length) return;
    const text = this.buffer.join('\n') + '\n';
    const bytes = Buffer.byteLength(text);
    this.buffer = [];
    try {
      const file = this.o.file;
      if (!this.fileReady) {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        this.fileReady = true;
      }
      let size = -1;
      try {
        size = statSync(file).size;
      } catch {
        // not there yet
      }
      if (size >= 0 && size + bytes > this.maxBytes) {
        renameSync(file, `${file}.1`);
        size = -1;
      }
      if (size <= 0) writeFileSync(file, `${HEADER}\n`, { mode: 0o600 });
      appendFileSync(file, text, { mode: 0o600 });
    } catch (err) {
      this.o.log.warn(`Mesh: couldn't write the sensor level log (${(err as Error).message}); logging stops until Homebridge restarts.`);
      this.stopped = true;
    }
  }
}
