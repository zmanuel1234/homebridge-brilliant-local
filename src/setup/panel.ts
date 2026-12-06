// What the setup does on a panel: read the mesh keys and switch list, and install, check or remove
// the panel agent. Everything goes through one SSH login (PanelShell).
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { join } from 'node:path';

import { parseDevices, type DiscoveredSwitch } from '../mesh/devices.js';
import { parseKeys } from '../mesh/keys.js';
import type { PanelShell } from './shell.js';

/** The panel's own Python, which can load Brilliant's libraries. */
export const PANEL_PYTHON = '/data/switch-embedded/env/bin/python3';
const REMOTE = '/var/brilliant-local-agent';

export interface MeshRead {
  /** The keys file's text (keys included): goes to the keys file only. */
  text: string;
  devices: DiscoveredSwitch[];
}

/** The plugin's own folder (agent/, helper/, tools/ are under it). */
export const pluginRoot = (): string => join(import.meta.dirname, '..', '..');

export function newToken(): string {
  return randomBytes(32).toString('hex');
}

/** Runs tools/extract-mesh.py on the panel: the mesh keys and the panel's list of switches. */
export async function readMesh(shell: PanelShell, root = pluginRoot()): Promise<MeshRead> {
  const script = readFileSync(join(root, 'tools', 'extract-mesh.py'));
  const r = await shell.run(`${PANEL_PYTHON} -`, script, 90_000);
  if (r.code !== 0) {
    // The extractor's own messages are one line and never contain keys; a crash's traceback could
    // hold saved-state data, so it isn't repeated.
    const reason = /Traceback \(most recent call last\)/.test(r.stderr)
      ? 'the extractor stopped with an error on this panel (please report it, with the panel\'s software version)'
      : r.stderr.trim().split('\n').pop() || `it ended with code ${r.code}`;
    throw new Error(`reading the switches failed: ${reason}`);
  }
  const text = r.stdout.toString('utf8');
  try {
    parseKeys(text);
  } catch (err) {
    throw new Error(`the panel's answer isn't a usable keys file (${(err as Error).message})`, { cause: err });
  }
  const { devices } = parseDevices(JSON.parse(text) as Record<string, unknown>);
  return { text, devices };
}

/**
 * The panel's own name in the Brilliant app ("Family Room Control"), or null if it can't be read:
 * only a nicer default, so a failure never stops the setup.
 */
export async function readPanelName(shell: PanelShell, root = pluginRoot()): Promise<string | null> {
  try {
    const r = await shell.run(`${PANEL_PYTHON} -`, readFileSync(join(root, 'tools', 'panel-name.py')), 30_000);
    if (r.code !== 0) return null;
    const name = (JSON.parse(r.stdout.toString('utf8')) as { name?: unknown }).name;
    return typeof name === 'string' && name.trim() ? name.trim().slice(0, 64) : null;
  } catch {
    return null;
  }
}

/** The remote side of an install: files arrive as JSON on stdin (no extra tools needed on the panel). */
function installCommand(): string {
  const unpack = [
    'import base64, json, os, sys',
    'for name, data in json.load(sys.stdin).items():',
    `    path = os.path.join("${REMOTE}", name)`,
    '    with open(path, "wb") as f:',
    '        f.write(base64.b64decode(data))',
  ].join('\n');
  return `set -e
# Only this computer may connect to the agent: the address the panel sees this login from (IPv4,
# as the agent listens on IPv4). Worked out first, so nothing is installed without it.
allow=\${SSH_CLIENT%% *}
allow=\${allow#::ffff:}
case "$allow" in ''|*[!0-9.]*) echo "can't tell Homebridge's IPv4 address (SSH_CLIENT: $allow): log in to the panel by its IPv4 address" >&2; exit 1 ;; esac
mkdir -p ${REMOTE} && chmod 700 ${REMOTE}
${PANEL_PYTHON} -c '${unpack}'
chown -R root:root ${REMOTE}
chmod 700 ${REMOTE}
chmod 600 ${REMOTE}/token ${REMOTE}/brilliant_local_agent.py
chmod 644 ${REMOTE}/brilliant-local-agent.service
sed -i "s#--token-file ${REMOTE}/token#--token-file ${REMOTE}/token --allow $allow#" ${REMOTE}/brilliant-local-agent.service
grep -q -- "--allow $allow" ${REMOTE}/brilliant-local-agent.service
mv ${REMOTE}/brilliant-local-agent.service /etc/systemd/system/brilliant-local-agent.service
systemctl daemon-reload
systemctl enable brilliant-local-agent >/dev/null
since=$(date '+%Y-%m-%d %H:%M:%S')
systemctl restart brilliant-local-agent
i=0
while [ $i -lt 45 ]; do
  sleep 1
  i=$((i + 1))
  journalctl -u brilliant-local-agent --since "$since" --no-pager -o cat 2>/dev/null | grep -q 'listening on port' && break
done
state=$(systemctl is-active brilliant-local-agent)
# Alive but never listening (hung on the bus) is not "running".
journalctl -u brilliant-local-agent --since "$since" --no-pager -o cat 2>/dev/null | grep -q 'listening on port' || state="$state-not-listening"
echo "agent: $state"
journalctl -u brilliant-local-agent -n 4 --no-pager -o cat 2>/dev/null || true`;
}

export interface AgentInstall {
  active: boolean;
  /** The agent's last log lines on the panel (never the token). */
  log: string;
}

/** Installs (or reinstalls, after a panel update) the agent with this token and port. */
export async function installAgent(shell: PanelShell, token: string, port: number, root = pluginRoot()): Promise<AgentInstall> {
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('the token must be 64 hex characters');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('the port must be 1 to 65535');
  // The agent reports the plugin release it came with, so the settings page can say which panels are behind.
  const release = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: unknown }).version;
  const agent = Buffer.from(readFileSync(join(root, 'agent', 'brilliant_local_agent.py'), 'utf8').replace("RELEASE = '__RELEASE__'", `RELEASE = '${typeof release === 'string' && /^[0-9A-Za-z.+-]{1,40}$/.test(release) ? release : '__RELEASE__'}'`));
  const unit = readFileSync(join(root, 'agent', 'brilliant-local-agent.service'), 'utf8').replace(`--token-file ${REMOTE}/token`, `--token-file ${REMOTE}/token --port ${port}`);
  const files = {
    'brilliant_local_agent.py': agent.toString('base64'),
    'brilliant-local-agent.service': Buffer.from(unit).toString('base64'),
    token: Buffer.from(`${token}\n`).toString('base64'),
  };
  const r = await shell.run(installCommand(), JSON.stringify(files), 150_000);
  const out = r.stdout.toString('utf8');
  if (r.code !== 0) throw new Error(`installing the agent failed: ${r.stderr.trim().split('\n').pop() || `code ${r.code}`}`);
  return { active: /^agent: active$/m.test(out), log: out.replace(/^agent: \w+\n?/m, '').trim() };
}

export async function uninstallAgent(shell: PanelShell): Promise<void> {
  const r = await shell.run(`systemctl disable --now brilliant-local-agent 2>/dev/null || true; rm -f /etc/systemd/system/brilliant-local-agent.service; systemctl daemon-reload; rm -rf ${REMOTE}`);
  if (r.code !== 0) throw new Error(`removing the agent failed: ${r.stderr.trim() || `code ${r.code}`}`);
}

/** Whether something accepts a connection on host:port within `ms` (for Root SSH on 22, or the agent). */
export function isOpen(host: string, port: number, ms = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new Socket();
    const done = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(ms, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.connect(port, host);
  });
}
