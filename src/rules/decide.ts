// The motion rules' decisions to switch a light on or off, as pure functions of what the engine knows. The engine
// (engine.ts) calls them and carries them out; proofs/rules/RulesProofs.lean proves them, and test/proofs-vectors
// checks these functions give the same answers as the proved models (see proofs/README.md).

export type Mode = 'auto' | 'vacancy' | 'onOnly';
export type Origin = 'rule' | 'manual' | null;

/** Whether the rules may switch the light off at all: they switched it on, or it is a vacancy rule, or "also when on by hand". */
export function mayTurnOff(mode: Mode, origin: Origin, offAfterManual: boolean): boolean {
  return origin === 'rule' || mode === 'vacancy' || offAfterManual;
}

/**
 * Whether the wait after a switch-off by someone else is over: the fixed stay-off time if the rule has one, else the
 * quiet time since that switch-off and since the last motion.
 */
export function blockOver(blockFixed: number | null, blockedAt: number, lastMotion: number, hold: number, now: number): boolean {
  return blockFixed !== null ? now - blockedAt >= blockFixed : now - Math.max(lastMotion, blockedAt) >= hold;
}

export interface OffInput {
  on: boolean | null;
  busy: boolean;
  now: number;
  retryAt: number;
  mode: Mode;
  origin: Origin;
  offAfterManual: boolean;
  lastMotion: number;
  onSince: number;
  hold: number;
  /** When it was dimmed before going off, or null. */
  dimmedAt: number | null;
  /** How long it stays dimmed before it goes off. */
  dimMs: number;
}

/**
 * What the rules' look (`tick`) does about switching a light off: nothing; `undim` (someone moved while it was
 * dimmed: back to its level); `offAfterDim` (dimmed long enough: off); or `due` (the quiet time is over: ask the
 * light, then dim or switch off, see `dueStep`).
 */
export function offStep(i: OffInput): 'none' | 'undim' | 'offAfterDim' | 'due' {
  if (i.on !== true || i.busy || i.now < i.retryAt || i.mode === 'onOnly') return 'none';
  if (!mayTurnOff(i.mode, i.origin, i.offAfterManual)) return 'none';
  const quiet = i.now - Math.max(i.lastMotion, i.onSince);
  if (i.dimmedAt !== null) {
    if (quiet < i.hold) return 'undim';
    return i.now - i.dimmedAt >= i.dimMs ? 'offAfterDim' : 'none';
  }
  return quiet >= i.hold ? 'due' : 'none';
}

/** When the quiet time is over: dim first if the rule dims and its dim level is below the light's level, else off. */
export function dueStep(dimPercent: number | undefined, level: number | null): 'dim' | 'off' {
  return dimPercent !== undefined && level !== null && dimPercent < level ? 'dim' : 'off';
}

export interface OnInput {
  mode: Mode;
  on: boolean | null;
  blocked: boolean;
  busy: boolean;
  now: number;
  retryAt: number;
}

/**
 * Whether motion may switch the light on (before the line that fits is looked for), or why not: a vacancy rule never
 * does; it is already on (the quiet time starts again); its state isn't known; it is waiting after a switch-off by
 * someone else; it is being switched; or it is waiting to try again.
 */
export function onStep(i: OnInput): 'go' | 'vacancy' | 'alreadyOn' | 'unknown' | 'blocked' | 'busy' | 'retry' {
  if (i.mode === 'vacancy') return 'vacancy';
  if (i.on === true) return 'alreadyOn';
  if (i.on !== false) return 'unknown';
  if (i.blocked) return 'blocked';
  if (i.busy) return 'busy';
  if (i.now < i.retryAt) return 'retry';
  return 'go';
}

/** The first line that fits: "first matching line wins". */
export function firstFit<T>(lines: readonly T[], fits: (line: T) => boolean): T | undefined {
  for (const line of lines) if (fits(line)) return line;
  return undefined;
}
