// The radio helper's service on this computer. The plugin only checks it: installing it writes a
// system file (/etc/systemd), which a plugin must not do itself, so the settings page shows the
// one command that does (tools/install-radio-service.sh), ready to copy into a terminal.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';

import { DEFAULT_ADAPTER, DEFAULT_RADIO_SOCKET, type BluetoothAdapter } from '../config.js';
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
  /** The adapter the installed service was set up with (null: not installed). */
  adapter: string | null;
  /** That's the one the settings ask for (else: install the service again). */
  adapterOk: boolean;
  /** The Bluetooth adapters this computer has now. */
  adapters: { name: string; usb: boolean }[];
}

/** The service file the install script writes. */
export const UNIT_FILE = '/etc/systemd/system/brilliant-mesh-radio.service';
const SYS_BLUETOOTH = '/sys/class/bluetooth';

/** The adapter in the service file's ExecStart; hci0 for a service from before the setting. */
export function installedAdapter(unit = UNIT_FILE): string | null {
  let text: string;
  try {
    text = readFileSync(unit, 'utf8');
  } catch {
    return null;
  }
  const exec = /^ExecStart=(.*)$/m.exec(text);
  if (!exec) return null;
  return /(?:^|\s)--hci\s+(\S+)/.exec(exec[1])?.[1] ?? 'hci0';
}

/** hciN adapters, and whether each is on USB (its device path goes through a USB port). */
export function listAdapters(root = SYS_BLUETOOTH): { name: string; usb: boolean }[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  return names
    .filter((n) => /^hci\d+$/.test(n))
    .sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)))
    .map((name) => {
      let usb = false;
      try {
        usb = realpathSync(join(root, name)).includes('/usb');
      } catch {
        // gone while listing
      }
      return { name, usb };
    });
}

/** A service from before the setting used hci0, which is the built-in adapter unless told otherwise. */
const sameAdapter = (installed: string | null, wanted: BluetoothAdapter) =>
  installed === wanted || (installed === 'hci0' && wanted === 'builtin');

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
  wanted: BluetoothAdapter = DEFAULT_ADAPTER,
  unit = UNIT_FILE,
  sys = SYS_BLUETOOTH,
): Promise<HelperStatus> {
  const adapter = installedAdapter(unit);
  return {
    running: await check(),
    socket: existsSync(socket),
    current: sameFile(installed, shipped),
    adapter,
    adapterOk: adapter === null || sameAdapter(adapter, wanted),
    adapters: listAdapters(sys),
  };
}

/** Single-quoted for sh (a path could hold anything). */
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The command that installs the service for the user Homebridge runs as, from where the plugin is. */
export function installCommand(root = pluginRoot(), user = currentUser(), adapter: BluetoothAdapter = DEFAULT_ADAPTER): string {
  // Without a user name (a container started with a bare uid) there's no user for the service to
  // run as: the command says so instead of failing oddly.
  if (user === null) return '# Homebridge runs as a user with no name (a container?): install the radio service on the host, see the README.';
  const command = `sudo sh ${quote(join(root, 'tools', 'install-radio-service.sh'))} ${quote(user)}`;
  return adapter === DEFAULT_ADAPTER ? command : `${command} ${quote(adapter)}`;
}

/** The user Homebridge runs as; null when it has no name (a container started with a bare uid). */
function currentUser(): string | null {
  try {
    return userInfo().username;
  } catch {
    return null;
  }
}
