// Read-only details for the settings page's Details tab: each panel's own motion sensor and
// temperatures (asked of its agent) and each switch's temperature, status-light brightness and
// double-tap setting (read over the mesh). Nothing here ever writes anything.
//
// Like the Sensors tab, the page's server and the plugin share only Homebridge's storage folder,
// so they talk through two small files in the plugin's folder there:
//
//   device-details.json    the plugin writes it: what was read, and when
//   details-request.json   the page writes it ("read again"), the plugin takes it (and deletes
//                          it); one older than a minute is dropped
import type { Logging } from 'homebridge';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { REQUEST_MAX_AGE_MS, takeRequestText, writePrivate, type LimitsSensor } from './limits.js';
import type { MeshClient } from './mesh/client.js';
import type { PanelDetails } from './panels/client.js';
import { firmwareOf, type PanelFirmware } from './firmware.js';

export const DETAILS_FILE = 'device-details.json';
export const DETAILS_REQUEST_FILE = 'details-request.json';

export interface PanelDetailEntry {
  name: string;
  /** When it was read (ISO); null if never. */
  read: string | null;
  error?: string;
  details?: PanelDetails;
  /** Its firmware versions, from those details (read only); null when they hold none. */
  firmware?: PanelFirmware | null;
  /** The panel's motion sensor as the plugin has seen it live (what the panel pushes), not as of the read above. */
  motion?: PanelMotionInfo;
}

/** now: motion at this moment (null: the panel doesn't report it, or isn't connected); since: when that last changed; last: when motion was last seen (a start or an end), null if not since the plugin started. Times are ISO. */
export interface PanelMotionInfo {
  now: boolean | null;
  since: string | null;
  last: string | null;
  /** The motion level as the panel last pushed it, on the scale of its thresholds; null when the panel doesn't report it (its motion level reporting is off) or isn't connected. */
  level?: number | null;
  /** When that level arrived (ISO); null with no level. */
  levelAt?: string | null;
}

/** What the page shows of a switch, read over the mesh (all reads; nothing here is ever written). */
export const SWITCH_PROPERTIES: { id: number; key: string; label: string; kind: 'number' | 'bool' | 'signed' }[] = [
  { id: 0x05, key: 'motionLow', label: 'Motion: low threshold', kind: 'number' },
  { id: 0x06, key: 'motionHigh', label: 'Motion: high threshold', kind: 'number' },
  { id: 0x0b, key: 'motionScore', label: 'Motion: current level', kind: 'number' },
  { id: 0x0c, key: 'motionDetected', label: 'Motion: detected now', kind: 'bool' },
  { id: 0x20, key: 'motionMinSamples', label: 'Motion: samples between updates', kind: 'number' },
  { id: 0x50, key: 'motionFilter', label: 'Motion: median filter size', kind: 'number' },
  { id: 0x0d, key: 'temperature', label: 'Internal temperature (raw)', kind: 'signed' },
  { id: 0x07, key: 'led', label: 'Status light brightness', kind: 'number' },
];

export interface SwitchDetailEntry {
  address: number;
  name: string;
  companion: boolean;
  /** Its name in the Brilliant app, if known: how its copy on the panels is found. */
  brilliant: string | null;
  /** A companion: the address of the switch with the light it controls, whose dim range it shares. */
  lightSwitch: number | null;
  /** Each property's value as last read (null: never, or the switch doesn't have it). */
  values: Record<string, number | boolean | null>;
  /** When each value was last read (ISO): a property that didn't answer the latest read keeps its older value and time. */
  valuesAt?: Record<string, string>;
  read: string | null;
  error?: string;
}

