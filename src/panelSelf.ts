// Changes to the settings of the panel itself (not of a switch): its motion thresholds, whether it
// reports its motion level, screen brightness and volumes (volume 0 is mute). The settings page asks, the plugin asks the panel's agent, which
// only writes the settings listed here, within their ranges, reads back and puts the old value
// back if it did not take (agent OWN_CONFIG_KEYS: the same list, checked again there).
//
// Like the other tabs, the page's server and the plugin share only Homebridge's storage folder:
//
//   panel-self.json          the plugin writes it: the answer to the last request
//   panel-self-request.json  the page writes it, the plugin takes it (and deletes it); one older
//                            than a minute is dropped
import type { Logging } from 'homebridge';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { REQUEST_MAX_AGE_MS, takeRequestText, writePrivate } from './limits.js';
import { RANGES } from './ranges.js';
import { refusalOf } from './panels/client.js';

export const PANEL_SELF_FILE = 'panel-self.json';
export const PANEL_SELF_REQUEST_FILE = 'panel-self-request.json';
/** The volumes a panel had before "Mute on", kept here (not in a browser) so "Mute off" works from any browser or after a restart. */
export const PANEL_VOLUMES_FILE = 'panel-volumes.json';

export const PANEL_SELF_KEYS = ['motionLow', 'motionHigh', 'motionScore', 'brightness', 'mediaVolume', 'alertVolume'] as const;
export type PanelSelfKey = (typeof PANEL_SELF_KEYS)[number];

export const PANEL_SELF_RANGES: Record<PanelSelfKey, { min: number; max: number; label: string }> = {
  motionLow: { ...RANGES.motionThreshold, label: 'motion: no motion below' },
  motionHigh: { ...RANGES.motionThreshold, label: 'motion: motion above' },
  motionScore: RANGES.motionLevelReporting,
  brightness: RANGES.screenBrightness,
  mediaVolume: { ...RANGES.volume, label: 'media volume' },
  alertVolume: { ...RANGES.volume, label: 'alert volume' },
};

/** The dim range of one of a panel's own lights: its lowest and highest level, in the panel's own units (0 to 1000). */
export const PANEL_LOAD_KEYS = ['dimMin', 'dimMax'] as const;
export type PanelLoadKey = (typeof PANEL_LOAD_KEYS)[number];
export const PANEL_LOAD_RANGES: Record<PanelLoadKey, { min: number; max: number; label: string }> = {
  dimMin: RANGES.dimMin,
  dimMax: RANGES.dimMax,
};
export const PANEL_LOAD_ID = /^gangbox_peripheral_[0-9]{1,2}$/;
export const isPanelLoadKey = (key: unknown): key is PanelLoadKey => typeof key === 'string' && (PANEL_LOAD_KEYS as readonly string[]).includes(key);

export function panelLoadProblem(load: unknown, key: unknown, value: unknown): string | null {
  if (typeof load !== 'string' || !PANEL_LOAD_ID.test(load)) return "That isn't one of the panel's lights.";
  if (!isPanelLoadKey(key)) return "That isn't a setting of the panel's lights this plugin changes.";
  const r = PANEL_LOAD_RANGES[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < r.min || value > r.max) return `The ${r.label} must be a whole number from ${r.min} to ${r.max}.`;
  return null;
}

export const isPanelSelfKey = (key: unknown): key is PanelSelfKey => typeof key === 'string' && (PANEL_SELF_KEYS as readonly string[]).includes(key);

export function panelSelfProblem(key: unknown, value: unknown): string | null {
  if (!isPanelSelfKey(key)) return "That isn't a setting of the panel this plugin changes.";
  const r = PANEL_SELF_RANGES[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < r.min || value > r.max) return `The ${r.label} must be a whole number from ${r.min} to ${r.max}.`;
  return null;
}

/** Which volumes a mute request covers. */
export type MuteWhich = 'all' | 'media' | 'alert';
export const MUTE_WHICH: readonly string[] = ['all', 'media', 'alert'];

