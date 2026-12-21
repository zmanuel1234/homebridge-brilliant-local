// The firmware versions a panel reports, taken from what the Details read already brings back (the panel's own entries and
// its records of the mesh switches). Read only: nothing here asks for, starts or stops an update.
import type { PanelDetails, PanelEntry } from './panels/client.js';

/** One part of the panel with its own firmware (the faceplate, a light module): what it runs and what the panel wants it to run. */
export interface FirmwarePart {
  id: string;
  label: string;
  reported: string | null;
  /** The panel's target version for it; null when none is set. The panel reports its default target even for a part it
   *  doesn't update (a faceplate on hardware its software doesn't update), so a target that differs is not an update waiting. */
  target: string | null;
  /** firmware_update_status: 0 nothing recorded (no attempt, or skipped), 1 success, 2 failed, 3 rolled back,
   *  4 rollback failed, 5 unrecoverable. */
  status: string | null;
  /** A target is set and differs from what it runs. */
  differs: boolean;
}

/** A mesh switch's firmware as the panel records it. */
export interface SwitchFirmware {
  /** Its name in the Brilliant app. */
  name: string;
  version: string | null;
  /** The build, as a date (YYYY-MM-DD) when it reads as one, else the number as text. */
  build: string | null;
  /** When the panel last updated it (ISO); null if never recorded. */
  updatedAt: string | null;
}

export interface PanelFirmware {
  /** The panel's software release (e.g. v26.12.02.1). */
  software: string | null;
  /** When the panel started this release (ISO). */
  since: string | null;
  parts: FirmwarePart[];
  switches: SwitchFirmware[];
}

const value = (e: PanelEntry | undefined, key: string): string | null => {
  const v = e?.vars.find((x) => x.k === key)?.v;
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
};
const isoOf = (ms: string | null): string | null => {
  if (ms === null || !/^\d{10,14}$/.test(ms)) return null;
  const n = Number(ms);
  return n > 0 ? new Date(n).toISOString() : null;
};

/** A build number written as a date and a digit (202404230 = 2024-04-23, build 0), as a date; any other number as it is. */
export function buildText(n: number | string | null): string | null {
  if (n === null) return null;
  const s = String(n);
  const m = /^(20\d{2})(\d{2})(\d{2})\d$/.exec(s);
  if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12 && Number(m[3]) >= 1 && Number(m[3]) <= 31) return `${m[1]}-${m[2]}-${m[3]}`;
  return s;
}

/**
 * A switch's firmware_version as the panel stores it: base64 of a small Thrift (binary protocol) struct, field 1 the version
 * id (text) and field 2 the build (a number). Anything that doesn't read as that gives nulls, never an error.
 */
export function decodeSwitchFirmware(text: string): { version: string | null; build: string | null } {
  const none = { version: null, build: null };
  let b: Buffer;
  try {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text) || text.length > 400) return none;
    b = Buffer.from(text, 'base64');
  } catch {
    return none;
  }
  let version: string | null = null;
  let build: string | null = null;
  let i = 0;
  const sizes: Record<number, number> = { 2: 1, 3: 1, 4: 8, 6: 2, 8: 4, 10: 8 };
  while (i < b.length) {
    const type = b[i] as number;
    if (type === 0) break; // the end of the struct
    if (i + 3 > b.length) return none;
    const field = b.readUInt16BE(i + 1);
    i += 3;
    if (type === 11) {
      if (i + 4 > b.length) return none;
      const len = b.readUInt32BE(i);
      i += 4;
      if (len > 200 || i + len > b.length) return none;
      const s = b.subarray(i, i + len).toString('utf8');
      if (field === 1 && /^[\x20-\x7e]+$/.test(s)) version = s;
      i += len;
    } else if (sizes[type] !== undefined) {
      const size = sizes[type] as number;
      if (i + size > b.length) return none;
      if (field === 2 && (type === 10 || type === 8)) build = buildText(type === 10 ? b.readBigInt64BE(i).toString() : b.readInt32BE(i));
      i += size;
    } else {
      break; // a kind this doesn't need: what was read so far stands
    }
  }
  return { version, build };
}

/** What a panel's details say about firmware; null when they hold none of it (an older agent, or not read). */
export function firmwareOf(d: PanelDetails | undefined | null): PanelFirmware | null {
  if (!d) return null;
  const own = Array.isArray(d.panelAll) ? d.panelAll : [];
  const hardware = own.find((e) => e.id === 'hardware_peripheral');
  const parts: FirmwarePart[] = [];
  for (const e of own) {
    const faceplate = e.id === 'faceplate_uart_status_peripheral';
    const module = /^gangbox_uart_status_peripheral_(\d+)$/.exec(e.id);
    if (!faceplate && !module) continue;
    const reported = value(e, 'reported_firmware_git_version');
    const target = value(e, 'target_firmware_git_version');
    if (reported === null && target === null) continue;
    parts.push({
      id: e.id,
      label: faceplate ? 'Faceplate' : `Light module ${Number(module![1]) + 1}`,
      reported,
      target,
      status: value(e, 'firmware_update_status'),
      differs: target !== null && target !== reported,
    });
  }
  parts.sort((a, b) => (a.label === 'Faceplate' ? -1 : b.label === 'Faceplate' ? 1 : a.label.localeCompare(b.label)));
  const switches: SwitchFirmware[] = [];
  for (const e of Array.isArray(d.meshAll) ? d.meshAll : []) {
    const raw = value(e, 'firmware_version');
    if (raw === null || !e.name || switches.some((s) => s.name === e.name)) continue;
    const decoded = decodeSwitchFirmware(raw);
    const updated = value(e, 'last_firmware_updated_timestamp');
    switches.push({ name: e.name, version: decoded.version, build: decoded.build ?? buildText(value(e, 'dfu_relay_app_version') === '0' ? null : value(e, 'dfu_relay_app_version')), updatedAt: isoOf(updated) });
  }
  const software = value(hardware, 'current_release_tag');
  if (software === null && !parts.length && !switches.length) return null;
  return { software, since: isoOf(value(hardware, 'current_boot_version_timestamp')), parts, switches };
}
