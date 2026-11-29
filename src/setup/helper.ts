// The radio helper's service on this computer: is it running, and installing it (needs sudo once).
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';

import { DEFAULT_RADIO_SOCKET } from '../config.js';
import { pluginRoot } from './panel.js';

const UNIT = 'brilliant-mesh-radio';

interface Exec {
  code: number;
  stdout: string;
  stderr: string;
}

export type Runner = (file: string, args: string[], stdin?: string) => Promise<Exec>;

const run: Runner = (file, args, stdin) =>
  new Promise((resolve) => {
    const child = execFile(file, args, { timeout: 60_000 }, (err, stdout, stderr) => {
      // err.code is the exit code when the program ran, or a string (ENOENT) when it couldn't.
      const exit = (err as { code?: unknown } | null)?.code;
      resolve({ code: err ? (typeof exit === 'number' ? exit : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
    child.stdin?.end(stdin ?? '');
  });

export interface HelperStatus {
  /** The service is installed and running. */
  running: boolean;
  /** Its socket exists (the plugin can reach it). */
  socket: boolean;
}

export async function helperStatus(runner: Runner = run, socket = DEFAULT_RADIO_SOCKET): Promise<HelperStatus> {
  const active = await runner('systemctl', ['is-active', UNIT]);
  return { running: active.stdout.trim() === 'active', socket: existsSync(socket) };
}

/**
 * The service file for this computer: run as the user Homebridge runs as, with the helper from
 * where the plugin is installed (the shipped file assumes the Homebridge Raspberry Pi image).
 */
export function unitFor(template: string, user: string, group: string, helperPath: string): string {
  let unit = template
    .replace(/^User=.*$/m, `User=${user}`)
    .replace(/^Group=.*$/m, `Group=${group}`)
    .replace(/^ExecStart=\/usr\/bin\/python3 \S+/m, `ExecStart=/usr/bin/python3 ${helperPath}`);
  // A plugin installed under a home folder must still be readable by the service.
  if (/^\/(home|root)\//.test(helperPath)) unit = unit.replace(/^ProtectHome=yes$/m, 'ProtectHome=read-only');
  return unit;
}

export class SudoPasswordNeeded extends Error {
  constructor() {
    super("installing a system service needs this computer's password (sudo)");
  }
}

/**
 * Installs and starts the service. Without `password`, only works where sudo needs none (some
 * Homebridge images); then throws SudoPasswordNeeded. The password goes to sudo only.
 */
export interface HelperOptions {
  runner?: Runner;
  /** The plugin's folder (for the tests). */
  root?: string;
  socket?: string;
}

export async function installHelper(password?: string, options: HelperOptions = {}): Promise<HelperStatus> {
  const { runner = run, root = pluginRoot(), socket = DEFAULT_RADIO_SOCKET } = options;
  const user = userInfo().username;
  const group = (await runner('id', ['-gn'])).stdout.trim() || user;
  if (!/^[a-z_][a-z0-9_-]*$/i.test(user) || !/^[a-z_][a-z0-9_-]*$/i.test(group)) throw new Error(`unexpected user or group name: ${user}:${group}`);
  const unit = unitFor(readFileSync(join(root, 'helper', `${UNIT}.service`), 'utf8'), user, group, join(root, 'helper', 'brilliant_mesh_radio.py'));
  const dir = mkdtempSync(join(tmpdir(), 'brilliant-'));
  try {
    const file = join(dir, `${UNIT}.service`);
    writeFileSync(file, unit, { mode: 0o644 });
    const script = `install -m 644 -o root -g root '${file}' /etc/systemd/system/${UNIT}.service && systemctl daemon-reload && systemctl enable ${UNIT} >/dev/null 2>&1 && systemctl restart ${UNIT}`;
    const args = password === undefined ? ['-n', 'sh', '-c', script] : ['-S', '-p', '', 'sh', '-c', script];
    const r = await runner('sudo', args, password === undefined ? undefined : `${password}\n`);
    if (r.code !== 0) {
      if (/password is required|a terminal is required|incorrect password|try again/i.test(r.stderr)) {
        if (password === undefined) throw new SudoPasswordNeeded();
        throw new Error("sudo refused the password: use this computer's password for the user Homebridge runs as");
      }
      if (/not in the sudoers|not allowed to/i.test(r.stderr)) throw new Error(`the user ${user} may not use sudo: install the service by hand (README)`);
      throw new Error(`installing the service failed: ${r.stderr.trim().split('\n').pop() || `code ${r.code}`}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // The helper creates its socket within a second or two.
  for (let i = 0; i < 20; i++) {
    const status = await helperStatus(runner, socket);
    if (status.running && status.socket) return status;
    await new Promise((r) => setTimeout(r, 250));
  }
  return helperStatus(runner, socket);
}