/** The volumes the page showed when the button was pressed: used only to remember a volume whose change could not be confirmed. */
export type WasVolumes = { mediaVolume: number | null; alertVolume: number | null };

export function parseWas(v: unknown): WasVolumes {
  const ok = (x: unknown): number | null => (typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= 100 ? x : null);
  const o = typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
  return { mediaVolume: ok(o.mediaVolume), alertVolume: ok(o.alertVolume) };
}

/** What "Mute off" puts back; null for a volume that is not remembered. */
export interface SavedVolumes {
  mediaVolume: number | null;
  alertVolume: number | null;
}

export interface PanelSelfState {
  updated: string;
  /** Per panel, the volumes that "Mute off" will put back. */
  saved?: Record<string, SavedVolumes>;
  result?: {
    id: string; ok: boolean; message: string; at: string; panel: string; key: string;
    /** What the panel shows now, after a change that took. */
    value?: number;
    /** After "Mute on" or "Mute off": what the panel shows now for each volume that changed. */
    volumes?: { mediaVolume?: number; alertVolume?: number };
  };
}

export type PanelSelfRequest =
  | { id: string; panel: string; action: 'set'; key: PanelSelfKey; value: number }
  | { id: string; panel: string; action: 'mute'; on: boolean; which: MuteWhich; was: WasVolumes }
  | { id: string; panel: string; action: 'load'; load: string; key: PanelLoadKey; value: number };

const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The page's request, checked; null when it isn't valid, or too old (or from the future). */
export function parsePanelSelfRequest(text: string, now: number): PanelSelfRequest | null {
  let r: unknown;
  try {
    r = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof r !== 'object' || r === null) return null;
  const o = r as Record<string, unknown>;
  if ((o.action !== 'set' && o.action !== 'mute' && o.action !== 'load') || typeof o.id !== 'string' || !ID.test(o.id)) return null;
  if (typeof o.at !== 'number' || !Number.isFinite(o.at) || now - o.at > REQUEST_MAX_AGE_MS || o.at - now > 5000) return null;
  if (typeof o.panel !== 'string' || !o.panel.trim() || o.panel.length > 64) return null;
  if (o.action === 'mute') {
    const which = o.which === undefined ? 'all' : o.which;
    return typeof o.on === 'boolean' && typeof which === 'string' && MUTE_WHICH.includes(which) ? { id: o.id, panel: o.panel, action: 'mute', on: o.on, which: which as MuteWhich, was: parseWas(o.was) } : null;
  }
  if (o.action === 'load') {
    return panelLoadProblem(o.load, o.key, o.value) ? null : { id: o.id, panel: o.panel, action: 'load', load: o.load as string, key: o.key as PanelLoadKey, value: o.value as number };
  }
  if (!isPanelSelfKey(o.key) || panelSelfProblem(o.key, o.value)) return null;
  return { id: o.id, panel: o.panel, action: 'set', key: o.key, value: o.value as number };
}

export interface PanelSelfSource {
  name: string;
  client: {
    isUp: boolean;
    ownConfig(key: string, value: number): Promise<{ before: number | null; now: number }>;
    loadConfig?(load: string, key: string, value: number): Promise<{ before: number | null; now: number }>;
  };
}

export interface PanelSelfOptions {
  /** The plugin's folder in Homebridge's storage. */
  dir: string;
  panels: () => PanelSelfSource[];
  log: Pick<Logging, 'info' | 'warn' | 'debug'>;
  /** The panels' own readings are looked at again after a change. */
  onChanged: () => void;
  /** A setting of a panel about to be written from the page (for the motion level keep-alive: told before the write, so the
   * panel turning reporting off isn't taken for its own timer and turned on again). */
  onBeforeSet?: (panel: string, key: PanelSelfKey, value: number) => void;
  pollMs?: number;
  now?: () => number;
}

export class PanelSelf {
  private readonly stateFile: string;
  private readonly requestFile: string;
  private readonly volumesFile: string;
  private readonly state: PanelSelfState;
  private saved: Record<string, SavedVolumes> = Object.create(null) as Record<string, SavedVolumes>;
  private timer: NodeJS.Timeout | undefined;
  private busy = false;
  private stopped = false;

