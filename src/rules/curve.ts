// The shape of a gradual change: how a brightness moves from one level to another as the change goes from 0 to 1.
// Two independent choices: the scale the movement is even on (equal percent steps, a straight percent line, or equal
// steps of perceived lightness) and an easing that bends time (slow start, slow end, both, or none).

export const SCALES = ['geometric', 'linear', 'lightness'] as const;
export const EASES = ['none', 'in', 'out', 'inOut'] as const;
export type Scale = (typeof SCALES)[number];
export type Ease = (typeof EASES)[number];

export const MIN_POWER = 1;
export const MAX_POWER = 6;
export const MIN_STEP_SECONDS = 5;
export const MAX_STEP_SECONDS = 120;
export const MAX_STEP_PERCENT = 20;

/** What the rules use when nothing is set: equal percent steps, no easing, a step about every 10 seconds. */
export interface Smoothing {
  scale: Scale;
  ease: Ease;
  /** How strongly an easing bends time (1 is none, 2 is gentle, 6 is very strong). */
  power: number;
  stepSeconds: number;
  /** The most one step may move the light, in percentage points; undefined: no limit (the last step always lands on the new level). */
  maxStep?: number;
}

export const DEFAULT_SMOOTHING: Smoothing = { scale: 'geometric', ease: 'none', power: 2, stepSeconds: 10 };

/** What a user sets: any of it, the rest from a wider default (the rule's own, then the global one, then the built-in). */
export type SmoothingSetting = Partial<Smoothing>;

export function easeTime(ease: Ease, power: number, t: number): number {
  const x = Math.min(1, Math.max(0, t));
  const p = Math.min(MAX_POWER, Math.max(MIN_POWER, power));
  if (ease === 'in') return Math.pow(x, p);
  if (ease === 'out') return 1 - Math.pow(1 - x, p);
  if (ease === 'inOut') return x < 0.5 ? 0.5 * Math.pow(2 * x, p) : 1 - 0.5 * Math.pow(2 * (1 - x), p);
  return x;
}

/** CIE 1976 lightness (0 to 100) of a brightness in percent, and back. */
function toLightness(percent: number): number {
  const y = Math.max(0, percent) / 100;
  return y > 0.008856 ? 116 * Math.cbrt(y) - 16 : 903.3 * y;
}
function fromLightness(l: number): number {
  const y = l > 8 ? Math.pow((l + 16) / 116, 3) : l / 903.3;
  return y * 100;
}

/** The level (1 to 100) a change from `from` to `to` has reached at `fraction` (0 to 1 of the time); 1 is exactly `to`. */
export function curveLevel(sm: Smoothing, from: number, to: number, fraction: number): number {
  if (fraction >= 1) return to;
  const t = easeTime(sm.ease, sm.power, fraction);
  const a = Math.max(1, from);
  const b = Math.max(1, to);
  let level: number;
  if (sm.scale === 'linear') level = a + (b - a) * t;
  else if (sm.scale === 'lightness') level = fromLightness(toLightness(a) + (toLightness(b) - toLightness(a)) * t);
  else level = a * Math.pow(b / a, t);
  return clampLevel(Math.round(level));
}

/** A level a command sends: kept between 1 % and 100 % (proved in proofs/rules, `clampLevel_*`). */
export function clampLevel(level: number): number {
  return Math.min(100, Math.max(1, level));
}

/**
 * One step of a gradual change with a largest step `cap` (percentage points; undefined: no limit): from the level the
 * light has (`have`) toward the level the curve wants now, at most `cap` away. Proved in proofs/rules (`capStep_*`).
 */
export function capStep(have: number, want: number, cap: number | undefined): number {
  return cap !== undefined && Math.abs(want - have) > cap ? have + Math.sign(want - have) * cap : want;
}

/** Fills in what is missing, from the most specific setting to the least. */
export function mergeSmoothing(...layers: Array<SmoothingSetting | undefined>): Smoothing {
  const out: Smoothing = { ...DEFAULT_SMOOTHING };
  for (const layer of [...layers].reverse()) {
    if (!layer) continue;
    if (layer.scale !== undefined) out.scale = layer.scale;
    if (layer.ease !== undefined) out.ease = layer.ease;
    if (layer.power !== undefined) out.power = layer.power;
    if (layer.stepSeconds !== undefined) out.stepSeconds = layer.stepSeconds;
    if (layer.maxStep !== undefined) out.maxStep = layer.maxStep;
  }
  return out;
}

/** Reads the settings of a rule or of the whole rules tab; anything not valid is left out with a message. */
export function parseSmoothing(raw: unknown, at: string, errors: string[]): SmoothingSetting | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push(`${at}.smoothing must be an object; it is left out`);
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  const blank = (v: unknown): boolean => v === undefined || v === null || v === '';
  const out: SmoothingSetting = {};
  if (!blank(r.scale)) {
    if (typeof r.scale === 'string' && (SCALES as readonly string[]).includes(r.scale)) out.scale = r.scale as Scale;
    else errors.push(`${at}.smoothing.scale must be one of ${SCALES.join(', ')}; it is left out`);
  }
  if (!blank(r.ease)) {
    if (typeof r.ease === 'string' && (EASES as readonly string[]).includes(r.ease)) out.ease = r.ease as Ease;
    else errors.push(`${at}.smoothing.ease must be one of ${EASES.join(', ')}; it is left out`);
  }
  if (!blank(r.power)) {
    if (typeof r.power === 'number' && r.power >= MIN_POWER && r.power <= MAX_POWER) out.power = r.power;
    else errors.push(`${at}.smoothing.power must be a number from ${MIN_POWER} to ${MAX_POWER}; it is left out`);
  }
  if (!blank(r.stepSeconds)) {
    if (typeof r.stepSeconds === 'number' && Number.isInteger(r.stepSeconds) && r.stepSeconds >= MIN_STEP_SECONDS && r.stepSeconds <= MAX_STEP_SECONDS) out.stepSeconds = r.stepSeconds;
    else errors.push(`${at}.smoothing.stepSeconds must be a whole number from ${MIN_STEP_SECONDS} to ${MAX_STEP_SECONDS}; it is left out`);
  }
  if (!blank(r.maxStep)) {
    if (typeof r.maxStep === 'number' && Number.isInteger(r.maxStep) && r.maxStep >= 1 && r.maxStep <= MAX_STEP_PERCENT) out.maxStep = r.maxStep;
    else errors.push(`${at}.smoothing.maxStep must be a whole number from 1 to ${MAX_STEP_PERCENT}; it is left out`);
  }
  return Object.keys(out).length ? out : undefined;
}
