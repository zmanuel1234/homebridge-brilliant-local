// The motion rules in the plugin's settings (config.schema.json), checked, and then matched to
// the real lights and sensors. Like the rest of the settings, they are checked again here because
// config.json can be edited by hand: every problem is reported, and what it concerns is left out.
import type { NamedAddress } from '../config.js';
import { mergeSmoothing, parseSmoothing, type SmoothingSetting } from './curve.js';
import { MAX_RAMP_MINUTES, parseClock, type LightMode, type LightRule, type Profile, type TimeWindow } from './engine.js';

export const DEFAULT_HOLD_MINUTES = 5;
export const MIN_HOLD_MINUTES = 0.5;
export const MAX_HOLD_MINUTES = 720;

export type WhenSetting = 'always' | 'sun' | 'day' | 'clock';

export interface ProfileSetting {
  name: string;
  /** Sensors by name or mesh address. */
  sensors: Array<string | number>;
  when: WhenSetting;
  from: string;
  to: string;
  brightness: number;
  /** Days of the week it applies on, 0 Sunday to 6 Saturday; undefined: every day. */
  days?: number[];
  /** Quiet time for motion that falls in this profile, in minutes; undefined: the rule's. */
  holdMinutes?: number;
}

export interface LightRuleSetting {
  /** The light by name or mesh address. */
  light: string | number;
  /** Dim before off: the brightness (1 to 99) to go to when the quiet time is up, and for how many seconds (5 to 300). */
  dimPercent?: number;
  dimSeconds?: number;
  /** Gradual change: minutes (1 to 60) a light that is on takes to move to the brightness of a new time line; undefined: no change of a light that is on. */
  rampMinutes?: number;
  rampHand?: boolean;
  /** How this rule's gradual change moves; what is not set comes from the rules tab's own setting, then the built-in default. */
  smoothing?: SmoothingSetting;
  /** More lights that follow the same rule, each switched on and off by itself. */
  alsoLights?: Array<string | number>;
  mode: LightMode;
  holdMinutes: number;
  offAfterManual: boolean;
  /** Minutes the light stays off after it was switched off by hand, whatever the motion; undefined: until the area has been quiet for the quiet time. */
  stayOffMinutes?: number;
  /**
   * When the light is switched on by hand: set it to the brightness of the profile that fits the time (`handOnFollowsProfile`),
   * else to `handOnPercent` (1 to 100); neither: leave it as it comes.
   */
  handOnPercent?: number;
  handOnFollowsProfile?: boolean;
  /** Preview only: the rule says what it would do and switches nothing. */
  preview: boolean;
  profiles: ProfileSetting[];
}

export interface MotionRulesSettings {
  enabled: boolean;
  /** Where the Pi is, when the time zone's reference point isn't good enough. Both or neither. */
  latitude: number | null;
  longitude: number | null;
  rules: LightRuleSetting[];
  /** The default way a gradual change moves, for every rule that doesn't set its own. */
  smoothing?: SmoothingSetting;
  /**
   * Names of motion inputs: each is a switch in Home that something else (a Home automation on another HomeKit sensor)
   * turns on to say "motion". A rule uses it as a sensor by its name. Read when the plugin starts.
   */
  inputs: string[];
}

export const MAX_INPUTS = 16;
export const NO_RULES: MotionRulesSettings = { enabled: false, latitude: null, longitude: null, rules: [], inputs: [] };

/** Not filled in: the form may save a cleared field as nothing, null or an empty string. */
const blank = (v: unknown): boolean => v === undefined || v === null || v === '';
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);
const isMeshAddress = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 0x7fff;

/** A name or an address as the settings form gives it ("12" is the address 12). */
function reference(v: unknown): string | number | undefined {
  if (typeof v === 'number') return isMeshAddress(v) ? v : undefined;
  const t = text(v);
  if (!t) return undefined;
  return /^\d+$/.test(t) && isMeshAddress(Number(t)) ? Number(t) : t;
}

