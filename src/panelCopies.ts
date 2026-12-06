// The panels keep their own copy of a few of each mesh switch's settings (its motion thresholds, its
// status light brightness, and a light's dim range). When the plugin changes a switch it changes the
// panels' copy too, so the Brilliant app, the panels and the switch agree. Experimental: the agent
// on the panel finds the right entries by the switch's name in the Brilliant app and the start of its
// id, and only ever writes these five settings within these ranges.
import type { PanelClient } from './panels/client.js';
import { RANGES } from './ranges.js';

export const PANEL_KEYS = ['motionLow', 'motionHigh', 'led', 'dimMin', 'dimMax'] as const;
export type PanelKey = (typeof PANEL_KEYS)[number];

export const PANEL_RANGES: Record<PanelKey, { min: number; max: number; label: string }> = {
  motionLow: { ...RANGES.motionThreshold, label: 'motion: no motion below' },
  motionHigh: { ...RANGES.motionThreshold, label: 'motion: motion above' },
  led: RANGES.statusLight,
  dimMin: { ...RANGES.dimMin, label: 'minimum dim level' },
  dimMax: { ...RANGES.dimMax, label: 'maximum dim level' },
};

export const isPanelKey = (key: unknown): key is PanelKey => typeof key === 'string' && (PANEL_KEYS as readonly string[]).includes(key);

export function panelValueProblem(key: unknown, value: unknown): string | null {
  if (!isPanelKey(key)) return "That isn't a setting the panels' copy has.";
  const r = PANEL_RANGES[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < r.min || value > r.max) return `The ${r.label} must be a whole number from ${r.min} to ${r.max}.`;
  return null;
}

export interface PanelSource {
  name: string;
  client: Pick<PanelClient, 'isUp' | 'meshConfig'>;
}

export interface CopyResult {
  ok: boolean;
  /** One sentence for the settings page. */
  message: string;
  /** What the first panel that answered had before. */
  before: number | null;
}

export interface PanelCopiesOptions {
  panels: () => PanelSource[];
  /** The switch's name in the Brilliant app (from the keys file), or null if unknown. */
  brilliantName: (address: number) => string | null;
  log: { info: (m: string) => void; warn: (m: string) => void };
}

export class PanelCopies {
  constructor(private readonly o: PanelCopiesOptions) {}

  /** Changes one setting of the panels' copy of a switch, on every panel that is connected. Never throws. */
  async write(address: number, key: PanelKey, value: number): Promise<CopyResult> {
    const problem = panelValueProblem(key, value);
    if (problem) return { ok: false, message: problem, before: null };
    const name = this.o.brilliantName(address);
    if (!name) return { ok: false, message: "This switch has no name from the keys file, so its copy on the panels can't be found.", before: null };
    const panels = this.o.panels().filter((p) => p.client.isUp);
    if (!panels.length) return { ok: false, message: 'No panel is connected, so its copy was not changed.', before: null };
    const done: string[] = [];
    const failed: string[] = [];
    let before: number | null = null;
    for (const p of panels) {
      try {
        const r = await p.client.meshConfig(name, key, value);
        if (before === null) before = r.before;
        done.push(p.name);
      } catch (err) {
        failed.push(`${p.name}: ${(err as Error).message}`);
      }
    }
    if (done.length) this.o.log.info(`Panels: "${name}" ${PANEL_RANGES[key].label} set to ${value} on ${done.join(' and ')} (experimental).`);
    for (const f of failed) this.o.log.warn(`Panels: couldn't change "${name}" ${PANEL_RANGES[key].label} (${f}).`);
    const parts = [done.length ? `The panels' copy was changed on ${done.join(' and ')}.` : '', failed.length ? `The panels' copy was not changed (${failed.join('; ')}).` : ''];
    return { ok: failed.length === 0 && done.length > 0, message: parts.filter(Boolean).join(' '), before };
  }
}
