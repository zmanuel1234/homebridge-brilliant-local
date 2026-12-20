// The motion thresholds of the sensors, for the settings page's Sensors tab: the plugin reads
// each sensor's two thresholds ("no motion", the lower, and "motion", the upper), shows them to the page through a small file, and
// changes them when the page asks.
//
// The settings page's server runs apart from the plugin and shares only Homebridge's storage
// folder with it, so they talk through two files in the plugin's own folder there:
//
//   sensor-limits.json   the plugin writes it: each sensor's thresholds, the ones before the last
//                        change (for "undo") and the answer to the latest request
//   limits-request.json  the page writes it, the plugin takes it (and deletes it): "read",
//                        "set" or "undo"; a request older than a minute is dropped, so one the
//                        plugin wasn't there to answer can't be applied hours later
//
// Only the two thresholds are ever written (the mesh client refuses everything else), within
// 0–255 and the one for no motion below the one for motion; a change is read back from the switch, and put back if it didn't take.
import type { Logging } from 'homebridge';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { MeshClient } from './mesh/client.js';
import { RANGES } from './ranges.js';
import { PROP_MOTION_HIGH_THRESHOLD, PROP_MOTION_LOW_THRESHOLD } from './mesh/messages.js';

export const LIMITS_FOLDER = 'brilliant-local';
export const STATE_FILE = 'sensor-limits.json';
export const REQUEST_FILE = 'limits-request.json';
export const MIN_LIMIT = RANGES.motionThreshold.min;
export const MAX_LIMIT = RANGES.motionThreshold.max;
/**
 * Takes the request file the page left: moved aside first (one atomic step), then read and removed,
 * so a request the page writes a moment later is a new file that is never lost. Returns its text, or
 * null (none, or not a small plain file, in which case it is removed). The moved file is opened
 * without following a link and checked on the open handle.
 */
export function takeRequestText(file: string): string | null {
  const claimed = `${file}.taking`;
  try {
    renameSync(file, claimed);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      try {
        rmSync(file, { force: true }); // something that can't be moved plainly
      } catch {
        // leave it
      }
    }
    return null;
  }
  try {
    let fd: number;
    try {
      fd = openSync(claimed, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      return null; // a link or something else that can't be opened plainly
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > 4096) return null;
      const buf = Buffer.alloc(st.size);
      let n = 0;
      while (n < st.size) {
        const got = readSync(fd, buf, n, st.size - n, n);
        if (got === 0) break;
        n += got;
      }
      return buf.subarray(0, n).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } finally {
    try {
      rmSync(claimed, { recursive: true, force: true });
    } catch {
      // leave it: the next request moves over it
    }
  }
}

/** How old a request may be when the plugin takes it. */
export const REQUEST_MAX_AGE_MS = 60_000;

export interface Limits {
  low: number;
  high: number;
}

export interface LimitsEntry {
  address: number;
  name: string;
  companion: boolean;
  /** The thresholds last read from the switch; null until the first reading. */
  low: number | null;
  high: number | null;
  /** When they were read (ISO). */
  read: string | null;
  /** Why the last reading failed. */
  error?: string;
  /** The thresholds before the last change, for undo. */
  previous?: Limits & { at: string };
}

export interface LimitsState {
  updated: string;
  sensors: LimitsEntry[];
  /** The answer to the latest request. */
  result?: { id: string; ok: boolean; message: string; at: string };
}

export type LimitsRequest =
  | { id: string; at: number; action: 'read' }
  | { id: string; at: number; action: 'set'; address: number; low: number; high: number }
  /** `expect` is the "previous" thresholds the page showed: an undo only goes ahead if they're still the ones to go back to. */
  | { id: string; at: number; action: 'undo'; address: number; expect: Limits };

