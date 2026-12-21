// When a rule's time line applies: the clock windows and the day a moment counts for. Pure functions, with no
// clock of their own, so they can be checked against the Lean proofs in proofs/rules (see proofs/README.md).

/** Minutes in a day. */
export const DAY_MINUTES = 1440;
/** Before this minute of the day (noon), a dark moment belongs to the night that began the evening before. */
export const NOON = 720;

export function parseClock(text: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h <= 23 && min <= 59 ? h * 60 + min : null;
}

/**
 * Whether a clock window from `from` to `to` (minutes since midnight, different) applies at `minutes`: the start minute
 * is in it, the end minute isn't. A window whose end is earlier than its start passes midnight (22:00 to 06:00).
 */
export function clockActive(from: number, to: number, minutes: number): boolean {
  return from < to ? minutes >= from && minutes < to : minutes >= from || minutes < to;
}

/**
 * The day of the week (0 Sunday to 6 Saturday) a moment counts for in a line limited to some days: a window that
 * passes midnight belongs to the day it started, so its small hours count for the day before. That is a clock window
 * whose end is earlier than its start, before its end; and the night of a sunset to sunrise line, in the morning
 * (dark before noon). Any other moment counts for its own day.
 */
export function lineDay(
  when: { kind: 'clock'; from: number; to: number } | { kind: 'sun' } | { kind: 'day' } | { kind: 'always' },
  day: number,
  minutes: number,
  dark: boolean | null,
): number {
  const before = (day + 6) % 7;
  if (when.kind === 'clock') return when.from > when.to && minutes < when.to ? before : day;
  if (when.kind === 'sun') return dark === true && minutes < NOON ? before : day;
  return day;
}