  constructor(private readonly o: PanelSelfOptions) {
    this.stateFile = join(o.dir, PANEL_SELF_FILE);
    this.requestFile = join(o.dir, PANEL_SELF_REQUEST_FILE);
    this.volumesFile = join(o.dir, PANEL_VOLUMES_FILE);
    this.state = { updated: this.iso() };
    this.loadSaved();
  }

  private loadSaved(): void {
    const ok = (v: unknown): v is number | null => v === null || (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100);
    try {
      const parsed = JSON.parse(readFileSync(this.volumesFile, 'utf8')) as unknown;
      if (typeof parsed !== 'object' || parsed === null) return;
      for (const [panel, v] of Object.entries(parsed as Record<string, unknown>)) {
        const o = v as Partial<SavedVolumes> | null;
        if (panel !== '__proto__' && panel.length <= 64 && o && ok(o.mediaVolume) && ok(o.alertVolume) && (o.mediaVolume !== null || o.alertVolume !== null)) this.saved[panel] = { mediaVolume: o.mediaVolume, alertVolume: o.alertVolume };
      }
    } catch {
      // nothing saved yet, or not readable: then "Mute off" has nothing to put back
    }
  }

  private keepSaved(panel: string, v: SavedVolumes | null): void {
    if (v && (v.mediaVolume !== null || v.alertVolume !== null)) this.saved[panel] = v;
    else delete this.saved[panel];
    try {
      writePrivate(this.volumesFile, JSON.stringify(this.saved, null, 2) + '\n');
    } catch (err) {
      this.o.log.warn(`Panel settings: couldn't write ${this.volumesFile}: ${(err as Error).message}.`);
    }
  }

