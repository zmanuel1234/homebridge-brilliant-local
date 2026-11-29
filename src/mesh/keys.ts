// Reads the private keys file (extracted from the user's own panel; never part of the plugin).
// Error messages name the problem, never a key value.
import { readFileSync, statSync } from 'node:fs';

import { parseDevices, type DiscoveredSwitch } from './devices.js';
import type { MeshKeys } from './pdu.js';

export interface LoadedKeys {
  keys: MeshKeys;
  /** The switches the file lists (empty for a file without a devices list). */
  devices: DiscoveredSwitch[];
  /** devices entries that were left out, and why. */
  deviceProblems: string[];
  /** Set when other users can read the file. */
  warning?: string;
}

const KEY = /^[0-9a-f]{32}$/i;

export function parseKeys(text: string): MeshKeys {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error('the keys file is not valid JSON');
  }
  if (typeof data !== 'object' || data === null) throw new Error('the keys file is not a JSON object');
  const net = data.net_key;
  const app = data.app_key;
  if (typeof net !== 'string' || !KEY.test(net)) throw new Error('net_key must be 32 hex characters');
  if (typeof app !== 'string' || !KEY.test(app)) throw new Error('app_key must be 32 hex characters');
  const iv = data.iv_index ?? 0;
  if (!Number.isInteger(iv) || (iv as number) < 0 || (iv as number) > 0xffffffff) throw new Error('iv_index must be a whole number');
  for (const index of ['net_key_index', 'app_key_index', 'app_bound_net_index']) {
    if (data[index] !== undefined && data[index] !== 0) {
      throw new Error(`${index} is ${JSON.stringify(data[index])}: only a mesh with one network key and one application key (index 0) is supported`);
    }
  }
  return { netKey: Buffer.from(net, 'hex'), appKey: Buffer.from(app, 'hex'), ivIndex: iv as number };
}

export function loadKeysFile(path: string): LoadedKeys {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const reason = code === 'ENOENT' ? `the keys file ${path} doesn't exist` : code === 'EACCES' ? `can't read the keys file ${path} (permissions)` : `can't read the keys file ${path}: ${code ?? 'error'}`;
    throw new Error(reason, { cause: err });
  }
  const keys = parseKeys(text);
  const { devices, problems } = parseDevices(JSON.parse(text) as Record<string, unknown>);
  const mode = statSync(path).mode & 0o077;
  const loaded: LoadedKeys = { keys, devices, deviceProblems: problems };
  if (mode) loaded.warning = `the keys file ${path} can be read by other users; run: chmod 600 ${path}`;
  return loaded;
}
