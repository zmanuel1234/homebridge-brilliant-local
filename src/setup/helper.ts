// The radio helper's service on this computer. The plugin only checks it: installing it writes a
// system file (/etc/systemd), which a plugin must not do itself, so the settings page shows the
// one command that does (tools/install-radio-service.sh), ready to copy into a terminal.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';

import { DEFAULT_RADIO_SOCKET } from '../config.js';
import { pluginRoot } from './panel.js';

export interface HelperStatus {
  /** The service is running. */
  running: boolean;
  /** Its socket exists (the plugin can reach it). */
  socket: boolean;
  /**
   * The service's own copy of the helper is this version's: false after an update that changed the
   * helper, or for a service installed before the copy existed (install it again).
   */
  current: boolean;
}

/** Where the install script puts the service's root-owned copy of the helper. */
export const INSTALLED_HELPER = '/usr/local/lib/brilliant-mesh/brilliant_mesh_radio.py';

function sameFile(a: string, b: string): boolean {
  try {
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

export type ActiveCheck = () => Promise<boolean>;

const isActive: ActiveCheck = () =>
  new Promise((resolve) => {
    execFile('systemctl', ['is-active', 'brilliant-mesh-radio'], { timeout: 10_000 }, (_err, stdout) => resolve(String(stdout).trim() === 'active'));
  });

export async function helperStatus(
  check: ActiveCheck = isActive,
  socket = DEFAULT_RADIO_SOCKET,
  installed = INSTALLED_HELPER,
  shipped = join(pluginRoot(), 'helper', 'brilliant_mesh_radio.py'),
): Promise<HelperStatus> {
  return { running: await check(), socket: existsSync(socket), current: sameFile(installed, shipped) };
}

/** Single-quoted for sh (a path could hold anything). */
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The command that installs the service for the user Homebridge runs as, from where the plugin is. */
export function installCommand(root = pluginRoot(), user = currentUser()): string {
  // Without a user name (a container started with a bare uid) there's no user for the service to
  // run as: the command says so instead of failing oddly.
  if (user === null) return '# Homebridge runs as a user with no name (a container?): install the radio service on the host, see the README.';
  return `sudo sh ${quote(join(root, 'tools', 'install-radio-service.sh'))} ${quote(user)}`;
}

/** The user Homebridge runs as; null when it has no name (a container started with a bare uid). */
function currentUser(): string | null {
  try {
    return userInfo().username;
  } catch {
    return null;
  }
}