function profile(raw: unknown, at: string, index: number, errors: string[]): ProfileSetting | null {
  if (raw === null || (isObject(raw) && Object.keys(raw).length === 0)) return null; // a blank row from the form
  if (!isObject(raw)) {
    errors.push(`${at} must be an object`);
    return null;
  }
  const sensors: Array<string | number> = [];
  if (raw.sensors !== undefined && !Array.isArray(raw.sensors)) errors.push(`${at}.sensors must be a list`);
  for (const s of Array.isArray(raw.sensors) ? raw.sensors : []) {
    const ref = reference(s);
    if (ref !== undefined) sensors.push(ref);
    else if (s !== null && s !== '') errors.push(`${at}.sensors: ${JSON.stringify(s)} is not a sensor's name or address`);
  }
  if (!sensors.length) {
    errors.push(`${at}: list at least one sensor`);
    return null;
  }
  const when = blank(raw.when) ? 'always' : raw.when;
  if (when !== 'always' && when !== 'sun' && when !== 'day' && when !== 'clock') {
    errors.push(`${at}.when must be always, sun, day or clock`);
    return null;
  }
  const from = text(raw.from) ?? '';
  const to = text(raw.to) ?? '';
  if (when === 'clock' && (parseClock(from) === null || parseClock(to) === null)) {
    errors.push(`${at}: a clock window needs "from" and "to" as HH:MM (such as 19:00 and 06:00)`);
    return null;
  }
  if (when === 'clock' && parseClock(from) === parseClock(to)) {
    errors.push(`${at}: "from" and "to" are the same time; use "always" for all day`);
    return null;
  }
  let brightness = 100;
  if (!blank(raw.brightness)) {
    if (Number.isInteger(raw.brightness) && (raw.brightness as number) >= 1 && (raw.brightness as number) <= 100) brightness = raw.brightness as number;
    else errors.push(`${at}.brightness must be a whole number from 1 to 100; using 100`);
  }
  let holdMinutes: number | undefined;
  if (!blank(raw.holdMinutes)) {
    const h = raw.holdMinutes;
    if (typeof h === 'number' && Number.isFinite(h) && h >= MIN_HOLD_MINUTES && h <= MAX_HOLD_MINUTES) holdMinutes = h;
    else errors.push(`${at}.holdMinutes must be from ${MIN_HOLD_MINUTES} to ${MAX_HOLD_MINUTES}; using the rule's quiet time`);
  }
  let days: number[] | undefined;
  if (!blank(raw.days)) {
    if (!Array.isArray(raw.days)) errors.push(`${at}.days must be a list of 0 (Sunday) to 6 (Saturday); using every day`);
    else {
      const ok = raw.days.filter((d: unknown): d is number => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6);
      if (ok.length !== raw.days.length) errors.push(`${at}.days: only whole numbers 0 (Sunday) to 6 (Saturday) count`);
      const unique = [...new Set(ok)].sort((a, b) => a - b);
      if (unique.length > 0 && unique.length < 7) days = unique;
      else if (unique.length === 0 && raw.days.length > 0) errors.push(`${at}.days has no valid day; using every day`);
    }
  }
  return { name: text(raw.name) ?? `Profile ${index + 1}`, sensors, when, from, to, brightness, ...(days ? { days } : {}), ...(holdMinutes !== undefined ? { holdMinutes } : {}) };
}

