// The platform's settings (config.schema.json), checked and turned into typed values.
// Homebridge's settings form validates too, but config.json can be edited by hand, so the
// plugin checks again and reports every problem in the log instead of failing on the first.

import { parseMotionRules, type MotionRulesSettings } from './rules/settings.js';

/** A Bluetooth mesh unicast address: 1 to 0x7FFF. */
export type MeshAddress = number;

export interface NamedAddress {
  address: MeshAddress;
  name: string;
}

/** A motion sensor from the settings: its name is only kept when it isn't the default, "<the switch's light name> Motion". */
export interface MotionSensorSetting {
  address: MeshAddress;
  name?: string;
}

export interface MeshSettings {
  enabled: boolean;
  /** The private JSON file with the mesh keys, extracted from a panel. Never part of the plugin. */
  keysFile: string;
  lights: NamedAddress[];
  motionSensors: MotionSensorSetting[];
  /** Switches that only forward their touches to another switch: never sent a command. */
  companions: MeshAddress[];
  /** Add the switches listed in the keys file (the panel extractor writes that list). */
  discover: boolean;
  /** Switches to leave out of Home entirely (their light and motion sensor). */
  hide: MeshAddress[];
  /** A motion sensor for every switch in the keys file. */
  motionAll: boolean;
  /** A companion's motion thresholds follow those of the switch with its light. */
  mirrorCompanions: boolean;
  /** Added to the names that come from the keys file ("Test": "Hall Light Test", "Hall Light Motion Test"); empty: nothing added. */
  nameSuffix: string;
  /** The plugin's own address on the mesh: must not be used by any other node. */
  address: MeshAddress;
  /** The radio helper's unix socket. */
  radioSocket: string;
  /** How often every light's state is read, besides what's heard on the mesh (0 = never). */
  pollSeconds: number;
  /**
   * The Bluetooth adapter the radio service uses: builtin, usb, or hci0 to hci3. The service is
   * set up with it (tools/install-radio-service.sh); the plugin only shows whether they match.
   */
  adapter: BluetoothAdapter;
  /** Log each motion sensor's level and thresholds to a CSV, to tune its sensitivity (off by default). */
  logSensorLevels: boolean;
  /** While that log is on, keep each panel's own motion level reporting on (the panel turns it off after 5 minutes); on by default. */
  keepPanelLevels: boolean;
}

export type BluetoothAdapter = 'builtin' | 'usb' | 'hci0' | 'hci1' | 'hci2' | 'hci3';
export const DEFAULT_ADAPTER: BluetoothAdapter = 'builtin';
export const isAdapter = (v: unknown): v is BluetoothAdapter => typeof v === 'string' && /^(builtin|usb|hci[0-3])$/.test(v);

export interface PanelSettings {
  name: string;
  /** What this panel's accessories in Home are keyed by: the name it first had (the name when there is no id). A rename keeps it. */
  id: string;
  host: string;
  port: number;
  token: string;
  /** Show the panel's own motion sensor in Home. */
  motion: boolean;
  /** Names of the panel's lights to leave out of Home (compared without case). */
  hide: string[];
}

export interface PanelsSettings {
  enabled: boolean;
  devices: PanelSettings[];
  /** After Home changes a switch's light, also tell the panels. */
  updateMeshLights: boolean;
}

export interface BrilliantLocalSettings {
  name: string;
  /** Added to the names from the keys file and to the panels' motion sensors ("Test"); empty: nothing. */
  nameSuffix: string;
  mesh: MeshSettings;
  panels: PanelsSettings;
  /** Switch lights on from motion and off after a quiet time (off until turned on and given rules). */
  motionRules: MotionRulesSettings;
}

export interface ParsedSettings {
  settings: BrilliantLocalSettings;
  /** Problems found; the settings they concern are left out or disabled. */
  errors: string[];
}

export const DEFAULT_NAME = 'Brilliant Local';
export const DEFAULT_PANEL_PORT = 38765;
/** 0x7F01: far above the addresses Brilliant hands out (from 1 upwards), and not 0x7F00, which the author's test scripts used. */
export const DEFAULT_MESH_ADDRESS = 0x7f01;
export const DEFAULT_RADIO_SOCKET = '/run/brilliant-mesh/radio.sock';
export const DEFAULT_POLL_SECONDS = 300;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function isMeshAddress(v: unknown): v is MeshAddress {
  return Number.isInteger(v) && (v as number) >= 0x0001 && (v as number) <= 0x7fff;
}

