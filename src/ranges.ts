// The range of every setting this plugin may write: one table, used by the plugin's own checks, the
// settings page (through the generated public/ranges.js) and, in a test, compared with the panel
// agent's table (which runs on the panel and keeps its own, as a second check). To add or change a
// range, change it here, run `npm run gen:ranges`, and update the agent's table if the panel writes it.
export interface Range {
  min: number;
  max: number;
  /** What it is called in messages ("The motion threshold must be …"). */
  label: string;
}

export const RANGES = {
  /** A switch's or a panel's motion thresholds ("no motion below", "motion above"). The Brilliant app shows 0-100; switches read higher. */
  motionThreshold: { min: 0, max: 255, label: 'motion threshold' },
  /** A switch's status light, as the switch keeps it (the app shows a tenth of this). */
  statusLight: { min: 0, max: 1000, label: 'status light brightness' },
  /** The status light on the app's own scale, as the settings page shows it. */
  statusLightApp: { min: 0, max: 100, label: 'status light brightness' },
  /** A light's lowest and highest dim level, in the panels' own units (1000 = 100 %). Each may be anywhere on the scale; the lowest must stay below the highest, which the panel agent checks. */
  dimMin: { min: 0, max: 1000, label: 'lowest dim level' },
  dimMax: { min: 0, max: 1000, label: 'highest dim level' },
  /** A panel's screen brightness. */
  screenBrightness: { min: 1, max: 15, label: 'screen brightness' },
  /** Whether a panel reports its motion sensor's level (its own "enable_pir_motion_score"): 0 off, Brilliant's default; 1 on. */
  motionLevelReporting: { min: 0, max: 1, label: 'motion level reporting' },
  /** A panel's media and alert volume. */
  volume: { min: 0, max: 100, label: 'volume' },
  /** Motion filtering experiments (Tuning tab). */
  motionMinSamples: { min: 1, max: 200, label: 'motion minimum samples' },
  motionMedianFilter: { min: 1, max: 9, label: 'motion median filter' },
} as const satisfies Record<string, Range>;

export type RangeName = keyof typeof RANGES;

/** The text of public/ranges.js: the table for the settings page, which can't import the plugin's code. */
export function rangesScript(): string {
  return `// Generated from src/ranges.ts by \`npm run gen:ranges\`: do not edit by hand.
(function (root) {
  'use strict';
  root.BrilliantRanges = ${JSON.stringify(RANGES, null, 2).replace(/\n/g, '\n  ')};
})(typeof window !== 'undefined' ? window : globalThis);
`;
}