function rule(raw: unknown, at: string, errors: string[]): LightRuleSetting | null {
  if (raw === null || (isObject(raw) && Object.keys(raw).length === 0)) return null;
  if (!isObject(raw)) {
    errors.push(`${at} must be an object`);
    return null;
  }
  if (isObject(raw) && raw.light === undefined && raw.profiles === undefined) return null; // a blank row from the form
  const light = reference(raw.light);
  if (light === undefined) {
    errors.push(`${at}: the light's name or address is missing`);
    return null;
  }
  let mode: LightMode = 'auto';
  if (!blank(raw.mode)) {
    if (raw.mode === 'auto' || raw.mode === 'vacancy' || raw.mode === 'onOnly') mode = raw.mode;
    else errors.push(`${at}.mode must be auto, vacancy or onOnly; using auto`);
  }
  let holdMinutes = DEFAULT_HOLD_MINUTES;
  if (!blank(raw.holdMinutes)) {
    const h = raw.holdMinutes;
    if (typeof h === 'number' && Number.isFinite(h) && h >= MIN_HOLD_MINUTES && h <= MAX_HOLD_MINUTES) holdMinutes = h;
    else errors.push(`${at}.holdMinutes must be from ${MIN_HOLD_MINUTES} to ${MAX_HOLD_MINUTES}; using ${DEFAULT_HOLD_MINUTES}`);
  }
  let stayOffMinutes: number | undefined;
  if (!blank(raw.stayOffMinutes)) {
    const s = raw.stayOffMinutes;
    if (typeof s === 'number' && Number.isFinite(s) && s >= MIN_HOLD_MINUTES && s <= MAX_HOLD_MINUTES) stayOffMinutes = s;
    else errors.push(`${at}.stayOffMinutes must be from ${MIN_HOLD_MINUTES} to ${MAX_HOLD_MINUTES}; waiting for the quiet time instead`);
  }
  let handOnPercent: number | undefined;
  if (!blank(raw.handOnPercent)) {
    const h = raw.handOnPercent;
    if (typeof h === 'number' && Number.isInteger(h) && h >= 1 && h <= 100) handOnPercent = h;
    else errors.push(`${at}.handOnPercent must be a whole number from 1 to 100; the level of a hand switch-on is left alone`);
  }
  const handOnFollowsProfile = raw.handOnFollowsProfile === true;
  if (raw.profiles !== undefined && !Array.isArray(raw.profiles)) {
    errors.push(`${at}.profiles must be a list`);
    return null;
  }
  const profiles: ProfileSetting[] = [];
  (Array.isArray(raw.profiles) ? raw.profiles : []).forEach((p: unknown, i: number) => {
    const parsed = profile(p, `${at}.profiles[${i}]`, i, errors);
    if (parsed) profiles.push(parsed);
  });
  if (!profiles.length) {
    errors.push(`${at}: a rule needs at least one profile (the sensors that switch the light on, and when)`);
    return null;
  }
  const alsoLights: Array<string | number> = [];
  if (raw.alsoLights !== undefined && !Array.isArray(raw.alsoLights)) errors.push(`${at}.alsoLights must be a list`);
  for (const l of Array.isArray(raw.alsoLights) ? raw.alsoLights : []) {
    const ref = reference(l);
    if (ref !== undefined) alsoLights.push(ref);
    else if (l !== null && l !== '') errors.push(`${at}.alsoLights: ${JSON.stringify(l)} is not a light's name or address`);
  }
  let dimPercent: number | undefined;
  let dimSeconds: number | undefined;
  if (!blank(raw.dimPercent)) {
    const d = raw.dimPercent;
    if (typeof d === 'number' && Number.isInteger(d) && d >= 1 && d <= 99) dimPercent = d;
    else errors.push(`${at}.dimPercent must be a whole number from 1 to 99; dimming before off is left out`);
  }
  if (dimPercent !== undefined) {
    const d = raw.dimSeconds;
    if (blank(d)) dimSeconds = 30;
    else if (typeof d === 'number' && Number.isFinite(d) && d >= 5 && d <= 300) dimSeconds = d;
    else {
      dimSeconds = 30;
      errors.push(`${at}.dimSeconds must be from 5 to 300; using 30`);
    }
  }
  let rampMinutes: number | undefined;
  if (!blank(raw.rampMinutes)) {
    const m = raw.rampMinutes;
    if (typeof m === 'number' && Number.isInteger(m) && m >= 1 && m <= MAX_RAMP_MINUTES) rampMinutes = m;
    else errors.push(`${at}.rampMinutes must be a whole number from 1 to ${MAX_RAMP_MINUTES}; the gradual change is left out`);
  }
  const smoothing = parseSmoothing(raw.smoothing, at, errors);
  if (rampMinutes === undefined && (raw.rampHand === true || smoothing)) errors.push(`${at}: "rampHand" and "smoothing" only work with "rampMinutes" (the change time); ignored.`);
  return { light, ...(alsoLights.length ? { alsoLights } : {}), ...(rampMinutes !== undefined ? { rampMinutes } : {}), ...(rampMinutes !== undefined && raw.rampHand === true ? { rampHand: true } : {}), ...(rampMinutes !== undefined && smoothing ? { smoothing } : {}), ...(dimPercent !== undefined ? { dimPercent, dimSeconds } : {}), mode, holdMinutes, offAfterManual: raw.offAfterManual === true, ...(stayOffMinutes !== undefined ? { stayOffMinutes } : {}), ...(handOnPercent !== undefined ? { handOnPercent } : {}), ...(handOnFollowsProfile ? { handOnFollowsProfile } : {}), preview: raw.preview === true, profiles };
}

