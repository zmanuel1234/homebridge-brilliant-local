// The Tuning tab's side of the plugin: an experimental per-switch setting (the status light's
// brightness). One switch and one setting at a time; the
// switch's present value is read first (nothing is written if it doesn't answer), the change is
// read back and put back if it didn't take, and the value before it is kept for an undo.
//
// Like the other tabs it talks to the settings page through two files in the plugin's folder:
//   device-tuning.json    the plugin writes it
//   tuning-request.json   the page writes it; the plugin takes and deletes it (dropped after a minute)
import type { Logging } from 'homebridge';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { REQUEST_MAX_AGE_MS, takeRequestText, writePrivate, type LimitsSensor } from './limits.js';
import type { MeshClient } from './mesh/client.js';
import { isPanelKey, panelValueProblem, type CopyResult, type PanelKey } from './panelCopies.js';
import { PROP_STATUS_LIGHT_MAX_BRIGHTNESS, WRITABLE_RANGES } from './mesh/messages.js';

export const TUNING_FILE = 'device-tuning.json';
export const TUNING_REQUEST_FILE = 'tuning-request.json';

export const TUNABLES = [
  { key: 'led', id: PROP_STATUS_LIGHT_MAX_BRIGHTNESS, label: 'Status light brightness' },
] as const;
export type TunableKey = (typeof TUNABLES)[number]['key'];
const KEYS = new Set<string>(TUNABLES.map((t) => t.key));
const tunable = (key: string) => TUNABLES.find((t) => t.key === key)!;

export interface TuningEntry {
  address: number;
  name: string;
  companion: boolean;
  values: Record<string, number | null>;
  previous: Record<string, { value: number; at: string } | undefined>;
  /** What the panels' copy had before the last change made here, per setting (for an undo). */
  panelPrevious: Record<string, { value: number; at: string } | undefined>;
  read: string | null;
  error?: string;
}
export interface TuningState {
  updated: string;
  switches: TuningEntry[];
  result?: { id: string; ok: boolean; message: string; at: string };
}

export type TuningRequest =
  | { id: string; at: number; action: 'read' }
  | { id: string; at: number; action: 'set'; address: number; key: TunableKey; value: number }
  /** `expect` is the value the page is showing for the setting now: an undo only goes ahead if the switch still has it. */
  | { id: string; at: number; action: 'undo'; address: number; key: TunableKey; expect: number }
  /** Only the panels' copy of a switch's setting (experimental): also how a copy that differs from the switch is put right. */
  | { id: string; at: number; action: 'panel-set'; address: number; key: PanelKey; value: number }
  | { id: string; at: number; action: 'panel-undo'; address: number; key: PanelKey };

const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The value a setting may take (null if it may be set to it). */
export function tuningProblem(key: unknown, value: unknown): string | null {
  if (typeof key !== 'string' || !KEYS.has(key)) return "That isn't a setting this page changes.";
  const r = WRITABLE_RANGES.get(tunable(key).id)!;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < r.min || value > r.max) return `${tunable(key).label} must be a whole number from ${r.min} to ${r.max}.`;
  return null;
}

export function parseTuningRequest(text: string, now: number): TuningRequest | null {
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
  const base = { id: o.id, at: o.at };
  if (o.action === 'read') return { ...base, action: 'read' };
  if (o.action === 'panel-set' || o.action === 'panel-undo') {
    if (typeof o.address !== 'number' || !Number.isInteger(o.address) || o.address < 1 || o.address > 0x7fff || !isPanelKey(o.key)) return null;
    if (o.action === 'panel-undo') return { ...base, action: 'panel-undo', address: o.address, key: o.key };
    return panelValueProblem(o.key, o.value) ? null : { ...base, action: 'panel-set', address: o.address, key: o.key, value: o.value as number };
  }
  if (o.action !== 'set' && o.action !== 'undo') return null;
  if (typeof o.address !== 'number' || !Number.isInteger(o.address) || o.address < 1 || o.address > 0x7fff) return null;
  if (typeof o.key !== 'string' || !KEYS.has(o.key)) return null;
  const key = o.key as TunableKey;
  if (o.action === 'set') return tuningProblem(key, o.value) ? null : { ...base, action: 'set', address: o.address, key, value: o.value as number };
  return tuningProblem(key, o.expect) ? null : { ...base, action: 'undo', address: o.address, key, expect: o.expect as number };
}