export interface DetailsState {
  updated: string;
  panels: PanelDetailEntry[];
  switches: SwitchDetailEntry[];
  result?: { id: string; ok: boolean; message: string; at: string };
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The page's request, checked; null when it isn't valid, or too old (or from the future). "panels": only the panels (quick, for the page's own refresh). */
export function parseDetailsRequest(text: string, now: number): { id: string; action: 'read' | 'panels' } | null {
  let r: unknown;
  try {
    r = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof r !== 'object' || r === null) return null;
  const o = r as Record<string, unknown>;
  if ((o.action !== 'read' && o.action !== 'panels') || typeof o.id !== 'string' || !ID.test(o.id)) return null;
  if (typeof o.at !== 'number' || !Number.isFinite(o.at) || now - o.at > REQUEST_MAX_AGE_MS || o.at - now > 5000) return null;
  return { id: o.id, action: o.action };
}

export interface PanelSource {
  name: string;
  client: { isUp: boolean; details(): Promise<PanelDetails> };
}

export interface DeviceDetailsOptions {
  /** The plugin's folder in Homebridge's storage. */
  dir: string;
  panels: () => PanelSource[];
  switches: LimitsSensor[];
  client: Pick<MeshClient, 'getProperty'> | null;
  isUp: () => boolean;
  log: Pick<Logging, 'info' | 'warn' | 'debug'>;
  /** How often the request file is looked for (default 2 s). */
  pollMs?: number;
  /** How long after the radio comes up the switches are read (default 45 s, after the thresholds). */
  startDelayMs?: number;
  /** How long after a panel connects it is read (default 3 s). */
  panelDelayMs?: number;
  /** How often the panels are read again (default 10 minutes). */
  panelEveryMs?: number;
  now?: () => number;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const signed16 = (v: number) => (v >= 0x8000 ? v - 0x10000 : v);

export class DeviceDetails {
  private readonly stateFile: string;
  private readonly requestFile: string;
  private readonly state: DetailsState;
  private timer: NodeJS.Timeout | undefined;
  private panelTimer: NodeJS.Timeout | undefined;
  private startTimer: NodeJS.Timeout | undefined;
  private panelSoon: NodeJS.Timeout | undefined;
  private chain: Promise<void> = Promise.resolve();
  private queued = 0;
  private stopped = false;

  constructor(private readonly o: DeviceDetailsOptions) {
    this.stateFile = join(o.dir, DETAILS_FILE);
    this.requestFile = join(o.dir, DETAILS_REQUEST_FILE);
    this.state = this.load();
  }

  private now(): number {
    return this.o.now ? this.o.now() : Date.now();
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  /** What each panel last said (for the motion rules: Brilliant's own motion lighting). */
  panelsNow(): readonly PanelDetailEntry[] {
    // A panel whose last read failed may have changed since: its old reading says nothing now.
    return this.state.panels.filter((p) => !p.error);
  }

  private readonly motions = new Map<string, { now: boolean | null; since: number | null; last: number | null; level: number | null; levelAt: number | null }>();
  private motionTimer: NodeJS.Timeout | undefined;

  private motionOf(name: string): PanelMotionInfo | undefined {
    const m = this.motions.get(name);
    if (!m) return undefined;
    const at = (t: number | null) => (t === null ? null : new Date(t).toISOString());
    return { now: m.now, since: at(m.since), last: at(m.last), level: m.level, levelAt: at(m.levelAt) };
  }

  /** What a panel's motion sensor says now (null: not reported, or the panel went away). Called as the panel pushes it; the Details tab shows it. */
  onPanelMotion(name: string, motion: boolean | null): void {
    if (this.stopped) return;
    const was = this.motions.get(name);
    if (was && was.now === motion) return;
    const t = this.now();
    // A start and an end both count as "seen" (the end is the last moment there was motion).
    this.motions.set(name, { now: motion, since: t, last: motion === true || was?.now === true ? t : (was?.last ?? null), level: was?.level ?? null, levelAt: was?.levelAt ?? null });
    this.motionChanged(name);
  }

  /** A panel's motion level, as the panel pushes it (null: not reported, or the panel went away). Only while its motion level reporting is on. */
  onPanelLevel(name: string, level: number | null): void {
    if (this.stopped) return;
    const was = this.motions.get(name);
    if ((was?.level ?? null) === level) return;
    this.motions.set(name, { now: was?.now ?? null, since: was?.since ?? null, last: was?.last ?? null, level, levelAt: level === null ? null : this.now() });
    this.motionChanged(name);
  }

  private motionChanged(name: string): void {
    const entry = this.state.panels.find((e) => e.name === name);
    if (!entry) return; // before the first read: the read picks it up
    entry.motion = this.motionOf(name);
    // Motion comes and goes all day: written at most once every 5 s (the SD card), by the last value.
    if (this.motionTimer) return;
    this.motionTimer = setTimeout(() => {
      this.motionTimer = undefined;
      this.save();
    }, 5000);
    this.motionTimer.unref();
  }

  /** What the last run left, for the switches still there (as of when they were read). */
  private load(): DetailsState {
    const before = new Map<number, Record<string, unknown>>();
    try {
      const old = JSON.parse(readFileSync(this.stateFile, 'utf8')) as { switches?: unknown; panels?: unknown };
      // Each panel's software as the last run read it, before anything is written over the file: a change is logged.
      for (const e of Array.isArray(old?.panels) ? (old.panels as unknown[]) : []) {
        const o = e as { name?: unknown; firmware?: { software?: unknown } | null } | null;
        if (typeof o?.name === 'string' && typeof o.firmware?.software === 'string') this.softwareSeen.set(o.name, o.firmware.software);
      }
      if (old && typeof old === 'object' && Array.isArray(old.switches)) {
        for (const e of old.switches as unknown[]) {
          if (e && typeof e === 'object' && typeof (e as { address?: unknown }).address === 'number') before.set((e as { address: number }).address, e as Record<string, unknown>);
        }
      }
    } catch {
      // none yet, or unreadable
    }
    const keep = (v: unknown): number | boolean | null => (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) ? v : null);
    return {
      updated: this.iso(),
      panels: [],
      switches: this.o.switches.map((s) => {
        const e = before.get(s.address);
        return {
          address: s.address,
          name: s.name,
          companion: s.companion,
          brilliant: s.brilliant ?? null,
          lightSwitch: typeof s.lightSwitch === 'number' ? s.lightSwitch : null,
          values: Object.fromEntries(
            SWITCH_PROPERTIES.map((d) => [d.key, keep(((e?.values ?? {}) as Record<string, unknown>)[d.key])]),
          ),
          valuesAt: Object.fromEntries(
            SWITCH_PROPERTIES.flatMap((d) => {
              const at = ((e?.valuesAt ?? {}) as Record<string, unknown>)[d.key];
              return typeof at === 'string' && Number.isFinite(Date.parse(at)) ? [[d.key, at]] : [];
            }),
          ),
          read: typeof e?.read === 'string' ? e.read : null,
        };
      }),
    };
  }

  /** What was last written, without the times, and when: a reading that changed nothing is not written again (the SD card). */
  private lastSaved = '';
  private lastSavedAt = 0;

  private save(): void {
    if (this.stopped) return;
    const same = JSON.stringify(this.state, (k, v: unknown) => (k === 'updated' || k === 'read' || k === 'at' ? undefined : v));
    const now = Date.now();
    // Unchanged readings are written at most every 30 minutes, so the page still sees the readings are recent.
    if (same === this.lastSaved && now - this.lastSavedAt < 30 * 60 * 1000) return;
    this.state.updated = this.iso();
    try {
      writePrivate(this.stateFile, JSON.stringify(this.state, null, 2) + '\n');
      this.lastSaved = same;
      this.lastSavedAt = now;
    } catch (err) {
      this.o.log.warn(`Details: couldn't write ${this.stateFile}: ${(err as Error).message}.`);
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
    this.panelTimer = setInterval(() => void this.run(async () => void (await this.readPanels())), this.o.panelEveryMs ?? 600_000);
    this.panelTimer.unref();
  }

  /** The hourly quiet read (the platform calls it, one module after another): follows changes made in the Brilliant app. */
  async refresh(): Promise<void> {
    if (this.stopped || this.queued > 0 || !this.o.isUp()) return;
    await this.run(async () => void (await this.readSwitches(true)));
  }

  stop(): void {
    // The motion kept for the page must not say "yes" for ever after a clean stop.
    if (!this.stopped) {
      for (const [name, m] of this.motions) {
        if (m.level !== null) this.onPanelLevel(name, null);
        if (m.now === null) continue;
        this.onPanelMotion(name, null);
      }
      if (this.motionTimer) clearTimeout(this.motionTimer);
      this.motionTimer = undefined;
      // Only when panels were read this run: otherwise the file still holds the last run's panels, and an empty list would wipe them.
      if (this.state.panels.length) this.save();
    }
    this.stopped = true;
    for (const t of [this.timer, this.panelTimer]) if (t) clearInterval(t);
    for (const t of [this.startTimer, this.panelSoon, this.motionTimer]) if (t) clearTimeout(t);
  }

  /** The mesh radio is up: read the switches once, after the first polls have gone by. */
  onRadioUp(): void {
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startTimer = setTimeout(() => void this.run(async () => void (await this.readSwitches())), this.o.startDelayMs ?? 45_000);
    this.startTimer.unref();
  }

  /** A panel's agent connected: read the panels shortly (one read for every panel that connects at about the same time). */
  onPanelUp(): void {
    if (this.panelSoon) return;
    this.panelSoon = setTimeout(() => {
      this.panelSoon = undefined;
      void this.run(async () => void (await this.readPanels()));
    }, this.o.panelDelayMs ?? 3000);
    this.panelSoon.unref();
  }

  private run(task: () => Promise<void>): Promise<void> {
    this.queued++;
    this.chain = this.chain
      .then(task)
      .catch((err) => this.o.log.debug(`Details: ${(err as Error).message}`))
      .finally(() => void this.queued--);
    return this.chain;
  }

  private check(): void {
    if (this.stopped) return;
    const text = takeRequestText(this.requestFile);
    if (text === null) return;
    const req = parseDetailsRequest(text, this.now());
    if (!req) return;
    if (req.action === 'panels') {
      // The page's own refresh: the panels only (one quick read each), with no answer to wait for.
      void this.run(async () => void (await this.readPanels()));
      return;
    }
    void this.run(async () => {
      const panels = await this.readPanels();
      const switches = this.o.isUp() ? await this.readSwitches() : null;
      const bits: string[] = [];
      if (panels.failed) bits.push(`${panels.failed} of ${panels.total} panels didn't answer`);
      if (switches === null && this.o.switches.length) bits.push("the Bluetooth radio service isn't connected, so the switches weren't read");
      else if (switches && switches.failed) bits.push(`${switches.failed} of ${this.o.switches.length} switches didn't answer`);
      this.state.result = { id: req.id, ok: bits.length === 0, message: bits.length ? bits.join('; ') + '.' : 'Read everything again.', at: this.iso() };
      this.save();
    });
  }

  /** Each panel's software release as last read, also from the last run's file: a change (Brilliant updates the panels by itself) is logged. */
  private readonly softwareSeen = new Map<string, string>();

  private noteSoftware(name: string, firmware: PanelFirmware | null): void {
    if (!firmware?.software) return;
    const was = this.softwareSeen.get(name);
    this.softwareSeen.set(name, firmware.software);
    if (was !== undefined && was !== firmware.software) {
      const clean = (v: string) => v.replace(/[^\x20-\x7e]/g, '?').slice(0, 40);
      this.o.log.info(`${name}: its software changed from ${clean(was)} to ${clean(firmware.software)} (an update from Brilliant). If its agent stops answering, install it again on the Setup tab.`);
    }
  }

  private async readPanels(): Promise<{ failed: number; total: number }> {
    const sources = this.o.panels();
    let failed = 0;
    const entries: PanelDetailEntry[] = [];
    for (const p of sources) {
      const before = this.state.panels.find((e) => e.name === p.name);
      try {
        const details = await p.client.details();
        let firmware: PanelFirmware | null = null;
        try {
          firmware = firmwareOf(details);
          this.noteSoftware(p.name, firmware);
        } catch (err) {
          this.o.log.debug(`Details: ${p.name}'s firmware not read: ${(err as Error).message}`);
        }
        // A read that lacks it this time keeps the last one (so the software seen survives a restart).
        entries.push({ name: p.name, read: this.iso(), details, firmware: firmware ?? before?.firmware ?? null, motion: this.motionOf(p.name) });
      } catch (err) {
        failed++;
        // Keep the last reading, with the reason this one failed.
        entries.push({ ...(before ?? { name: p.name, read: null }), error: (err as Error).message, motion: this.motionOf(p.name) });
      }
    }
    // A push that came while a slower panel was being read went to the old entries: stamp them all again.
    for (const e of entries) e.motion = this.motionOf(e.name);
    this.state.panels = entries;
    this.save();
    return { failed, total: sources.length };
  }

  private async readOne(address: number, property: number): Promise<number | null> {
    try {
      return await this.o.client!.getProperty(address, property, 1);
    } catch {
      return null;
    }
  }

  /** `quiet`: the hourly read: a switch that doesn't answer once keeps its last reading, without an error. */
  private async readSwitches(quiet = false): Promise<{ failed: number }> {
    let failed = 0;
    if (!this.o.client) return { failed };
    for (const entry of this.state.switches) {
      let answered = 0;
      let misses = 0;
      // One time for the whole pass, for the switch's read time and each value it answered: a value with an older time
      // than the switch's read didn't answer this pass (the page says so), whatever the reads in between took.
      const pass = this.iso();
      for (const d of SWITCH_PROPERTIES) {
        if (this.stopped || !this.o.isUp()) break;
        if (misses >= 3 && answered === 0) break; // a switch that answers nothing: don't wait on every property
        const v = await this.readOne(entry.address, d.id);
        await pause(100);
        if (v === null) {
          misses++;
          continue;
        }
        misses = 0;
        answered++;
        entry.values[d.key] = d.kind === 'bool' ? v !== 0 : d.kind === 'signed' ? signed16(v) : v;
        (entry.valuesAt ??= {})[d.key] = pass;
      }
      if (answered === 0) {
        if (!(quiet && entry.read)) entry.error = "didn't answer";
        failed++;
      } else {
        entry.read = pass;
        delete entry.error;
      }
      this.save(); // as it goes, so the page can show what's in
    }
    this.save();
    return { failed };
  }
}
