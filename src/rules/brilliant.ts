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
 * For each light (it has its hosting switch's address): what the panels that answered say. A light is
 * left out ("unknown") unless exactly one of the plugin's devices has the name of the switch hosting it
 * and at least one panel holds a record for it: a panel that doesn't hold the light says nothing about
 * it, so no record is never taken to mean "off". Records from an older panel agent (no `host`) are
 * not used. A record that couldn't be read, or whose host switch has no clear name, makes the light
 * unknown unless another record says it is ON; one with no host at all could be for any light, so then
 * every light is unknown.
 */
type PanelRead = { name?: string; details?: Pick<PanelDetails, 'lightMotion'> | undefined };

/**
 * Every panel's records. Those stored under a panel's own motion sensor get that sensor's name ("<panel> Motion",
 * as in Home).
 */
function recordsFrom(panels: ReadonlyArray<PanelRead>): LightMotionEntry[] {
  return panels.flatMap((p) =>
    (p.details?.lightMotion ?? []).map((r) => (r.panelSensor ? { ...r, switch: `${p.name || 'Panel'} Motion` } : r)),
  );
}

export function brilliantMotionFor(
  panels: ReadonlyArray<PanelRead>,
  devices: ReadonlyArray<{ address: number; brilliant?: string | null; companion?: boolean }>,
): Map<number, BrilliantMotion> {
  const out = new Map<number, BrilliantMotion>();
  // A panel's own lights are not mesh lights: they can't be any of the plugin's lights, and never make those unknown.
  const records = recordsFrom(panels).filter((r) => !r.panelLight);
  if (!records.length) return out;
  if (records.some((r) => r.unreadable && !r.host)) return out;
  // A companion hosts no light and Brilliant names it after the light it forwards to, so it never makes that name ambiguous.
  const hosts = devices.filter((d) => !d.companion);
  const count = new Map<string, number>();
  for (const d of hosts) if (d.brilliant) count.set(norm(d.brilliant), (count.get(norm(d.brilliant)) ?? 0) + 1);
  for (const d of hosts) {
    if (!d.brilliant || count.get(norm(d.brilliant)) !== 1) continue;
    const mine = records.filter((r) => r.host && norm(r.host) === norm(d.brilliant ?? ''));
    if (!mine.length) continue;
    const active = mine.filter((r) => (r.on || r.off) && !r.unreadable);
    // A record that couldn't be read might have been the active one: unless another says ON, unknown.
    if (!active.length && mine.some((r) => r.unreadable)) continue;
    const secs = active.map((r) => r.seconds).filter((x): x is number => x !== null);
    out.set(d.address, {
      active: active.length > 0,
      on: active.some((r) => r.on),
      off: active.some((r) => r.off),
      seconds: secs.length ? Math.min(...secs) : null,
      limited: active.length > 0 && active.every((r) => r.limited),
      windows: active.flatMap((r) => (r.window ? [r.window] : [])),
    });
  }
  return out;
}

/** Every record the panels hold, once each (two panels holding the same record count once), for the page to list. */
export function brilliantRecordsOf(panels: ReadonlyArray<PanelRead>): LightMotionEntry[] {
  const seen = new Set<string>();
  const out: LightMotionEntry[] = [];
  for (const r of recordsFrom(panels)) {
    const key = JSON.stringify(r);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out.slice(0, 300);
}
