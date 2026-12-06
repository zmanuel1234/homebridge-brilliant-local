// The switches listed in the keys file (written by the panel extractor), and how they combine
// with the settings: the keys file says which switches exist, the settings rename or hide them.
import type { MeshAddress, MeshSettings, NamedAddress } from '../config.js';
import { isMeshAddress } from '../config.js';

/** A switch with its own light ("light"), or one that only forwards its touches to another ("companion"). */
export type SwitchRole = 'light' | 'companion';

export interface DiscoveredSwitch {
  address: MeshAddress;
  /** Its name in the Brilliant app, if the extractor could read it. */
  name: string | null;
  /** The switch's own name in the Brilliant app, when it differs from the light's (keys files from 0.2.0-beta.71 on). */
  switchName?: string;
  role: SwitchRole;
  /**
   * Whether its motion sensor reports: in Brilliant, a switch's motion only reports when it controls
   * a light. Undefined when the keys file doesn't say (made before 0.2.0-beta.17, or by hand).
   */
  motion?: boolean;
}

export interface ParsedDevices {
  devices: DiscoveredSwitch[];
  /** Entries left out, and why (no names of keys or key values). */
  problems: string[];
}

/** The optional `devices` list of the keys file. A file without one (made by hand) lists no switches. */
export function parseDevices(data: Record<string, unknown>): ParsedDevices {
  const raw = data.devices;
  if (raw === undefined) return { devices: [], problems: [] };
  if (!Array.isArray(raw)) return { devices: [], problems: ['devices in the keys file is not a list; no switches added from it'] };
  const devices: DiscoveredSwitch[] = [];
  const problems: string[] = [];
  raw.forEach((item: unknown, i) => {
    const at = `devices[${i}] in the keys file`;
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      problems.push(`${at} is not an object`);
      return;
    }
    const d = item as Record<string, unknown>;
    if (!isMeshAddress(d.address)) {
      problems.push(`${at}: address must be a whole number from 1 to 32767`);
      return;
    }
    if (d.role !== 'light' && d.role !== 'companion') {
      problems.push(`${at}: role must be "light" or "companion"`);
      return;
    }
    if (devices.some((x) => x.address === d.address)) {
      problems.push(`${at}: address ${d.address} is listed twice`);
      return;
    }
    const name = typeof d.name === 'string' && d.name.trim() !== '' ? d.name.trim() : null;
    const found: DiscoveredSwitch = { address: d.address, name, role: d.role };
    if (typeof d.motion === 'boolean') found.motion = d.motion;
    if (typeof d.switch === 'string' && d.switch.trim() !== '') found.switchName = d.switch.trim();
    devices.push(found);
  });
  return { devices, problems };
}

export interface ResolvedMesh {
  lights: NamedAddress[];
  motionSensors: NamedAddress[];
  /** Never sent a command. */
  companions: MeshAddress[];
  /** For the log, as information: switches hidden. */
  notes: string[];
  /** For the log, as warnings: settings that were set aside. */
  problems: string[];
}

/** The name Brilliant's panels know a switch by: its own name, else the name it carries. */
export const appName = (d: DiscoveredSwitch): string | null => d.switchName ?? d.name;

/** A sensor's default name from its switch's name: "Hallway Living Switch" gives "Hallway Living". */
export const sensorBase = (d: DiscoveredSwitch): string | undefined => {
  if (!d.switchName) return undefined;
  const base = d.switchName.replace(/\s+switch$/i, '').trim();
  return base === '' ? undefined : base;
};

/** A companion's motion sensor and the switch with the light it forwards to (the "source": its settings are the ones to copy). */
export interface CompanionGroup {
  source: MeshAddress;
  followers: MeshAddress[];
}

const norm = (t: string): string => t.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Which companions belong to which light's switch. Brilliant names a companion after the light it forwards to,
 * with " - (Line)" added or without it, so a companion belongs to the one switch with a light of that name. A name
 * shared by two lights, or a light nobody forwards to, makes no group. Only switches whose motion is set up count.
 */
export function companionGroups(found: DiscoveredSwitch[]): CompanionGroup[] {
  const lights = found.filter((d) => d.role === 'light' && d.motion !== false && d.name);
  const groups = new Map<number, number[]>();
  for (const c of found) {
    if (c.role !== 'companion' || c.motion === false || !c.name) continue;
    const base = norm(c.name.replace(/\s*-\s*\(Line\)\s*$/i, ''));
    const owners = lights.filter((l) => norm(l.name as string) === base);
    if (owners.length !== 1) continue;
    groups.set(owners[0].address, [...(groups.get(owners[0].address) ?? []), c.address]);
  }
  return [...groups].map(([source, followers]) => ({ source, followers: followers.sort((a, b) => a - b) })).sort((a, b) => a.source - b.source);
}

