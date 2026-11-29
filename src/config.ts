// The platform's settings (config.schema.json), checked and turned into typed values.
// Homebridge's settings form validates too, but config.json can be edited by hand, so the
// plugin checks again and reports every problem in the log instead of failing on the first.

/** A Bluetooth mesh unicast address: 1 to 0x7FFF. */
export type MeshAddress = number;

export interface NamedAddress {
  address: MeshAddress;
  name: string;
}

export interface MeshSettings {
  enabled: boolean;
  /** The private JSON file with the mesh keys, extracted from a panel. Never part of the plugin. */
  keysFile: string;
  lights: NamedAddress[];
  motionSensors: NamedAddress[];
}

export interface PanelSettings {
  name: string;
  host: string;
  port: number;
  token: string;
}

export interface PanelsSettings {
  enabled: boolean;
  devices: PanelSettings[];
}

export interface BrilliantLocalSettings {
  name: string;
  mesh: MeshSettings;
  panels: PanelsSettings;
}

export interface ParsedSettings {
  settings: BrilliantLocalSettings;
  /** Problems found; the settings they concern are left out or disabled. */
  errors: string[];
}

export const DEFAULT_NAME = 'Brilliant Local';
export const DEFAULT_PANEL_PORT = 8765;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function isMeshAddress(v: unknown): v is MeshAddress {
  return Number.isInteger(v) && (v as number) >= 0x0001 && (v as number) <= 0x7fff;
}

function text(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

function namedAddresses(raw: unknown, where: string, errors: string[]): NamedAddress[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push(`${where} must be a list`);
    return [];
  }
  const out: NamedAddress[] = [];
  const seen = new Set<number>();
  raw.forEach((item: unknown, i) => {
    const at = `${where}[${i}]`;
    if (!isObject(item)) {
      errors.push(`${at} must be an object with an address and a name`);
      return;
    }
    const name = text(item.name);
    if (!isMeshAddress(item.address)) {
      errors.push(`${at}: address must be a whole number from 1 to 32767`);
      return;
    }
    if (!name) {
      errors.push(`${at}: name is missing`);
      return;
    }
    if (seen.has(item.address)) {
      errors.push(`${at}: address ${item.address} is listed twice`);
      return;
    }
    seen.add(item.address);
    out.push({ address: item.address, name });
  });
  return out;
}

function panels(raw: unknown, errors: string[]): PanelsSettings {
  if (raw === undefined) return { enabled: false, devices: [] };
  if (!isObject(raw)) {
    errors.push('panels must be an object');
    return { enabled: false, devices: [] };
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
      if (!name || !host || !token) {
        errors.push(`${at}: name, host and token are all required`);
        return;
      }
      if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) {
        errors.push(`${at}: port must be a whole number from 1 to 65535`);
        return;
      }
      devices.push({ name, host, port: port as number, token });
    });
  }
  return { enabled: raw.enabled === true, devices };
}

export function parseSettings(raw: Record<string, unknown>): ParsedSettings {
  const errors: string[] = [];
  const name = text(raw.name) ?? DEFAULT_NAME;

  let mesh: MeshSettings = { enabled: false, keysFile: '', lights: [], motionSensors: [] };
  if (raw.mesh !== undefined && !isObject(raw.mesh)) {
    errors.push('mesh must be an object');
  } else if (isObject(raw.mesh)) {
    const m = raw.mesh;
    const keysFile = text(m.keysFile) ?? '';
    mesh = {
      enabled: m.enabled === true,
      keysFile,
      lights: namedAddresses(m.lights, 'mesh.lights', errors),
      motionSensors: namedAddresses(m.motionSensors, 'mesh.motionSensors', errors),
    };
    if (mesh.enabled && !keysFile) {
      errors.push('mesh.keysFile is required when the mesh is enabled; the mesh stays off');
      mesh.enabled = false;
    }
  }

  return { settings: { name, mesh, panels: panels(raw.panels, errors) }, errors };
}