export function parseMotionRules(raw: unknown, errors: string[]): MotionRulesSettings {
  if (raw === undefined) return NO_RULES;
  if (!isObject(raw)) {
    errors.push('motionRules must be an object');
    return NO_RULES;
  }
  let latitude: number | null = null;
  let longitude: number | null = null;
  const lat = raw.latitude;
  const lon = raw.longitude;
  if ((lat !== undefined && lat !== null) || (lon !== undefined && lon !== null)) {
    if (typeof lat === 'number' && typeof lon === 'number' && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
      latitude = lat;
      longitude = lon;
    } else errors.push('motionRules: latitude (-90 to 90) and longitude (-180 to 180) must be given together; using the time zone instead');
  }
  if (raw.rules !== undefined && !Array.isArray(raw.rules)) errors.push('motionRules.rules must be a list');
  const rules: LightRuleSetting[] = [];
  (Array.isArray(raw.rules) ? raw.rules : []).forEach((r: unknown, i: number) => {
    const parsed = rule(r, `motionRules.rules[${i}]`, errors);
    if (parsed) rules.push(parsed);
  });
  const inputs: string[] = [];
  if (raw.inputs !== undefined && !Array.isArray(raw.inputs)) errors.push('motionRules.inputs must be a list of names');
  for (const entry of Array.isArray(raw.inputs) ? raw.inputs : []) {
    if (blank(entry)) continue;
    const name = text(isObject(entry) ? entry.name : entry);
    if (name === undefined) errors.push(`motionRules.inputs: ${JSON.stringify(entry)} is not a name`);
    else if (inputs.some((n) => n.toLowerCase() === name.toLowerCase())) errors.push(`motionRules.inputs: "${name}" is listed twice; once is enough`);
    else if (inputs.length >= MAX_INPUTS) errors.push(`motionRules.inputs: at most ${MAX_INPUTS} inputs; "${name}" is left out`);
    else inputs.push(name);
  }
  const smoothing = parseSmoothing(raw.smoothing, 'motionRules', errors);
  return { enabled: raw.enabled === true, latitude, longitude, rules, inputs, ...(smoothing ? { smoothing } : {}) };
}

/** What the rules can be matched against: the plugin's lights and the switches that report motion. */
export interface Directory {
  lights: NamedAddress[];
  sensors: Array<{ address: number; name: string; brilliant: string | null }>;
  /** Other names a switch goes by (its motion sensor's name in Home). */
  extraNames?: NamedAddress[];
}

export interface ResolvedRules {
  rules: LightRule[];
  problems: string[];
}

const key = (name: string) => name.trim().toLowerCase();

/** Names (and addresses) to mesh addresses. A name that two switches share is refused rather than guessed. */
function lookup(entries: Array<{ address: number; names: string[] }>, what: { all: string; one: string }): (ref: string | number) => { address: number } | { problem: string } {
  const byName = new Map<string, Set<number>>();
  const known = new Set<number>();
  for (const e of entries) {
    known.add(e.address);
    for (const n of e.names) {
      if (!n) continue;
      const set = byName.get(key(n)) ?? new Set<number>();
      set.add(e.address);
      byName.set(key(n), set);
    }
  }
  return (ref) => {
    if (typeof ref === 'number' && ref < 0) return { problem: `${ref} isn't an address: use the panel's light or sensor by its name` };
    if (typeof ref === 'number') return known.has(ref) ? { address: ref } : { problem: `address ${ref} isn't one of ${what.all}` };
    const found = byName.get(key(ref));
    if (!found) return { problem: `"${ref}" isn't the name of ${what.one}` };
    if (found.size > 1) return { problem: `"${ref}" is the name of more than one of ${what.all}; use its address, or rename one of them` };
    return { address: [...found][0] };
  };
}