const byAddress = (a: NamedAddress, b: NamedAddress) => a.address - b.address;

/**
 * The accessories to show. Switches from the keys file come first (when `discover` is on); the
 * settings then apply by address: a light or motion sensor listed there gives its name, a hidden
 * address shows nothing, and a companion is never a light.
 */
export function resolveMesh(s: MeshSettings, found: DiscoveredSwitch[]): ResolvedMesh {
  const notes: string[] = [];
  const problems: string[] = [];
  // Companions in the keys file are always companions, whether or not its switches are added.
  const companions = new Set(s.companions);
  for (const d of found) if (d.role === 'companion') companions.add(d.address);
  if (found.some((d) => d.address === s.address)) {
    problems.push(`mesh.address ${s.address} is also a switch's address in the keys file; change the plugin's mesh address (that switch is left out)`);
  }
  const switches = s.discover ? found.filter((d) => d.address !== s.address) : [];
  const hidden = new Set(s.hide);
  const defaultName = (d: DiscoveredSwitch) => d.name ?? `Brilliant switch ${d.address}`;
  const renamed = new Map(s.lights.map((l) => [l.address, l.name]));

  // A suffix (for example "Test") goes on the names that come from the keys file; a name typed in the settings is kept as typed.
  const sfx = s.nameSuffix ? ` ${s.nameSuffix}` : '';
  const lights = new Map<MeshAddress, string>();
  const lightBase = new Map<MeshAddress, string>(); // a light's name without the suffix: a sensor derived from it adds its own
  for (const d of switches) {
    if (d.role !== 'light' || hidden.has(d.address)) continue;
    if (companions.has(d.address)) continue; // listed as a companion in the settings: the user's call
    const custom = renamed.get(d.address);
    lightBase.set(d.address, custom ?? defaultName(d));
    lights.set(d.address, custom ?? `${defaultName(d)}${sfx}`);
  }
  for (const l of s.lights) {
    if (hidden.has(l.address) || lights.has(l.address)) continue;
    if (companions.has(l.address)) {
      // Companions from the settings were already refused when the settings were read.
      problems.push(`mesh.lights: ${l.name} (${l.address}) is a companion according to the keys file, so it's left out of the lights; use its load switch's address`);
      continue;
    }
    lights.set(l.address, l.name);
  }

  const motion = new Map<MeshAddress, string>();
  if (s.motionAll) {
    for (const d of switches) {
      // A switch whose motion isn't set up in Brilliant never reports: no sensor that stays clear
      if (hidden.has(d.address) || d.motion === false) continue;
      motion.set(d.address, `${sensorBase(d) ?? lightBase.get(d.address) ?? defaultName(d)} Motion${sfx}`);
    }
  }
  const silent: string[] = [];
  for (const m of s.motionSensors) {
    if (hidden.has(m.address)) continue;
    // Named after the light unless given a name of its own (a companion: after its name in the Brilliant app)
    // (the keys file's name is used even when its switches aren't added, as the Setup tab shows it)
    const known = found.find((d) => d.address === m.address);
    const name = m.name ?? `${(known ? sensorBase(known) : undefined) ?? lightBase.get(m.address) ?? lights.get(m.address) ?? (known ? defaultName(known) : `Brilliant switch ${m.address}`)} Motion${sfx}`;
    motion.set(m.address, name);
    if (switches.some((d) => d.address === m.address && d.motion === false)) silent.push(name);
  }
  if (silent.length) {
    notes.push(`${silent.join(', ')}: motion isn't set up for ${silent.length === 1 ? 'this switch' : 'these switches'} in Brilliant, so ${silent.length === 1 ? 'it stays' : 'they stay'} clear until ${silent.length === 1 ? 'its' : 'their'} motion controls a light there`);
  }

  const shown = new Set([...lights.keys(), ...motion.keys()]);
  const hiddenHere = [...hidden].filter((a) => !shown.has(a) && (switches.some((d) => d.address === a) || s.lights.some((l) => l.address === a) || s.motionSensors.some((m) => m.address === a)));
  if (hiddenHere.length) notes.push(`hidden in the settings: ${hiddenHere.sort((a, b) => a - b).join(', ')}`);

  return {
    lights: [...lights].map(([address, name]) => ({ address, name })).sort(byAddress),
    motionSensors: [...motion].map(([address, name]) => ({ address, name })).sort(byAddress),
    companions: [...companions].sort((a, b) => a - b),
    notes,
    problems,
  };
}
