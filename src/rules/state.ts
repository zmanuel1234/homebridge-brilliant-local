import type { LightMotionEntry } from '../panels/client.js';

// What the settings page's Rules tab shows. Like the other tabs, the page's server and the plugin
// share only Homebridge's storage folder, so the plugin writes this small file there and the page
// reads it. It holds names and the rules' own state; no keys, no coordinates and no addresses of the home.
export const RULES_FILE = 'motion-rules.json';

export interface RulesState {
  updated: string;
  /** Whether the rules are turned on in the settings. */
  enabled: boolean;
  /** The lights and sensors a rule can use, by the names the plugin gives them. */
  /** `name` is the one the page shows; `names` is every name the settings may use for it (the plugin accepts any of them). */
  lights: Array<{ address: number; name: string; names: string[] }>;
  sensors: Array<{ address: number; name: string; names: string[] }>;
  /** What each running rule has done lately, in words. */
  rules: Array<{ light: number; name: string; on: boolean | null; waiting: boolean; lastDecision: string | null; /** Preview only: `on` is then what the light would be, not what it is. */ preview: boolean; /** The last few decisions, newest first. */ activity: string[]; warning: boolean }>;
  /** Every record the panels hold, as read (where each is stored, and what it says). */
  records: LightMotionEntry[];
  /** What the panels say about Brilliant's own motion lighting, per light (by mesh address). A light that isn't listed: unknown. */
  brilliant: Array<{ light: number; active: boolean; on: boolean; off: boolean; seconds: number | null; limited: boolean; windows: Array<{ days: number[]; ranges: Array<{ start: number | null; end: number | null; startType: number | null; endType: number | null }> }> }>;
  /** Things in the settings the rules couldn't use (an unknown light or sensor, and so on). */
  problems: string[];
  /** Where sunset and sunrise come from, in words (null when no rule uses them). */
  sun: string | null;
}