  private now(): number {
    return this.o.now ? this.o.now() : Date.now();
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  private save(): void {
    if (this.stopped) return;
    this.state.updated = this.iso();
    this.state.saved = this.saved;
    try {
      writePrivate(this.stateFile, JSON.stringify(this.state, null, 2) + '\n');
    } catch (err) {
      this.o.log.warn(`Panel settings: couldn't write ${this.stateFile}: ${(err as Error).message}.`);
    }
  }

  start(): void {
    this.save();
    this.timer = setInterval(() => {
      try {
        this.check();
      } catch (err) {
        this.o.log.debug(`Panel settings: checking the settings page's request failed: ${(err as Error).message}`);
      }
    }, this.o.pollMs ?? 2000);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  private check(): void {
    if (this.stopped || this.busy) return;
    const text = takeRequestText(this.requestFile);
    if (text === null) return;
    const req = parsePanelSelfRequest(text, this.now());
    if (!req) {
      this.o.log.debug("Panel settings: dropped an old or invalid request from the settings page.");
      // Said to the page when it can tell which request it was, so it doesn't wait for nothing.
      try {
        const id = (JSON.parse(text) as { id?: unknown }).id;
        if (typeof id === 'string' && ID.test(id)) {
          this.state.result = { id, ok: false, message: 'That request was too old or not valid, so it was dropped. Try again.', at: this.iso(), panel: '', key: '' };
          this.save();
        }
      } catch {
        // not even JSON
      }
      return;
    }
    this.busy = true;
    void this.change(req)
      .catch((err: unknown) => this.o.log.debug(`Panel settings: the change failed: ${(err as Error).message}`))
      .finally(() => {
        this.busy = false;
      });
  }

  private async change(req: PanelSelfRequest): Promise<void> {
    const say = (ok: boolean, message: string, value?: number, volumes?: { mediaVolume?: number; alertVolume?: number }): void => {
      this.state.result = { id: req.id, ok, message, at: this.iso(), panel: req.panel, key: req.action === 'mute' ? 'mute' : req.action === 'load' ? `${req.load}:${req.key}` : req.key, ...(value === undefined ? {} : { value }), ...(volumes ? { volumes } : {}) };
      this.save();
    };
    const panel = this.o.panels().find((p) => p.name === req.panel);
    if (!panel) return say(false, `There is no panel called "${req.panel}".`);
    if (!panel.client.isUp) return say(false, `${req.panel} is not connected, so nothing was changed.`);
    if (req.action === 'mute') return this.mute(req.panel, req.on, req.which, req.was, panel, say);
    if (req.action === 'load') return this.changeLoad(req, panel, say);
    const label = PANEL_SELF_RANGES[req.key].label;
    try {
      this.o.onBeforeSet?.(req.panel, req.key, req.value);
      const r = await panel.client.ownConfig(req.key, req.value);
      if ((req.key === 'mediaVolume' || req.key === 'alertVolume') && Object.hasOwn(this.saved, req.panel) && this.saved[req.panel][req.key] !== null) {
        // A volume set by hand replaces what an earlier mute remembered for it.
        this.keepSaved(req.panel, { ...this.saved[req.panel], [req.key]: null });
      }
      // An on/off setting says on or off, not 1 or 0.
      const shown = (v: number | null): string => (v === null ? 'unknown' : req.key === 'motionScore' ? (v === 1 ? 'on' : 'off') : String(v));
      this.o.log.info(`Panel settings: ${req.panel} ${label} changed from ${shown(r.before)} to ${shown(r.now)} (from the settings page).`);
      say(true, `${req.panel}: ${label} is now ${shown(r.now)}${r.before === null ? '' : ` (was ${shown(r.before)})`}.`, r.now);
      this.o.onChanged();
    } catch (err) {
      let message = (err as Error).message;
      // An agent installed before this setting existed refuses it: say what to do.
      if (refusalOf(err) === 'unsupported') message = 'the agent on this panel is too old for this setting: install it again on the Setup tab';
      this.o.log.warn(`Panel settings: ${req.panel} ${label} not changed: ${message}.`);
      say(false, `${req.panel}: ${label} was not changed (${message}).`);
    }
  }

  /** The dim range of one of the panel's own lights. */
  private async changeLoad(
    req: Extract<PanelSelfRequest, { action: 'load' }>,
    panel: PanelSelfSource,
    say: (ok: boolean, message: string, value?: number) => void,
  ): Promise<void> {
    const label = PANEL_LOAD_RANGES[req.key].label;
    if (!panel.client.loadConfig) return say(false, `${req.panel}: the agent on this panel cannot change a light's dim range (install it again on the Setup tab).`);
    try {
      const r = await panel.client.loadConfig(req.load, req.key, req.value);
      this.o.log.info(`Panel settings: ${req.panel} ${req.load} ${label} changed from ${r.before ?? 'unknown'} to ${r.now} (from the settings page).`);
      say(true, `${req.panel}: the ${label} is now ${r.now}${r.before === null ? '' : ` (was ${r.before})`}.`, r.now);
      this.o.onChanged();
    } catch (err) {
      const message = (err as Error).message;
      this.o.log.warn(`Panel settings: ${req.panel} ${req.load} ${label} not changed: ${message}.`);
      say(false, `${req.panel}: the ${label} was not changed (${message}).`);
    }
  }

  /** "Mute on": both volumes to 0, remembering what they were. "Mute off": both back to what they were. */
  private async mute(
    name: string,
    on: boolean,
    which: MuteWhich,
    was: WasVolumes,
    panel: PanelSelfSource,
    say: (ok: boolean, message: string, value?: number, volumes?: { mediaVolume?: number; alertVolume?: number }) => void,
  ): Promise<void> {
    const keys: readonly ('mediaVolume' | 'alertVolume')[] = which === 'media' ? ['mediaVolume'] : which === 'alert' ? ['alertVolume'] : ['mediaVolume', 'alertVolume'];
    const shown: { mediaVolume?: number; alertVolume?: number } = {};
    if (on) {
      // What an earlier, unfinished mute remembered is kept for a volume that is already 0 (it was not the real volume).
      const prev = Object.hasOwn(this.saved, name) ? this.saved[name] : undefined;
      const merged: SavedVolumes = prev ? { ...prev } : { mediaVolume: null, alertVolume: null };
      let mediaBefore: number | null = null;
      let current: 'mediaVolume' | 'alertVolume' = keys[0];
      const wasZero: Partial<Record<'mediaVolume' | 'alertVolume', boolean>> = {};
      try {
        for (const key of keys) {
          current = key;
          const r = await panel.client.ownConfig(key, 0);
          shown[key] = r.now;
          if (key === 'mediaVolume') mediaBefore = r.before;
          wasZero[key] = r.before === 0;
          // A volume that was already 0 is not remembered as 0 (unless an earlier mute remembered the real one).
          if (r.before !== null && r.before !== 0) merged[key] = r.before;
          // Written at once, so a restart in the middle of this still leaves something to put back.
          if (merged.mediaVolume !== null || merged.alertVolume !== null) this.keepSaved(name, merged);
        }
      } catch (err) {
        const message = (err as Error).message;
        let rest = '';
        // The panel may have written the 0 before the answer was lost: remember what the page showed for that volume.
        const hint = was[current];
        if (merged[current] === null && hint !== null && hint !== 0) {
          merged[current] = hint;
          rest = ` The ${current === 'mediaVolume' ? 'media' : 'alert'} volume may have changed: check it, and use Unmute to put it back.`;
        }
        if (keys.length > 1 && current !== 'mediaVolume' && mediaBefore !== null && mediaBefore !== 0 && shown.mediaVolume === 0) {
          try {
            shown.mediaVolume = (await panel.client.ownConfig('mediaVolume', mediaBefore)).now;
            merged.mediaVolume = prev?.mediaVolume ?? null;
          } catch {
            rest += ' The media volume is still 0: press Mute off to put it back.';
          }
        }
        this.keepSaved(name, merged);
        this.o.log.warn(`Panel settings: ${name} mute not done: ${message}.${rest}`);
        return say(false, `${name}: mute was not done (${message}).${rest}`, undefined, shown);
      }
      if (keys.every((k) => wasZero[k])) {
        this.keepSaved(name, prev ?? null);
        return say(true, `${name}: ${which === 'all' ? 'both volumes were' : which + ' volume was'} already 0.`, undefined, shown);
      }
      const remembered = keys.filter((k) => merged[k] !== null).map((k) => `${k === 'mediaVolume' ? 'media' : 'alert'} ${merged[k]}`).join(', ') || 'nothing (they were already 0)';
      this.o.log.info(`Panel settings: ${name} muted (${which === 'all' ? 'both volumes' : which + ' volume'}; they were ${remembered}).`);
      this.o.onChanged();
      return say(true, `${name}: ${which === 'all' ? 'muted' : which + ' volume muted'}. Unmuting puts back ${remembered}.`, undefined, shown);
    }
    const saved = Object.hasOwn(this.saved, name) ? this.saved[name] : undefined;
    if (!saved || keys.every((k) => saved[k] === null)) return say(false, `${name}: no earlier volumes are saved, so set the volumes by hand.`);
    const left: SavedVolumes = { ...saved };
    try {
      for (const key of keys) {
        const v = saved[key];
        if (v === null) continue;
        shown[key] = (await panel.client.ownConfig(key, v)).now;
        left[key] = null;
      }
    } catch (err) {
      const message = (err as Error).message;
      this.keepSaved(name, left);
      this.o.log.warn(`Panel settings: ${name} mute off not completed: ${message}.`);
      return say(false, `${name}: the volumes were not all put back (${message}). Press Mute off again.`, undefined, shown);
    }
    this.keepSaved(name, left);
    this.o.log.info(`Panel settings: ${name} unmuted (${which === 'all' ? 'both volumes' : which + ' volume'}).`);
    this.o.onChanged();
    say(true, `${name}: ${which === 'all' ? 'unmuted' : which + ' volume unmuted'}.`, undefined, shown);
  }
}
