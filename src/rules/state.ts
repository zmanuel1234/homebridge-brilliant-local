import { REQUEST_MAX_AGE_MS } from '../limits.js';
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
  /** The last motion events seen by the sensors and inputs the rules use, newest first (`at` in ms since 1970). */
  motion: Array<{ at: number; source: string; light: string; outcome: string; count: number }>;
  /** Every record the panels hold, as read (where each is stored, and what it says). */
  records: LightMotionEntry[];
  /** What the panels say about Brilliant's own motion lighting, per light (by mesh address). A light that isn't listed: unknown. */
  brilliant: Array<{ light: number; active: boolean; on: boolean; off: boolean; seconds: number | null; limited: boolean; windows: Array<{ days: number[]; ranges: Array<{ start: number | null; end: number | null; startType: number | null; endType: number | null }> }> }>;
  /** Things in the settings the rules couldn't use (an unknown light or sensor, and so on). */
  problems: string[];
  /** Where sunset and sunrise come from, in words (null when no rule uses them). */
  sun: string | null;
}

/** The page's "Test this rule" button leaves this file; the plugin takes it within a second. */
export const RULES_TEST_FILE = 'rules-test-request.json';
const TEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The lights (mesh addresses) a test request names, or null when the text isn't a fresh, plain request. */
export function parseRulesTestRequest(text: string, now: number): { id: string; lights: number[] } | null {
  let r: unknown;
  try {
    r = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof r !== 'object' || r === null) return null;
  const o = r as Record<string, unknown>;
  if (typeof o.id !== 'string' || !TEST_ID.test(o.id)) return null;
  if (typeof o.at !== 'number' || !Number.isFinite(o.at) || now - o.at > REQUEST_MAX_AGE_MS || o.at - now > 5000) return null;
  if (!Array.isArray(o.lights) || o.lights.length === 0 || o.lights.length > 32) return null;
  if (!o.lights.every((l) => typeof l === 'number' && Number.isInteger(l) && l >= -0xffff && l <= 0xffff)) return null;
  return { id: o.id, lights: [...new Set(o.lights as number[])] };
}
