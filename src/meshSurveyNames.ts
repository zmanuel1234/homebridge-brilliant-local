// Puts switch names on the survey stick's report. The stick (esphome-devices, mesh-survey) logs one
// line per Bluetooth address it heard; the address map (meshAddressMap.ts) learned which address
// is which switch and saved it in a small private file next to the keys file. This reads the
// stick's lines (pasted or piped) and prints them with names, plus the switches that were NOT heard.
import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';

import type { AddressRow } from './meshAddressMap.js';

const ADDRESS = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;
const ROW = /([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})\s+avg\s+(-?\d+)\s*dBm\s+best\s+(-?\d+)\s*dBm\s+(\d+)\s+packets/;
const HEADER = /Brilliant mesh(?: at ([^,]{0,40}))?, last ([\d.]+) min:/;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

/** What may be shown of a name or place: printable ASCII, bounded (it comes from files and logs). */
const clean = (s: string, max: number): string => s.replace(/[^\x20-\x7e]/g, '?').slice(0, max);

export interface SurveyRow {
  addr: string;
  avg: number;
  best: number;
  packets: number;
}

export interface SurveyBlock {
  spot: string | null;
  minutes: number | null;
  rows: SurveyRow[];
  /** More than 200 lines in this survey: the rest were ignored. */
  truncated?: boolean;
}

/** The stick's report lines in a pasted log (colour codes, timestamps and other lines are ignored). */
export function parseSurvey(text: string): SurveyBlock[] {
  const blocks: SurveyBlock[] = [];
  let current: SurveyBlock | null = null;
  for (const raw of text.split('\n').slice(0, 20_000)) {
    const line = raw.slice(0, 2000).replace(ANSI, '');
    const h = HEADER.exec(line);
    if (h) {
      current = { spot: h[1] ? clean(h[1], 24) : null, minutes: Number(h[2]) > 0 ? Number(h[2]) : null, rows: [] };
      blocks.push(current);
      continue;
    }
    const r = ROW.exec(line);
    if (!r) continue;
    if (!current) {
      current = { spot: null, minutes: null, rows: [] };
      blocks.push(current);
    }
    const addr = (r[1] ?? '').toUpperCase();
    // An address twice in one survey means a header was missed: the next survey has begun.
    if (current.rows.some((x) => x.addr === addr)) {
      current = { spot: null, minutes: null, rows: [] };
      blocks.push(current);
    }
    if (current.rows.length >= 200) {
      current.truncated = true;
      continue;
    }
    current.rows.push({ addr, avg: Number(r[2]), best: Number(r[3]), packets: Number(r[4]) });
  }
  return blocks.filter((b) => b.rows.length > 0);
}

export interface NamesFile {
  /** Bluetooth address (AA:BB:CC:DD:EE:FF) -> switch name. */
  names: Record<string, string>;
}

export function parseNames(text: string): Map<string, string> {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('the names file is not valid JSON');
  }
  const names = (data as { names?: unknown } | null)?.names;
  if (typeof names !== 'object' || names === null || Array.isArray(names)) throw new Error('the names file has no "names" list');
  const out = new Map<string, string>();
  for (const [addr, name] of Object.entries(names)) {
    if (ADDRESS.test(addr.toUpperCase()) && typeof name === 'string' && name) out.set(addr.toUpperCase(), name.slice(0, 60));
  }
  return out;
}

export function loadNames(path: string): Map<string, string> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new Error(
      code === 'ENOENT'
        ? `no names file at ${path}: run meshAddressMapCli.js --save once (with some lights in use) to make it`
        : `can't read the names file ${path}: ${code ?? 'error'}`,
      { cause: err },
    );
  }
  return parseNames(text);
}

/** Switches the address map is sure about: most of an address's own messages, and enough of them. */
export function reliableNames(rows: readonly AddressRow[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of rows) if (r.source !== null && r.name && r.share >= 0.8 && r.direct >= 5) out.set(r.addr, r.name);
  return out;
}

/**
 * Adds to the names already saved (a later run can fill in switches an earlier one missed) and
 * writes the file, readable by its owner only. A name now found at a new address replaces the old
 * address of that name. A file that exists but can't be read as names is not overwritten.
 */
export function saveNames(path: string, found: ReadonlyMap<string, string>): { total: number; added: number } {
  let known = new Map<string, string>();
  try {
    known = parseNames(readFileSync(path, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`the names file ${path} exists but can't be read as names (${(err as Error).message}): fix or move it first`, { cause: err });
    }
  }
  let added = 0;
  for (const [addr, name] of found) {
    if (known.get(addr) !== name) added += 1;
    for (const [other, n] of known) if (n === name && other !== addr) known.delete(other);
    known.set(addr, name);
  }
  const body: NamesFile = { names: Object.fromEntries([...known].sort(([a], [b]) => a.localeCompare(b))) };
  // A new file of our own (not a predictable name, never an existing file or link), renamed into place.
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // never written
    }
    throw err;
  }
  return { total: known.size, added };
}

export function formatNamed(blocks: readonly SurveyBlock[], names: ReadonlyMap<string, string>): string {
  const out: string[] = [];
  const allNames = [...new Set(names.values())];
  blocks.forEach((b, i) => {
    if (i > 0) out.push('');
    const title = `${b.spot ?? 'Survey'}${b.minutes ? `, ${b.minutes} min` : ''}`;
    out.push(`${title}: ${b.rows.length} senders${b.truncated ? ' (more than 200 lines: the rest were ignored)' : ''}`);
    const heard = new Set<string>();
    for (const r of [...b.rows].sort((x, y) => y.avg - x.avg)) {
      const name = names.get(r.addr);
      if (name) heard.add(name);
      const rate = b.minutes ? `${(r.packets / b.minutes).toFixed(1)}/min` : `${r.packets} packets`;
      out.push(`  ${String(r.avg).padStart(4)} dBm  (best ${String(r.best).padStart(4)})  ${rate.padStart(8)}  ${name ? clean(name, 60) : `not one of your switches [${r.addr}]`}`);
    }
    const missing = allNames.filter((n) => !heard.has(n)).map((n) => clean(n, 60));
    out.push(`  Heard ${heard.size} of ${allNames.length} switches.${missing.length ? ' Not heard: ' + missing.join(', ') + '.' : ''}`);
  });
  return out.join('\n');
}