function text(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

function namedAddresses(raw: unknown, where: string, errors: string[], nameOptional: true): MotionSensorSetting[];
function namedAddresses(raw: unknown, where: string, errors: string[]): NamedAddress[];
function namedAddresses(raw: unknown, where: string, errors: string[], nameOptional = false): MotionSensorSetting[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push(`${where} must be a list`);
    return [];
  }
  const out: MotionSensorSetting[] = [];
  const seen = new Set<number>();
  raw.forEach((item: unknown, i) => {
    const at = `${where}[${i}]`;
    // A blank row from the settings form (nothing in it): skipped, no error.
    if (item === null || (isObject(item) && (item.address === undefined || item.address === null) && !text(item.name))) return;
    if (!isObject(item)) {
      errors.push(`${at} must be an object with an address and a name`);
      return;
    }
    const name = text(item.name);
    if (!isMeshAddress(item.address)) {
      errors.push(`${at}: address must be a whole number from 1 to 32767`);
      return;
    }
    if (!name && !nameOptional) {
      errors.push(`${at}: name is missing`);
      return;
    }
    if (seen.has(item.address)) {
      errors.push(`${at}: address ${item.address} is listed twice`);
      return;
    }
    seen.add(item.address);
    out.push(name ? { address: item.address, name } : { address: item.address });
  });
  return out;
}

function addresses(raw: unknown, where: string, errors: string[]): MeshAddress[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push(`${where} must be a list of mesh addresses`);
    return [];
  }
  const out: MeshAddress[] = [];
  for (const a of raw) {
    if (a === null || a === undefined) continue; // an empty row in the settings form
    if (isMeshAddress(a)) {
      if (!out.includes(a)) out.push(a);
    } else {
      errors.push(`${where}: ${JSON.stringify(a)} is not a mesh address (1 to 32767)`);
    }
  }
  return out;
}

function panels(raw: unknown, errors: string[]): PanelsSettings {
  if (raw === undefined) return { enabled: false, devices: [], updateMeshLights: false };
  if (!isObject(raw)) {
    errors.push('panels must be an object');
    return { enabled: false, devices: [], updateMeshLights: false };
  }
  const devices: PanelSettings[] = [];
  const list = raw.devices ?? [];
  if (!Array.isArray(list)) {
    errors.push('panels.devices must be a list');
  } else {
    list.forEach((item: unknown, i) => {
      const at = `panels.devices[${i}]`;
      if (!isObject(item)) {
        errors.push(`${at} must be an object`);
        return;
      }
      const name = text(item.name);
      const host = text(item.host);
      const token = text(item.token);
      const port = item.port ?? DEFAULT_PANEL_PORT;
      // A blank row from the settings form (no name, address or token): nothing to set up, no error.
      if (!name && !host && !token) return;
      if (!name || !host || !token) {
        errors.push(`${at}: name, host and token are all required`);
        return;
      }
      if (!/^[0-9a-f]{64}$/i.test(token)) {
        errors.push(`${at}: token must be the 64 hex characters the install script printed`);
        return;
      }
      if (devices.some((d) => d.name === name)) {
        errors.push(`${at}: the name ${name} is used twice`);
        return;
      }
      const id = text(item.id) ?? name;
      if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) {
        errors.push(`${at}: port must be a whole number from 1 to 65535`);
        return;
      }
      const hide: string[] = [];
      if (item.hide !== undefined) {
        if (!Array.isArray(item.hide)) {
          errors.push(`${at}: hide must be a list of light ids or names`);
        } else {
          // One bad entry (an empty row in the settings form, say) is skipped, not the whole list.
          for (const h of item.hide as unknown[]) {
            if (typeof h === 'string') {
              if (h.trim() !== '') hide.push(h.trim());
            } else if (h !== null && h !== undefined) {
              errors.push(`${at}: hide: ${JSON.stringify(h)} is not a light id or name`);
            }
          }
        }
      }
      devices.push({ name, id, host, port: port as number, token, motion: item.motion === true, hide });
    });
  }
  // Two panels must never share an id (their accessories would be mixed up, whatever their names). Neither keeps it: which one
  // was "first" must not decide who gets the lights' places in Home.
  const clash = new Set(devices.filter((d, i) => devices.some((o, j) => j !== i && o.id === d.id)).map((d) => d.id));
  for (const id of clash) errors.push(`panels.devices: more than one panel has the id ${id} (the name it first had, or its name when no id is set): those panels are left out until their names or ids differ`);
  const kept = devices.filter((d) => !clash.has(d.id));
  return { enabled: raw.enabled === true, devices: kept, updateMeshLights: raw.updateMeshLights === true };
}