/** What's wrong with these thresholds, or null. */
export function limitsProblem(low: unknown, high: unknown): string | null {
  const whole = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
  if (!whole(low) || !whole(high)) return 'The thresholds must be whole numbers.';
  if (low < MIN_LIMIT || high > MAX_LIMIT || high < MIN_LIMIT || low > MAX_LIMIT) return `The thresholds must be from ${MIN_LIMIT} to ${MAX_LIMIT}.`;
  if (low >= high) return 'The threshold for no motion must be below the threshold for motion.';
  return null;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const isAddress = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 0x7fff;

/** A request as the page wrote it, checked; null when it's not valid or too old (or from the future). */
export function parseRequest(text: string, now: number): LimitsRequest | null {
  let r: unknown;
  try {
    r = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof r !== 'object' || r === null) return null;
  const o = r as Record<string, unknown>;
  if (typeof o.id !== 'string' || !ID.test(o.id)) return null;
  if (typeof o.at !== 'number' || !Number.isFinite(o.at) || now - o.at > REQUEST_MAX_AGE_MS || o.at - now > 5000) return null;
  if (o.action === 'read') return { id: o.id, at: o.at, action: 'read' };
  if (o.action === 'undo') {
    const e = o.expect as Partial<Limits> | null | undefined;
    if (!isAddress(o.address) || !e || typeof e !== 'object' || limitsProblem(e.low, e.high)) return null;
    return { id: o.id, at: o.at, action: 'undo', address: o.address, expect: { low: e.low as number, high: e.high as number } };
  }
  if (o.action === 'set') {
    if (!isAddress(o.address) || limitsProblem(o.low, o.high)) return null;
    return { id: o.id, at: o.at, action: 'set', address: o.address, low: o.low as number, high: o.high as number };
  }
  return null;
}

/** Writes a file privately and whole (a reader never sees half of it). */
/**
 * Leaves a request for the plugin, one at a time: it fails if an earlier request is still waiting
 * (less than a minute old, or `replaceable()`); an older one is replaced. The file appears whole or
 * not at all, and two pages can't both win.
 */
export function postRequest(file: string, text: string, replaceable?: () => boolean): void {
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    try {
      linkSync(tmp, file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      let waiting = true;
      try {
        waiting = Date.now() - statSync(file).mtimeMs < REQUEST_MAX_AGE_MS && !replaceable?.();
      } catch {
        waiting = false; // gone since
      }
      if (waiting) throw new Error('Another request is still waiting for the plugin: try again in a moment.', { cause: err });
      renameSync(tmp, file);
    }
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // already moved
    }
  }
}

export function writePrivate(file: string, text: string): void {
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
  } catch (err) {
    try {
      unlinkSync(tmp); // no half-written copy left behind
    } catch {
      // not there
    }
    throw err;
  }
}

export interface LimitsSensor {
  address: number;
  name: string;
  companion: boolean;
  /** Its name in the Brilliant app (from the keys file), if known. */
  brilliant?: string | null;
  /** A companion: the address of the switch with the light it controls (null: not known). */
  lightSwitch?: number | null;
}

