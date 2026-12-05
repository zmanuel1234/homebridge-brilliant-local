// What the panels say about Brilliant's own motion lighting, matched to the plugin's lights, so the
// Rules tab and the log can warn when a light would be switched by both Brilliant and these rules.
//
// A panel keeps, for each switch, a record per light its motion controls: whether motion turns the
// light on, whether it turns it off, and after how long. A record with both false is only the
// app's stored default, so it counts as off. Nothing here is read from or sent to Brilliant's cloud.
import type { LightMotionEntry, MotionWindow, PanelDetails } from '../panels/client.js';

export interface BrilliantMotion {
  /** On when motion turns the light on and/or off, as stored on a panel. */
  active: boolean;
  on: boolean;
  off: boolean;
  /** After how many seconds without motion it turns off (null: not given). */
  seconds: number | null;
  /** Every active record is limited to a time window. */
  limited: boolean;
  /** The time windows stored for it, as stored (for checking against the app). */
  windows: MotionWindow[];
}

const norm = (s: string): string => s.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * For each switch address (a light has its switch's address): what the panels that answered say.
 * A light is left out ("unknown") unless exactly one of the plugin's switches has its Brilliant name
 * and at least one panel holds a record for a light of that name: a panel that doesn't hold the
 * switch says nothing about it, so no record is never taken to mean "off".
 */
export function brilliantMotionFor(
  panels: ReadonlyArray<{ details?: Pick<PanelDetails, 'lightMotion'> | undefined }>,
  switches: ReadonlyArray<{ address: number; brilliant?: string | null }>,
  /** Every Brilliant name in the keys file, hidden and non-motion switches too, so a twin can't hide. */
  allNames: readonly (string | null | undefined)[] = [],
): Map<number, BrilliantMotion> {
  const out = new Map<number, BrilliantMotion>();
  const records = panels.flatMap((p) => p.details?.lightMotion ?? []);
  if (!records.length) return out;
  const count = new Map<string, number>();
  const names = allNames.length ? allNames : switches.map((s) => s.brilliant);
  for (const n of names) if (n) count.set(norm(n), (count.get(norm(n)) ?? 0) + 1);
  for (const s of switches) {
    if (!s.brilliant || count.get(norm(s.brilliant)) !== 1) continue;
    const mine = records.filter((r) => norm(r.light) === norm(s.brilliant ?? ''));
    if (!mine.length) continue;
    const active = mine.filter((r) => (r.on || r.off) && !r.unreadable);
    // A record that couldn't be read might have been the active one: unless another says ON, unknown.
    if (!active.length && mine.some((r) => r.unreadable)) continue;
    out.set(s.address, {
      active: active.length > 0,
      on: active.some((r) => r.on),
      off: active.some((r) => r.off),
      seconds: active.length ? (Math.min(...active.map((r) => r.seconds ?? Infinity)) === Infinity ? null : Math.min(...active.map((r) => r.seconds ?? Infinity))) : null,
      limited: active.length > 0 && active.every((r) => r.limited),
      windows: active.flatMap((r) => (r.window ? [r.window] : [])),
    });
  }
  return out;
}

/** Every record the panels hold, once each (two panels holding the same record count once), for the page to list. */
export function brilliantRecordsOf(panels: ReadonlyArray<{ details?: Pick<PanelDetails, 'lightMotion'> | undefined }>): LightMotionEntry[] {
  const seen = new Set<string>();
  const out: LightMotionEntry[] = [];
  for (const r of panels.flatMap((p) => p.details?.lightMotion ?? [])) {
    const key = JSON.stringify(r);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out.slice(0, 300);
}