export function resolveRules(settings: MotionRulesSettings, dir: Directory): ResolvedRules {
  const problems: string[] = [];
  const lightIds = lookup(
    dir.lights.map((l) => ({
      address: l.address,
      names: [l.name, dir.sensors.find((s) => s.address === l.address)?.brilliant ?? ''],
    })),
    { all: "the plugin's lights", one: 'a light' },
  );
  const sensorIds = lookup(
    dir.sensors.map((s) => ({
      address: s.address,
      names: [
        s.name,
        s.brilliant ?? '',
        dir.lights.find((l) => l.address === s.address)?.name ?? '',
        ...(dir.extraNames ?? []).filter((n) => n.address === s.address).map((n) => n.name),
      ],
    })),
    { all: 'the switches', one: 'a switch' },
  );
  const rules: LightRule[] = [];
  const seen = new Set<number>();
  settings.rules.forEach((r, i) => {
    const at = `motionRules.rules[${i}]`;
    const profiles: Profile[] = [];
    r.profiles.forEach((p, j) => {
      const addresses: number[] = [];
      for (const ref of p.sensors) {
        const s = sensorIds(ref);
        if ('problem' in s) problems.push(`${at}.profiles[${j}]: ${s.problem}; sensor left out`);
        else if (!addresses.includes(s.address)) addresses.push(s.address);
      }
      if (!addresses.length) {
        problems.push(`${at}.profiles[${j}]: none of its sensors was found; profile left out`);
        return;
      }
      const when: TimeWindow = p.when === 'clock' ? { kind: 'clock', from: p.from, to: p.to } : { kind: p.when };
      profiles.push({ name: p.name, sensors: addresses, when, brightness: p.brightness, ...(p.days ? { days: [...p.days] } : {}), ...(p.holdMinutes !== undefined ? { holdSeconds: Math.round(p.holdMinutes * 60) } : {}) });
    });
    for (const ref of [r.light, ...(r.alsoLights ?? [])]) {
      const light = lightIds(ref);
      if ('problem' in light) {
        problems.push(`${at}: ${light.problem}; this light is left out`);
        continue;
      }
      if (seen.has(light.address)) {
        problems.push(`${at}: the light ${JSON.stringify(ref)} already has a rule; this one is left out (put all its profiles in the first)`);
        continue;
      }
      if (!profiles.length) {
        problems.push(`${at}: no profile is left, so the rule for ${JSON.stringify(ref)} is left out`);
        continue;
      }
      seen.add(light.address);
      const name = dir.lights.find((l) => l.address === light.address)?.name ?? String(ref);
      if (r.mode === 'vacancy' && r.rampMinutes !== undefined) problems.push(`${at}: a gradual change doesn't apply to a vacancy rule; ignored`);
      rules.push({ light: light.address, name, mode: r.mode, holdSeconds: Math.round(r.holdMinutes * 60), offAfterManual: r.offAfterManual, ...(r.stayOffMinutes !== undefined ? { stayOffSeconds: Math.round(r.stayOffMinutes * 60) } : {}), ...(r.mode !== 'vacancy' && (r.handOnFollowsProfile === true || r.handOnPercent !== undefined) ? { handOn: { follow: r.handOnFollowsProfile === true, ...(r.handOnPercent !== undefined ? { percent: r.handOnPercent } : {}) } } : {}), preview: r.preview, ...(r.rampMinutes !== undefined && r.mode !== 'vacancy' ? { rampMinutes: r.rampMinutes, ...(r.rampHand === true ? { rampHand: true } : {}), ...(r.smoothing || settings.smoothing ? { smoothing: mergeSmoothing(r.smoothing, settings.smoothing) } : {}) } : {}), ...(r.dimPercent !== undefined ? { dim: { percent: r.dimPercent, seconds: r.dimSeconds ?? 30 } } : {}), profiles: profiles.map((p) => ({ ...p, sensors: [...p.sensors] })) });
    }
  });
  return { rules, problems };
}