export interface SensorLimitsOptions {
  /** The plugin's folder in Homebridge's storage. */
  dir: string;
  sensors: LimitsSensor[];
  client: Pick<MeshClient, 'getProperty' | 'setProperty'> & Partial<Pick<MeshClient, 'exclusive'>>;
  isUp: () => boolean;
  log: Pick<Logging, 'info' | 'warn' | 'debug'>;
  /** How often the request file is looked for (default 2 s). */
  pollMs?: number;
  /** How long after the radio comes up the thresholds are first read (default 15 s). */
  startDelayMs?: number;
  /** Companions that follow a switch's thresholds: the switch with the light (the golden source) and the companions to match to it. */
  mirror?: { source: number; followers: number[] }[];
  /** After a change went through on the switch: also change the panels' copy; returns what happened (never throws). */
  copies?: (address: number, low: number, high: number) => Promise<{ ok: boolean; message: string }>;
  /** Every threshold reading, as it comes (the level log takes them instead of reading them again). */
  onRead?: (address: number, low: number, high: number) => void;
  now?: () => number;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class SensorLimits {
  private readonly stateFile: string;
  private readonly requestFile: string;
  private readonly state: LimitsState;
  private timer: NodeJS.Timeout | undefined;
  private startTimer: NodeJS.Timeout | undefined;
  private chain: Promise<void> = Promise.resolve();
  /** Tasks queued or running: a new request is only taken when this is 0, so the page's answer is for the latest thing it asked. */
  private queued = 0;
  private stopped = false;

  constructor(private readonly o: SensorLimitsOptions) {
    this.stateFile = join(o.dir, STATE_FILE);
    this.requestFile = join(o.dir, REQUEST_FILE);
    this.state = this.load();
  }

  private now(): number {
    return this.o.now ? this.o.now() : Date.now();
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  /** What the last run left, kept for the switches still there: their thresholds (as of when they were read) and the undo values. */
  private load(): LimitsState {
    const number = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);
    const before = new Map<number, Record<string, unknown>>();
    try {
      const old = JSON.parse(readFileSync(this.stateFile, 'utf8')) as { sensors?: unknown };
      if (old && typeof old === 'object' && Array.isArray(old.sensors)) {
        for (const e of old.sensors as unknown[]) {
          if (e && typeof e === 'object' && typeof (e as { address?: unknown }).address === 'number') before.set((e as { address: number }).address, e as Record<string, unknown>);
        }
      }
    } catch {
      // none yet, or unreadable: start empty
    }
    return {
      updated: this.iso(),
      sensors: this.o.sensors.map((s) => {
        const e = before.get(s.address);
        const entry: LimitsEntry = {
          address: s.address,
          name: s.name,
          companion: s.companion,
          low: number(e?.low),
          high: number(e?.high),
          read: typeof e?.read === 'string' ? e.read : null,
        };
        const p = e?.previous as Partial<Limits & { at: string }> | null | undefined;
        if (p && typeof p === 'object' && number(p.low) !== null && number(p.high) !== null && typeof p.at === 'string' && !limitsProblem(p.low, p.high)) entry.previous = { low: p.low as number, high: p.high as number, at: p.at };
        return entry;
      }),
    };
  }

  private save(): void {
    if (this.stopped) return;
    this.state.updated = this.iso();
    try {
      writePrivate(this.stateFile, JSON.stringify(this.state, null, 2) + '\n');
    } catch (err) {
      this.o.log.warn(`Mesh: couldn't write ${this.stateFile}: ${(err as Error).message}.`);
    }
  }

  start(): void {
    this.timer = setInterval(() => {
      try {
        this.check();
      } catch (err) {
        this.o.log.debug(`Mesh: checking the settings page's request failed: ${(err as Error).message}`);
      }
    }, this.o.pollMs ?? 2000);
    this.timer.unref();
  }

  /** The hourly quiet read (the platform calls it, one module after another): follows changes made in the Brilliant app. */
  async refresh(): Promise<void> {
    if (this.stopped || this.queued > 0 || !this.o.isUp()) return;
    await this.run(async () => {
      await this.readAll(true);
      await this.matchCompanions();
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.startTimer) clearTimeout(this.startTimer);
  }

  /** The radio is up: read every sensor's thresholds once, after the first poll has gone by. */
  onRadioUp(): void {
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startTimer = setTimeout(
      () =>
        void this.run(async () => {
          await this.readAll();
          await this.matchCompanions();
        }),
      this.o.startDelayMs ?? 15_000,
    );
    this.startTimer.unref();
  }

  /** Runs one thing at a time. */
  private run(task: () => Promise<void>): Promise<void> {
    this.queued++;
    this.chain = this.chain
      .then(() => (this.o.client.exclusive ? this.o.client.exclusive(task) : task()))
      .catch((err) => this.o.log.debug(`Mesh: sensor thresholds: ${(err as Error).message}`))
      .finally(() => void this.queued--);
    return this.chain;
  }

  /** Takes the page's request, if there is one and nothing else is being done. */
  private check(): void {
    if (this.stopped || this.queued > 0) return;
    // A plain small file the plugin's user wrote: not a link, a pipe or something huge.
    const text = takeRequestText(this.requestFile);
    if (text === null) return;
    const req = parseRequest(text, this.now());
    if (!req) {
      this.o.log.debug('Mesh: dropped an old or invalid request for the sensor thresholds.');
      // Said to the page when it can tell which request it was (it asked within the minute).
      try {
        const id = (JSON.parse(text) as { id?: unknown }).id;
        if (typeof id === 'string' && ID.test(id)) {
          this.state.result = { id, ok: false, message: 'That request was too old or not valid, so it was dropped.', at: this.iso() };
          this.save();
        }
      } catch {
        // not even JSON
      }
      return;
    }
    void this.run(() => this.handle(req));
  }

  private async handle(req: LimitsRequest): Promise<void> {
    let result: { ok: boolean; message: string };
    if (this.now() - req.at > REQUEST_MAX_AGE_MS) {
      result = { ok: false, message: 'That request waited too long, so it was dropped. Try again.' };
    } else if (!this.o.isUp()) {
      result = { ok: false, message: "The Bluetooth radio service isn't connected, so nothing was read or changed." };
    } else {
      try {
        if (req.action === 'read') {
          const { failed, skipped } = await this.readAll();
          const total = this.state.sensors.length;
          result = skipped
            ? { ok: false, message: `The radio went away: ${skipped} of ${total} sensors weren't read.` }
            : failed
              ? { ok: false, message: `${failed} of ${total} sensors didn't answer.` }
              : { ok: true, message: 'Read the thresholds from every sensor.' };
        } else {
          result = await this.change(req);
        }
      } catch (err) {
        result = { ok: false, message: `That didn't work: ${(err as Error).message}` };
      }
    }
    // The page's own message goes away on the next redraw: a refused or failed change is kept in the log too.
    if (!result.ok && req.action !== 'read') this.o.log.warn(`Settings page: ${result.message}`);
    this.state.result = { id: req.id, ...result, at: this.iso() };
    this.save();
  }

  private async readLimits(address: number, attempts: number): Promise<Limits> {
    const low = await this.o.client.getProperty(address, PROP_MOTION_LOW_THRESHOLD, attempts);
    const high = await this.o.client.getProperty(address, PROP_MOTION_HIGH_THRESHOLD, attempts);
    try {
      this.o.onRead?.(address, low, high);
    } catch {
      // the level log's trouble is never the thresholds'
    }
    return { low, high };
  }

  /** `quiet`: the hourly read, which says (once) when a sensor's thresholds are not what they were. */
  private async readAll(quiet = false): Promise<{ failed: number; skipped: number }> {
    let failed = 0;
    let skipped = 0;
    for (const entry of this.state.sensors) {
      if (this.stopped || !this.o.isUp()) {
        skipped++;
        continue;
      }
      try {
        const { low, high } = await this.readLimits(entry.address, 3);
        if (quiet && entry.read && (entry.low !== low || entry.high !== high)) {
          this.o.log.info(`Mesh: "${entry.name}" (${entry.address}) now has motion thresholds ${low}/${high} (they were ${entry.low}/${entry.high}): changed in the Brilliant app?`);
        }
        entry.low = low;
        entry.high = high;
        entry.read = this.iso();
        delete entry.error;
      } catch (err) {
        entry.error = (err as Error).message;
        failed++;
      }
      await pause(100);
    }
    this.save();
    return { failed, skipped };
  }

  /** Writes thresholds in the order that keeps lower below upper all the way. */
  private async write(address: number, from: Limits, to: Limits): Promise<void> {
    const order = to.high > from.high ? ['high', 'low'] : ['low', 'high'];
    for (const which of order) {
      if (to[which as keyof Limits] === from[which as keyof Limits]) continue;
      await this.o.client.setProperty(address, which === 'low' ? PROP_MOTION_LOW_THRESHOLD : PROP_MOTION_HIGH_THRESHOLD, to[which as keyof Limits]);
    }
  }

  private async change(req: Extract<LimitsRequest, { action: 'set' | 'undo' }>, matching = false): Promise<{ ok: boolean; message: string }> {
    const entry = this.state.sensors.find((e) => e.address === req.address);
    if (!entry) return { ok: false, message: "That switch isn't one of the motion sensors." };
    if (req.action === 'undo' && entry.previous && (entry.previous.low !== req.expect.low || entry.previous.high !== req.expect.high)) {
      return { ok: false, message: `"${entry.name}" was changed since this page showed it: look at the new values and try again.` };
    }
    const target: Limits | undefined = req.action === 'undo' ? entry.previous : { low: req.low, high: req.high };
    if (!target) return { ok: false, message: 'There are no earlier thresholds to go back to.' };
    const problem = limitsProblem(target.low, target.high);
    if (problem) return { ok: false, message: problem };
    // The switch's present values first, read fresh: nothing is written if it doesn't answer.
    let current: Limits;
    try {
      current = await this.readLimits(entry.address, 3);
    } catch {
      entry.error = "didn't answer";
      return { ok: false, message: `"${entry.name}" didn't answer, so nothing was changed.` };
    }
    entry.low = current.low;
    entry.high = current.high;
    entry.read = this.iso();
    delete entry.error;
    // A switch reporting something the plugin would never write can't be put back safely: leave it.
    if (limitsProblem(current.low, current.high)) return { ok: false, message: `"${entry.name}" reports thresholds of ${current.low} and ${current.high}, which this page can't put back, so nothing was changed.` };
    if (current.low === target.low && current.high === target.high) return { ok: true, message: `"${entry.name}" already has these thresholds.` };
    try {
      await this.write(entry.address, current, target);
    } catch (err) {
      // Put back what it had, as well as it will go, and say where it stands.
      let back = 'It was put back as it was.';
      try {
        await this.write(entry.address, target, current);
      } catch {
        back = "Putting it back failed too: check the sensor's thresholds in the Brilliant app.";
      }
      try {
        Object.assign(entry, await this.readLimits(entry.address, 2), { read: this.iso() });
      } catch {
        // leave the last known
      }
      return { ok: false, message: `"${entry.name}": ${(err as Error).message}. ${back}` };
    }
    entry.previous = { ...current, at: this.iso() };
    entry.low = target.low;
    entry.high = target.high;
    entry.read = this.iso();
    this.o.log.info(`Mesh: "${entry.name}" motion thresholds changed from ${current.low}/${current.high} to ${target.low}/${target.high} ${matching ? '(matched to its light\'s switch)' : '(from the settings page)'}.`);
    const base = `"${entry.name}": ${current.low} / ${current.high} → ${target.low} / ${target.high}.`;
    let result: { ok: boolean; message: string } = { ok: true, message: base };
    if (this.o.copies) {
      const copy = await this.o.copies(entry.address, target.low, target.high);
      result = { ok: copy.ok, message: `${base} ${copy.ok ? '' : 'The switch was changed. '}${copy.message}`.trim() };
    }
    // A companion changed by hand while mirroring is on is put back to its source's values by the next check: say so.
    if (!matching) {
      const owner = (this.o.mirror ?? []).find((g) => g.followers.includes(entry.address));
      const source = owner && this.state.sensors.find((e) => e.address === owner.source);
      if (source && source.low !== null && source.high !== null && (source.low !== target.low || source.high !== target.high)) {
        const notice = `"${entry.name}" follows "${source.name}" (${source.low} / ${source.high}), so the hourly check will put it back; to keep different values, turn off "Keep a companion's motion sensitivity the same as its light's switch" in the settings.`;
        this.o.log.info(`Mesh: ${notice}`);
        result = { ...result, message: `${result.message} ${notice}`.trim() };
      }
    }
    // The switch with the light is the golden source: its companions get the same thresholds.
    const group = (this.o.mirror ?? []).find((g) => g.source === entry.address);
    if (group) {
      const done = await this.followers(group, target, true);
      if (done) result = { ok: result.ok && done.ok, message: `${result.message} ${done.message}`.trim() };
    }
    return result;
  }

  /** Gives each companion of a source the source's thresholds, one after the other; the message says how it went (null: nothing to do). */
  private async followers(group: { source: number; followers: number[] }, target: Limits, fresh = false): Promise<{ ok: boolean; message: string } | null> {
    const names: string[] = [];
    const failed: string[] = [];
    for (const address of group.followers) {
      const entry = this.state.sensors.find((e) => e.address === address);
      if (!entry) continue;
      // After a reading the numbers are known and a match is skipped; after a change here the companion is asked afresh.
      if (!fresh && entry.low === target.low && entry.high === target.high && entry.read) continue;
      const r = await this.change({ id: 'mirror', at: this.now(), action: 'set', address, low: target.low, high: target.high }, true);
      if (!r.ok) failed.push(entry.name);
      else if (!/already has/.test(r.message)) names.push(entry.name);
    }
    if (!names.length && !failed.length) return null;
    return {
      ok: failed.length === 0,
      message: [names.length ? `Companions matched: ${names.join(', ')}.` : '', failed.length ? `Not matched: ${failed.join(', ')} (see the log).` : ''].filter(Boolean).join(' '),
    };
  }

  /** After a reading: a companion whose thresholds differ from its source's gets the source's (the hourly check, and once at start). */
  private async matchCompanions(): Promise<void> {
    for (const group of this.o.mirror ?? []) {
      if (this.stopped || !this.o.isUp()) return;
      const source = this.state.sensors.find((e) => e.address === group.source);
      if (!source || source.low === null || source.high === null || limitsProblem(source.low, source.high)) continue;
      const done = await this.followers(group, { low: source.low, high: source.high });
      if (done) this.o.log.info(`Mesh: "${source.name}" has the motion thresholds ${source.low}/${source.high}: ${done.message} (companion mirroring is on; switch it off in the settings to keep different values)`);
    }
    this.save();
  }
}