export function parseSettings(raw: Record<string, unknown>): ParsedSettings {
  const errors: string[] = [];
  const name = text(raw.name) ?? DEFAULT_NAME;
  // The word stays in the settings when the tickbox is off, so it can be turned back on; only an explicit false turns it off.
  const nameSuffix = raw.nameSuffixOn === false ? '' : (text(raw.nameSuffix) ?? '').slice(0, 20);

  let mesh: MeshSettings = {
    enabled: false,
    keysFile: '',
    lights: [],
    motionSensors: [],
    companions: [],
    discover: true,
    hide: [],
    motionAll: false,
    mirrorCompanions: false,
    nameSuffix: '',
    address: DEFAULT_MESH_ADDRESS,
    radioSocket: DEFAULT_RADIO_SOCKET,
    pollSeconds: DEFAULT_POLL_SECONDS,
    adapter: DEFAULT_ADAPTER,
    logSensorLevels: false,
    keepPanelLevels: true,
  };
  if (raw.mesh !== undefined && !isObject(raw.mesh)) {
    errors.push('mesh must be an object');
  } else if (isObject(raw.mesh)) {
    const m = raw.mesh;
    const keysFile = text(m.keysFile) ?? '';
    let address = DEFAULT_MESH_ADDRESS;
    if (m.address !== undefined) {
      if (isMeshAddress(m.address)) address = m.address;
      else errors.push(`mesh.address must be a whole number from 1 to 32767; using ${DEFAULT_MESH_ADDRESS}`);
    }
    let pollSeconds = DEFAULT_POLL_SECONDS;
    if (m.pollSeconds !== undefined) {
      if (Number.isInteger(m.pollSeconds) && ((m.pollSeconds as number) === 0 || ((m.pollSeconds as number) >= 30 && (m.pollSeconds as number) <= 86400))) {
        pollSeconds = m.pollSeconds as number;
      } else errors.push(`mesh.pollSeconds must be 0 (never) or 30 to 86400; using ${DEFAULT_POLL_SECONDS}`);
    }
    let adapter = DEFAULT_ADAPTER;
    if (m.adapter !== undefined) {
      if (isAdapter(m.adapter)) adapter = m.adapter;
      else errors.push(`mesh.adapter must be builtin, usb, or hci0 to hci3; using ${DEFAULT_ADAPTER}`);
    }
    if (m.keepPanelLevels !== undefined && typeof m.keepPanelLevels !== 'boolean') errors.push('mesh.keepPanelLevels must be true or false; using true');
    mesh = {
      enabled: m.enabled === true,
      keysFile,
      lights: namedAddresses(m.lights, 'mesh.lights', errors),
      motionSensors: namedAddresses(m.motionSensors, 'mesh.motionSensors', errors, true),
      companions: addresses(m.companions, 'mesh.companions', errors),
      discover: m.discover !== false,
      hide: addresses(m.hide, 'mesh.hide', errors),
      motionAll: m.motionAll === true,
      mirrorCompanions: m.mirrorCompanions === true,
      nameSuffix,
      address,
      radioSocket: text(m.radioSocket) ?? DEFAULT_RADIO_SOCKET,
      pollSeconds,
      adapter,
      logSensorLevels: m.logSensorLevels === true,
      // On unless set to false (a hand-edited value that isn't true or false is said above, and taken as on)
      keepPanelLevels: m.keepPanelLevels !== false,
    };
    // A companion has no light of its own and its relay stays on: it's never sent a command.
    const refused = mesh.lights.filter((l) => mesh.companions.includes(l.address));
    for (const l of refused) {
      errors.push(`mesh.lights: ${l.name} (${l.address}) is listed as a companion, so it's left out of the lights; use its load switch's address`);
    }
    mesh.lights = mesh.lights.filter((l) => !mesh.companions.includes(l.address));
    if ([...mesh.lights, ...mesh.motionSensors].some((x) => x.address === address) || mesh.companions.includes(address)) {
      errors.push(`mesh.address ${address} is also a switch's address; change one of them`);
    }
    if (mesh.enabled && !keysFile) {
      // The switches stay on (their accessories stay in Home, showing No Response) until it's set.
      errors.push('mesh.keysFile is required when the mesh is enabled: set up a panel on the settings page, or enter the keys file');
    }
  }

  return { settings: { name, nameSuffix, mesh, panels: panels(raw.panels, errors), motionRules: parseMotionRules(raw.motionRules, errors) }, errors };
}