export interface DeviceTuningOptions {
  dir: string;
  switches: LimitsSensor[];
  client: Pick<MeshClient, 'getProperty' | 'setProperty'> & Partial<Pick<MeshClient, 'exclusive'>> | null;
  isUp: () => boolean;
  log: Pick<Logging, 'info' | 'warn' | 'debug'>;
  pollMs?: number;
  /** How long a request waits for the radio to come back before it's refused (default 15 s). */
  radioWaitMs?: number;
  /** The panels' copies of a switch's settings, kept in step (experimental); absent when that option is off. */
  copies?: { write(address: number, key: PanelKey, value: number): Promise<CopyResult> } | null;
  /** After the panels' copy changed: have the panels read again soon. */
  onPanelsChanged?: () => void;
  now?: () => number;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class DeviceTuning {
  private readonly stateFile: string;
  private readonly requestFile: string;
  private readonly state: TuningState;
  private timer: NodeJS.Timeout | undefined;
  private busy = false;
  private stopped = false;

  constructor(private readonly o: DeviceTuningOptions) {
    this.stateFile = join(o.dir, TUNING_FILE);
    this.requestFile = join(o.dir, TUNING_REQUEST_FILE);
    this.state = this.load();
  }

  private now(): number {
    return this.o.now ? this.o.now() : Date.now();
  }
  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  /** What the last run left (the undo values included), for the switches still there. */
  private load(): TuningState {
    const before = new Map<number, Record<string, unknown>>();
    try {
      const old = JSON.parse(readFileSync(this.stateFile, 'utf8')) as { switches?: unknown };
      if (old && Array.isArray(old.switches)) for (const e of old.switches as Record<string, unknown>[]) if (e && typeof e.address === 'number') before.set(e.address, e);
    } catch {
      // none yet
    }
    return {
      updated: this.iso(),
      switches: this.o.switches.map((s) => {
        const e = before.get(s.address);
        const values: Record<string, number | null> = {};
        const previous: TuningEntry['previous'] = {};
        for (const t of TUNABLES) {
          const v = (e?.values as Record<string, unknown> | undefined)?.[t.key];
          values[t.key] = typeof v === 'number' && Number.isFinite(v) ? v : null;
          const p = (e?.previous as Record<string, { value?: unknown; at?: unknown }> | undefined)?.[t.key];
          if (p && typeof p.value === 'number' && typeof p.at === 'string' && !tuningProblem(t.key, p.value)) previous[t.key] = { value: p.value, at: p.at };
        }
        const panelPrevious: TuningEntry['panelPrevious'] = {};
        for (const k of ['motionLow', 'motionHigh', 'led', 'dimMin', 'dimMax']) {
          const p = (e?.panelPrevious as Record<string, { value?: unknown; at?: unknown }> | undefined)?.[k];
          if (p && typeof p.value === 'number' && typeof p.at === 'string' && !panelValueProblem(k, p.value)) panelPrevious[k] = { value: p.value, at: p.at };
        }
        return { address: s.address, name: s.name, companion: s.companion, values, previous, panelPrevious, read: typeof e?.read === 'string' ? e.read : null };
      }),
    };
  }

  private save(): void {
    if (this.stopped) return;
    this.state.updated = this.iso();
    try {
      writePrivate(this.stateFile, JSON.stringify(this.state, null, 2) + '\n');
    } catch (err) {
      this.o.log.warn(`Tuning: couldn't write ${this.stateFile}: ${(err as Error).message}.`);
    }
  }

  start(): void {
    this.save();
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
    if (this.stopped || this.busy || !this.o.client || !this.o.isUp()) return;
    this.busy = true;
    try {
      await this.exclusively(() => this.readAll(true));
    } catch (err) {
      this.o.log.debug(`Tuning: ${(err as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  /** Shares the radio with the other modules' multi-step reads and writes: one at a time. */
  private exclusively<T>(task: () => Promise<T>): Promise<T> {
    const client = this.o.client;
    return client?.exclusive ? client.exclusive(task) : task();
  }

  private check(): void {
    if (this.stopped || this.busy) return;
    const text = takeRequestText(this.requestFile);
    if (text === null) return;
    const req = parseTuningRequest(text, this.now());
    if (!req) return;
    this.busy = true;
    void (async () => {
      let out: { ok: boolean; message: string };
      try {
        // The radio helper drops for a few seconds now and then (it resets the Bluetooth adapter after a start): wait for it rather than refuse.
        if (req.action === 'panel-set' || req.action === 'panel-undo') {
          out = await this.changePanel(req);
          if (!out.ok) this.o.log.warn(`Settings page: ${out.message}`);
          this.state.result = { id: req.id, ok: out.ok, message: out.message, at: this.iso() };
          this.save();
          this.busy = false;
          return;
        }
        for (let waited = 0; this.o.client && !this.o.isUp() && waited < (this.o.radioWaitMs ?? 15_000) && !this.stopped; waited += 250) await pause(250);
        out = !this.o.client || !this.o.isUp() ? { ok: false, message: "The Bluetooth radio service isn't connected, so nothing was read or changed." } : req.action === 'read' ? await this.exclusively(() => this.readAll()) : await this.exclusively(() => this.change(req as Extract<TuningRequest, { action: 'set' | 'undo' }>));
      } catch (err) {
        out = { ok: false, message: (err as Error).message };
      }
      if (!out.ok && req.action !== 'read') this.o.log.warn(`Settings page: ${out.message}`);
      this.state.result = { id: req.id, ok: out.ok, message: out.message, at: this.iso() };
      this.save();
      this.busy = false;
    })();
  }

  /** `quiet`: the hourly read: a switch that doesn't answer keeps its last reading, without an error. */
  private async readEntry(entry: TuningEntry, attempts: number, quiet = false): Promise<boolean> {
    let answered = 0;
    for (const t of TUNABLES) {
      try {
        entry.values[t.key] = await this.o.client!.getProperty(entry.address, t.id, attempts);
        answered++;
      } catch {
        // keep the last known
      }
      await pause(100);
    }
    if (answered === 0) {
      if (!(quiet && entry.read)) entry.error = "didn't answer";
      return false;
    }
    entry.read = this.iso();
    delete entry.error;
    return true;
  }

  private async readAll(quiet = false): Promise<{ ok: boolean; message: string }> {
    const failed: string[] = [];
    for (const e of this.state.switches) {
      if (!this.o.isUp()) break;
      // Three tries, as the thresholds read has: one dropped message is not "didn't answer".
      if (!(await this.readEntry(e, 3, quiet))) failed.push(e.name);
      this.save();
    }
    if (!failed.length) return { ok: true, message: 'Read all the switches.' };
    const names = failed.length <= 3 ? `: ${failed.join(', ')}` : '';
    return { ok: false, message: `${failed.length} of ${this.state.switches.length} switches didn't answer${names}.` };
  }

  private async change(req: Extract<TuningRequest, { action: 'set' | 'undo' }>): Promise<{ ok: boolean; message: string }> {
    const entry = this.state.switches.find((e) => e.address === req.address);
    if (!entry) return { ok: false, message: "That isn't one of the plugin's switches." };
    const t = tunable(req.key);
    const prev = entry.previous[req.key];
    const target = req.action === 'undo' ? prev?.value : req.value;
    if (target === undefined) return { ok: false, message: 'There is no earlier value to go back to.' };
    const problem = tuningProblem(req.key, target);
    if (problem) return { ok: false, message: problem };
    // The switch's present value, read fresh: nothing is written if it doesn't answer.
    let current: number;
    try {
      current = await this.o.client!.getProperty(entry.address, t.id, 3);
    } catch {
      entry.error = "didn't answer";
      return { ok: false, message: `"${entry.name}" didn't answer, so nothing was changed.` };
    }
    entry.values[req.key] = current;
    delete entry.error;
    // An undo goes ahead only if the switch still has the value the page was showing (it may have been changed in the Brilliant app since).
    if (req.action === 'undo' && current !== req.expect) {
      entry.read = this.iso();
      return { ok: false, message: `"${entry.name}" was changed since this page showed it (it is ${current} now): look at the new value and try again.` };
    }
    if (tuningProblem(req.key, current)) return { ok: false, message: `"${entry.name}" reports ${current} for ${t.label}, which this page can't put back, so nothing was changed.` };
    if (current === target) return { ok: true, message: `"${entry.name}" already has ${t.label} at ${target}.` };
    try {
      await this.o.client!.setProperty(entry.address, t.id, target);
    } catch (err) {
      let back = 'It was put back as it was.';
      try {
        await this.o.client!.setProperty(entry.address, t.id, current);
      } catch {
        back = "Putting it back failed too: check the switch in the Brilliant app.";
      }
      try {
        entry.values[req.key] = await this.o.client!.getProperty(entry.address, t.id, 2);
      } catch {
        // keep the last known
      }
      return { ok: false, message: `"${entry.name}": ${(err as Error).message}. ${back}` };
    }
    entry.previous[req.key] = { value: current, at: this.iso() };
    entry.values[req.key] = target;
    entry.read = this.iso();
    this.o.log.info(`Mesh: "${entry.name}" ${t.label.toLowerCase()} changed from ${current} to ${target} (from the settings page).`);
    const base = `"${entry.name}", ${t.label}: ${current} → ${target}.`;
    if (req.key !== 'led' || !this.o.copies) return { ok: true, message: base };
    const copy = await this.o.copies.write(entry.address, 'led', target);
    if (copy.ok && copy.before !== null && copy.before !== target) entry.panelPrevious.led = { value: copy.before, at: this.iso() };
    this.o.onPanelsChanged?.();
    return { ok: copy.ok, message: `${base} ${copy.ok ? '' : 'The switch was changed. '}${copy.message}`.trim() };
  }

  /** Only the panels' copy of one setting: a new value, or the one it had before. */
  private async changePanel(req: Extract<TuningRequest, { action: 'panel-set' | 'panel-undo' }>): Promise<{ ok: boolean; message: string }> {
    const entry = this.state.switches.find((e) => e.address === req.address);
    if (!entry) return { ok: false, message: "That isn't one of the plugin's switches." };
    if (!this.o.copies) return { ok: false, message: 'Turn on "Keep the panels in step with the switches" in the Settings tab first.' };
    const target = req.action === 'panel-undo' ? entry.panelPrevious[req.key]?.value : req.value;
    if (target === undefined) return { ok: false, message: 'There is no earlier value to go back to.' };
    const copy = await this.o.copies.write(entry.address, req.key, target);
    if (copy.ok && copy.before !== null && copy.before !== target) entry.panelPrevious[req.key] = { value: copy.before, at: this.iso() };
    this.o.onPanelsChanged?.();
    return { ok: copy.ok, message: `"${entry.name}", panels' copy: ${copy.message}${copy.before !== null && copy.ok ? ` (${copy.before} → ${target})` : ''}` };
  }
}
