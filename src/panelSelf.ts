// Changes to the settings of the panel itself (not of a switch): its motion thresholds, screen
// brightness, volumes and mute. The settings page asks, the plugin asks the panel's agent, which
// only writes the settings listed here, within their ranges, reads back and puts the old value
// back if it did not take (agent OWN_CONFIG_KEYS: the same list, checked again there).
//
// Like the other tabs, the page's server and the plugin share only Homebridge's storage folder:
//
//   panel-self.json          the plugin writes it: the answer to the last request
//   panel-self-request.json  the page writes it, the plugin takes it (and deletes it); one older
//                            than a minute is dropped
import type { Logging } from 'homebridge';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { REQUEST_MAX_AGE_MS, takeRequestText, writePrivate } from './limits.js';

export const PANEL_SELF_FILE = 'panel-self.json';
export const PANEL_SELF_REQUEST_FILE = 'panel-self-request.json';

export const PANEL_SELF_KEYS = ['motionLow', 'motionHigh', 'brightness', 'mediaVolume', 'alertVolume', 'muted'] as const;
export type PanelSelfKey = (typeof PANEL_SELF_KEYS)[number];

export const PANEL_SELF_RANGES: Record<PanelSelfKey, { min: number; max: number; label: string }> = {
  motionLow: { min: 0, max: 100, label: 'motion: no motion below' },
  motionHigh: { min: 0, max: 100, label: 'motion: motion above' },
  brightness: { min: 1, max: 15, label: 'screen brightness' },
  mediaVolume: { min: 0, max: 100, label: 'media volume' },
  alertVolume: { min: 0, max: 100, label: 'alert volume' },
  muted: { min: 0, max: 1, label: 'mute' },
};

export const isPanelSelfKey = (key: unknown): key is PanelSelfKey => typeof key === 'string' && (PANEL_SELF_KEYS as readonly string[]).includes(key);

export function panelSelfProblem(key: unknown, value: unknown): string | null {
  if (!isPanelSelfKey(key)) return "That isn't a setting of the panel this plugin changes.";
  const r = PANEL_SELF_RANGES[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < r.min || value > r.max) return `The ${r.label} must be a whole number from ${r.min} to ${r.max}.`;
  return null;
}

export interface PanelSelfState {
  updated: string;
  result?: { id: string; ok: boolean; message: string; at: string; panel: string; key: string; /** What the panel shows now, after a change that took. */ value?: number };
}

export interface PanelSelfRequest {
  id: string;
  panel: string;
  key: PanelSelfKey;
  value: number;
}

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
  if (o.action !== 'set' || typeof o.id !== 'string' || !ID.test(o.id)) return null;
  if (typeof o.at !== 'number' || !Number.isFinite(o.at) || now - o.at > REQUEST_MAX_AGE_MS || o.at - now > 5000) return null;
  if (typeof o.panel !== 'string' || !o.panel.trim() || o.panel.length > 64) return null;
  if (!isPanelSelfKey(o.key) || panelSelfProblem(o.key, o.value)) return null;
  return { id: o.id, panel: o.panel, key: o.key, value: o.value as number };
}

export interface PanelSelfSource {
  name: string;
  client: { isUp: boolean; ownConfig(key: string, value: number): Promise<{ before: number | null; now: number }> };
}

export interface PanelSelfOptions {
  /** The plugin's folder in Homebridge's storage. */
  dir: string;
  panels: () => PanelSelfSource[];
  log: Pick<Logging, 'info' | 'warn' | 'debug'>;
  /** The panels' own readings are looked at again after a change. */
  onChanged: () => void;
  pollMs?: number;
  now?: () => number;
}

export class PanelSelf {
  private readonly stateFile: string;
  private readonly requestFile: string;
  private readonly state: PanelSelfState;
  private timer: NodeJS.Timeout | undefined;
  private busy = false;
  private stopped = false;

  constructor(private readonly o: PanelSelfOptions) {
    this.stateFile = join(o.dir, PANEL_SELF_FILE);
    this.requestFile = join(o.dir, PANEL_SELF_REQUEST_FILE);
    this.state = { updated: this.iso() };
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
    try {
      rmSync(this.requestFile, { force: true });
    } catch {
      return;
    }
    if (!req) return;
    this.busy = true;
    void this.change(req).finally(() => {
      this.busy = false;
    });
  }

  private async change(req: PanelSelfRequest): Promise<void> {
    const label = PANEL_SELF_RANGES[req.key].label;
    const say = (ok: boolean, message: string, value?: number): void => {
      this.state.result = { id: req.id, ok, message, at: this.iso(), panel: req.panel, key: req.key, ...(value === undefined ? {} : { value }) };
      this.save();
    };
    const panel = this.o.panels().find((p) => p.name === req.panel);
    if (!panel) return say(false, `There is no panel called "${req.panel}".`);
    if (!panel.client.isUp) return say(false, `${req.panel} is not connected, so nothing was changed.`);
    try {
      const r = await panel.client.ownConfig(req.key, req.value);
      this.o.log.info(`Panel settings: ${req.panel} ${label} changed from ${r.before ?? 'unknown'} to ${r.now} (from the settings page).`);
      say(true, `${req.panel}: ${label} is now ${r.now}${r.before === null ? '' : ` (was ${r.before})`}.`, r.now);
      this.o.onChanged();
    } catch (err) {
      const message = (err as Error).message;
      this.o.log.warn(`Panel settings: ${req.panel} ${label} not changed: ${message}.`);
      say(false, `${req.panel}: ${label} was not changed (${message}).`);
    }
  }
}
