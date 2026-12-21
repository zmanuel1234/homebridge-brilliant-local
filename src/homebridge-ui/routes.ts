// What the settings page asks the plugin's settings server to do. Each answer is { ok, message }
// plus data; a panel's password is used to log in, never logged or sent back to the page; it is kept
// (a private file in the plugin's folder) only if the person left "Remember" ticked, and the mesh keys
// never leave the keys file.
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { arch, platform, release } from 'node:os';
import { isIPv4 } from 'node:net';
import { join, resolve, sep } from 'node:path';

import { BackupError, collectBackup, describe as describeBackup, open as openBackup, seal as sealBackup } from '../backup.js';
import { DEFAULT_ADAPTER, DEFAULT_PANEL_PORT, isAdapter } from '../config.js';
import type { BluetoothAdapter } from '../config.js';
import { DETAILS_FILE, DETAILS_REQUEST_FILE, type DetailsState } from '../details.js';
import { isPanelKey, panelValueProblem } from '../panelCopies.js';
import { PANEL_SELF_FILE, PANEL_SELF_REQUEST_FILE, panelLoadProblem, panelSelfProblem, parseWas, type PanelSelfState } from '../panelSelf.js';
import { RULES_FILE, RULES_TEST_FILE, type RulesState } from '../rules/state.js';
import { RESET_NAMES_FILE } from '../names.js';
import { TUNING_FILE, TUNING_REQUEST_FILE, tuningProblem, type TuningState } from '../tuning.js';
import { LIMITS_FOLDER, REQUEST_FILE, STATE_FILE, limitsProblem, postRequest, type LimitsState } from '../limits.js';
import { PLATFORM_NAME } from '../settings.js';
import { parseDevices, type DiscoveredSwitch } from '../mesh/devices.js';
import { discoverPanels, type FoundPanel } from '../setup/discover.js';
import { isFingerprint, readHostKeys, rememberHostKey, writeKeysFile } from '../setup/files.js';
import { helperStatus, installCommand, type HelperStatus } from '../setup/helper.js';
import { SavedPasswords, MAX_PASSWORD_LENGTH } from '../setup/passwords.js';
import { installAgent, isOpen, newToken, pluginRoot, readMesh, readPanelName, uninstallAgent, type AgentInstall, type MeshRead } from '../setup/panel.js';
import { PanelClient } from '../panels/client.js';
import { connectPanel, HostKeyChangedError, type PanelShell } from '../setup/shell.js';

/** A panel's own lights, as its agent reports them (names only: for the Setup card's list). */
export async function readPanelLights(host: string, port: number, token: string, timeoutMs = 8000): Promise<{ id: string; name: string }[]> {
  const client = new PanelClient({ host, port, token });
  try {
    const state = await new Promise<{ loads: { id: string; name: string; kind: string }[] }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the panel's agent didn't answer")), timeoutMs);
      client.once('state', (s) => {
        clearTimeout(timer);
        resolve(s);
      });
      // The first failure, with its reason (nothing listening, the token refused…), at once.
      client.once('down', (reason) => {
        clearTimeout(timer);
        reject(new Error(`the panel's agent didn't answer: ${reason}`));
      });
      client.start();
    });
    return state.loads.filter((l) => l.kind === 'light' && typeof l.name === 'string').map((l) => ({ id: String(l.id), name: l.name }));
  } finally {
    client.close();
  }
}

/** Is the request waiting in this file only the page's own quick panels refresh? (A person's "Read again" may replace that one.) */
function waitingIsPanelsOnly(file: string): boolean {
  try {
    return (JSON.parse(readFileSync(file, 'utf8')) as { action?: unknown }).action === 'panels';
  } catch {
    return false;
  }
}

export interface Deps {
  storagePath: string;
  discover: () => Promise<FoundPanel[]>;
  /** Logs in; with `hostKey`, only to a panel with that SSH identity (else HostKeyChangedError). */
  connect: (host: string, password: string, hostKey?: string) => Promise<PanelShell>;
  knownHostKey: (host: string) => string | undefined;
  rememberHostKey: (host: string, fingerprint: string) => void;
  readMesh: (shell: PanelShell) => Promise<MeshRead>;
  readPanelName: (shell: PanelShell) => Promise<string | null>;
  installAgent: (shell: PanelShell, token: string, port: number) => Promise<AgentInstall>;
  uninstallAgent: (shell: PanelShell) => Promise<void>;
  isOpen: (host: string, port: number) => Promise<boolean>;
  /** The passwords the person asked to keep (absent: none are kept). */
  passwords?: Pick<SavedPasswords, 'get' | 'set' | 'forget' | 'hosts'>;
  helperStatus: (adapter: BluetoothAdapter) => Promise<HelperStatus>;
  /** The command that installs the radio service, for the page to show. */
  helperCommand: (adapter: BluetoothAdapter) => string;
  writeKeysFile: (storagePath: string, text: string) => string;
  panelLights: (host: string, port: number, token: string) => Promise<{ id: string; name: string }[]>;
  /** For the report: this plugin's and the Homebridge UI's versions. */
  versions: () => { plugin: string; ui: string };
}

export const realDeps = (storagePath: string): Deps => ({
  storagePath,
  discover: () => discoverPanels(),
  connect: (host, password, hostKey) => connectPanel(host, password, { hostKey }),
  knownHostKey: (host) => readHostKeys(storagePath)[host],
  rememberHostKey: (host, fingerprint) => rememberHostKey(storagePath, host, fingerprint),
  readMesh: (shell) => readMesh(shell),
  readPanelName: (shell) => readPanelName(shell),
  installAgent: (shell, token, port) => installAgent(shell, token, port),
  uninstallAgent: (shell) => uninstallAgent(shell),
  isOpen: (host, port) => isOpen(host, port),
  passwords: new SavedPasswords(join(storagePath, 'brilliant-local')),
  helperStatus: (adapter) => helperStatus(undefined, undefined, undefined, undefined, adapter),
  helperCommand: (adapter) => installCommand(undefined, undefined, adapter),
  writeKeysFile,
  panelLights: (host, port, token) => readPanelLights(host, port, token),
  versions: () => ({ plugin: (JSON.parse(readFileSync(join(pluginRoot(), 'package.json'), 'utf8')) as { version: string }).version, ui: 'unknown' }),
});

type Body = Record<string, unknown> | undefined;
export interface Answer {
  ok: boolean;
  message: string;
  [key: string]: unknown;
}

const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

function host(body: Body): string {
  const h = typeof body?.host === 'string' ? body.host.trim() : '';
  if (!isIPv4(h) && !HOST.test(h)) throw new Error("the panel's address isn't a valid IP address or host name");
  return h.toLowerCase(); // the same panel whatever the case: its identity and its password are looked up by this
}

function port(body: Body): number {
  const p = body?.port ?? DEFAULT_PANEL_PORT;
  if (!Number.isInteger(p) || (p as number) < 1 || (p as number) > 65535) throw new Error('the port must be a whole number from 1 to 65535');
  return p as number;
}

const fail = (err: unknown): Answer => ({
  ok: false,
  message: err instanceof Error ? err.message : String(err),
  // The page then sends this back (with the password again) to accept the panel's new identity.
  ...(err instanceof HostKeyChangedError ? { hostKeyChanged: err.hostKey } : {}),
});

export class SetupRoutes {
  constructor(private readonly d: Deps) {}

  /**
   * The password typed for this request, or else the one kept for this panel. A kept one is used only for a panel whose
   * SSH identity is already known and unchanged: for a new or changed identity the password has to be typed again.
   */
  private password(body: Body, h: string): { pw: string; typed: boolean } {
    const p = body?.password;
    if (typeof p === 'string' && p !== '') {
      if (p.length > MAX_PASSWORD_LENGTH) throw new Error('that password is too long');
      return { pw: p, typed: true };
    }
    const saved = this.d.passwords?.get(h);
    if (saved) {
      const known = this.d.knownHostKey(h);
      if (known && (!isFingerprint(body?.acceptHostKey) || body.acceptHostKey === known)) return { pw: saved, typed: false };
      throw new Error("this panel's identity is new or has changed: type its root password to go on (the saved one isn't sent)");
    }
    throw new Error("enter the panel's root password");
  }

  /** After a login that worked: keep the typed password, or (Remember unticked) forget an older kept one. */
  private afterLogin(body: Body, h: string, picked: { pw: string; typed: boolean }): void {
    if (!picked.typed) return;
    if (body?.remember === false) this.d.passwords?.forget(h);
    else this.d.passwords?.set(h, picked.pw);
  }

  /**
   * Logs in to a panel. Its SSH identity is remembered from the first login and checked before the
   * password is sent; a changed one is accepted only when the page sends it back (`acceptHostKey`).
   */
  private async login(body: Body, h: string, pw: string): Promise<PanelShell> {
    const known = this.d.knownHostKey(h);
    const expected = isFingerprint(body?.acceptHostKey) ? body.acceptHostKey : known;
    const shell = await this.d.connect(h, pw, expected);
    if (shell.hostKey && shell.hostKey !== known) this.d.rememberHostKey(h, shell.hostKey);
    return shell;
  }

  get defaultKeysFile(): string {
    return join(this.d.storagePath, 'brilliant-local', 'mesh.json');
  }

  /** The real path of a file (links followed), so what was checked is what is read; the path itself if it can't be resolved. */
  private resolved(path: string): string {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  }

  /** A keys file the page may show the switches of: in the plugin's storage folder, or the saved one. */
  private mayRead(path: string): boolean {
    const real = (p: string): string => {
      try {
        return realpathSync(p);
      } catch {
        return resolve(p); // a missing file: at least without ".." in it
      }
    };
    const own = real(join(this.d.storagePath, 'brilliant-local'));
    if (real(path).startsWith(own + sep)) return true;
    try {
      const config = JSON.parse(readFileSync(join(this.d.storagePath, 'config.json'), 'utf8')) as { platforms?: { platform?: string; mesh?: { keysFile?: unknown } }[] };
      return (config.platforms ?? []).some((p) => p?.platform === PLATFORM_NAME && typeof p.mesh?.keysFile === 'string' && p.mesh.keysFile.trim() === path);
    } catch {
      return false;
    }
  }

  /** Helper, panels (agent reachable, Root SSH on) and the switches the keys file lists. */
  async status(body: Body): Promise<Answer> {
    try {
      // The adapter the page shows (saved or not): the command and the check follow it.
      const adapter = isAdapter(body?.adapter) ? body.adapter : DEFAULT_ADAPTER;
      const helper = await this.d.helperStatus(adapter);
      const list = Array.isArray(body?.panels) ? (body.panels as Body[]) : [];
      const panels = await Promise.all(
        list.slice(0, 16).map(async (p) => {
          try {
            const h = host(p);
            const [agent, rootSsh] = await Promise.all([this.d.isOpen(h, port(p)), this.d.isOpen(h, 22)]);
            return { host: h, agent, rootSsh };
          } catch {
            return { host: typeof p?.host === 'string' ? p.host : '', agent: false, rootSsh: false };
          }
        }),
      );
      // Only its switch list is read, and only from a keys file the settings could use: a .json
      // file in the plugin's folder in Homebridge's storage, or the one already saved in the settings.
      const asked = typeof body?.keysFile === 'string' ? body.keysFile.trim() : '';
      const keysFile = asked.startsWith('/') && asked.endsWith('.json') && this.mayRead(asked) ? asked : this.defaultKeysFile;
      let switches: DiscoveredSwitch[] | null = null;
      let keysProblem = '';
      try {
        switches = parseDevices(JSON.parse(readFileSync(this.resolved(keysFile), 'utf8')) as Record<string, unknown>).devices;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        keysProblem = code === 'ENOENT' ? 'no keys file yet' : code === 'EACCES' ? "the keys file can't be read" : 'the keys file is not valid';
      }
      return { ok: true, message: '', helper, helperCommand: this.d.helperCommand(adapter), panels, switches, keysFile, keysProblem, savedPasswords: this.d.passwords?.hosts() ?? [] };
    } catch (err) {
      return fail(err);
    }
  }

  /** The panels announcing themselves on this network, grouped by Brilliant home (1 = the most panels). */
  async discover(): Promise<Answer> {
    try {
      const found = await this.d.discover();
      const counts = new Map<string, number>();
      for (const p of found) if (p.homeId) counts.set(p.homeId, (counts.get(p.homeId) ?? 0) + 1);
      const homes = [...counts].sort((a, b) => b[1] - a[1]).map(([id]) => id);
      // The home ids themselves stay here: the page only needs to tell homes apart.
      const panels = found.map((p) => ({ host: p.host, home: p.homeId ? homes.indexOf(p.homeId) + 1 : 0, label: p.label }));
      const message = found.length ? '' : 'No panels found. Check that the panels are on and on the same network as Homebridge, or enter an address.';
      return { ok: true, message, panels };
    } catch (err) {
      return fail(`couldn't look for panels: ${(err as Error).message}`);
    }
  }

  /**
   * One login to a panel: optionally reads the switches (writing the keys file), and installs or
   * reinstalls the agent. Keeps the token given (the one already in the settings) or makes one.
   */
  async setUpPanel(body: Body): Promise<Answer> {
    let shell: PanelShell | null = null;
    // Kept when a later step fails: the keys file is written by then, and the page saves it.
    const done: Record<string, unknown> = {};
    let usedSaved = false;
    try {
      const h = host(body);
      const p = port(body);
      const picked = this.password(body, h);
      usedSaved = !picked.typed;
      if (body?.readSwitches !== true && body?.installAgent === false) throw new Error('nothing to do: read the switches, install the agent, or both');
      const token = typeof body?.token === 'string' && /^[0-9a-f]{64}$/i.test(body.token) ? body.token.toLowerCase() : newToken();
      shell = await this.login(body, h, picked.pw);
      this.afterLogin(body, h, picked); // the login worked: the password is right
      const answer: Answer = { ok: true, message: '', host: h, port: p, token };
      // Only for a new panel: a reinstall keeps the name it has.
      if (body?.readName === true) answer.panelName = done.panelName = await this.d.readPanelName(shell);
      if (body?.readSwitches === true) {
        const read = await this.d.readMesh(shell);
        answer.keysFile = done.keysFile = this.d.writeKeysFile(this.d.storagePath, read.text);
        answer.switches = done.switches = read.devices;
      }
      if (body?.installAgent !== false) {
        const agent = await this.d.installAgent(shell, token, p);
        answer.agent = agent.active;
        answer.agentLog = agent.log;
      }
      const parts = [answer.switches ? `found ${(answer.switches as unknown[]).length} switches` : '', answer.agent === true ? 'the agent is running' : answer.agent === false ? "the agent was installed but wasn't running after 45 s (a slow panel can take longer: the Setup tab checks again by itself)" : ''].filter(Boolean);
      answer.message = `Done: ${parts.join(', ')}. Now turn Root SSH off again in the Brilliant app, press Save at the bottom, and restart the plugin's child bridge.`;
      return answer;
    } catch (err) {
      const failed = fail(err);
      if (usedSaved && !failed.hostKeyChanged) failed.message += ' (The saved password for this panel was used: type the right one to replace it.)';
      return { ...failed, ...done };
    } finally {
      shell?.close();
    }
  }

  /**
   * A report for an issue: versions, the radio service, the settings and the keys file's switches,
   * and whether each panel's agent answers. Never includes tokens, keys, passwords or addresses
   * on the home network (panels are numbered); the lights' names are included.
   */
  async report(body: Body): Promise<Answer> {
    const lines: string[] = [];
    const add = (s: string) => lines.push(s);
    try {
      const v = this.d.versions();
      add(`homebridge-brilliant-local ${v.plugin}; Homebridge UI ${v.ui}; Node.js ${process.version}; ${platform()} ${release()} ${arch()}`);
      const config = body?.config && typeof body.config === 'object' ? (body.config as Record<string, unknown>) : {};
      const mesh = config.mesh && typeof config.mesh === 'object' ? (config.mesh as Record<string, unknown>) : {};
      const wanted = isAdapter(mesh.adapter) ? mesh.adapter : DEFAULT_ADAPTER;
      const helper = await this.d.helperStatus(wanted);
      add(`Radio service: ${helper.running ? 'running' : 'not running'}, socket ${helper.socket ? 'present' : 'missing'}, helper ${helper.current ? 'current' : 'older or not installed'}`);
      const found = helper.adapters.map((a) => `${a.name} (${a.usb ? 'USB' : 'built-in'})`).join(', ') || 'none found';
      add(`Bluetooth: set to ${wanted}; service set up with ${helper.adapter ?? 'nothing (not installed)'}${helper.adapterOk ? '' : ' (install it again)'}; adapters: ${found}`);
      // Only the settings known to be harmless, never paths outside Homebridge's storage.
      const shown: Record<string, unknown> = {};
      for (const key of ['enabled', 'discover', 'motionAll', 'hide', 'lights', 'motionSensors', 'companions', 'address', 'pollSeconds', 'adapter', 'logSensorLevels', 'keepPanelLevels']) {
        if (mesh[key] !== undefined) shown[key] = mesh[key];
      }
      const keysFile = typeof mesh.keysFile === 'string' && mesh.keysFile.trim() ? mesh.keysFile.trim() : '';
      const storage = this.d.storagePath.replace(/\/+$/, '') + '/';
      if (keysFile) shown.keysFile = keysFile.startsWith(storage) ? '<Homebridge storage>/' + keysFile.slice(storage.length) : '<elsewhere>';
      if (mesh.radioSocket !== undefined) shown.radioSocket = mesh.radioSocket === '/run/brilliant-mesh/radio.sock' ? 'default' : 'changed';
      add(`Switch settings: ${JSON.stringify(shown)}`);
      if (keysFile && !(keysFile.startsWith('/') && keysFile.endsWith('.json') && this.mayRead(keysFile))) {
        add('Keys file: not checked here (it is not a .json file in the plugin\'s folder or the saved one)');
      } else if (keysFile) {
        try {
          const readFrom = this.resolved(keysFile);
          const mode = (statSync(readFrom).mode & 0o777).toString(8);
          const { devices, problems } = parseDevices(JSON.parse(readFileSync(readFrom, 'utf8')) as Record<string, unknown>);
          add(`Keys file: readable, mode ${mode}, ${devices.length} switch(es)${problems.length ? `, problems: ${problems.join('; ')}` : ''}`);
          for (const s of devices) add(`  ${s.address} ${s.role} ${s.name ?? '(no name)'}${s.motion === undefined ? '' : s.motion ? ', motion set up' : ', no motion in Brilliant'}`);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          add(`Keys file: ${code === 'ENOENT' ? 'missing' : code === 'EACCES' ? 'not readable' : 'not valid JSON'}`);
        }
      }
      const panels = config.panels && typeof config.panels === 'object' ? (config.panels as Record<string, unknown>) : {};
      const list = Array.isArray(panels.devices) ? (panels.devices as Body[]) : [];
      add(`Panels: ${panels.enabled === true ? 'on' : 'off'}, ${list.length} configured`);
      for (const [i, p] of list.entries()) {
        let reach = 'address not valid';
        try {
          const h = host(p);
          const pt = port(p);
          const [agent, ssh] = await Promise.all([this.d.isOpen(h, pt), this.d.isOpen(h, 22)]);
          reach = `agent ${agent ? 'answers' : 'not answering'} on port ${pt}, Root SSH ${ssh ? 'on' : 'off'}`;
        } catch {
          /* reported as not valid */
        }
        const token = typeof p?.token === 'string' && /^[0-9a-f]{64}$/i.test(p.token) ? 'set' : 'missing or not valid';
        const hidden = Array.isArray(p?.hide) ? (p.hide as unknown[]).length : 0;
        add(`  panel ${i + 1}: ${reach}; token ${token}; motion ${p?.motion === true ? 'on' : 'off'}; ${hidden} light(s) hidden`);
      }
      lines.push(...this.detailsLines());
      return { ok: true, message: 'Report ready. Tokens, keys, passwords and network addresses are left out; your lights\' and panels\' names are in it.', report: lines.join('\n') };
    } catch (err) {
      return fail(`couldn't make the report: ${(err as Error).message}`);
    }
  }

  /** What the Details tab holds, as report lines: numbers and on/off only (an error text has any address taken out). */
  private detailsLines(): string[] {
    const state = (this.details().state as DetailsState | null) ?? null;
    if (!state) return ['Details: not read yet'];
    const n = (v: unknown): string => (typeof v === 'number' && Number.isFinite(v) ? String(v) : '-');
    const b = (v: unknown): string => (v === true ? 'yes' : v === false ? 'no' : '-');
    const err = (e: unknown): string => String(e).replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<address>').replace(/[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}/gi, '<address>').slice(0, 120);
    const lines = [`Details (read ${typeof state.updated === 'string' ? state.updated : 'never'}):`];
    for (const p of state.panels.slice(0, 16)) {
      const d = p.details;
      const one = d
        ? `motion ${n(d.sensor.low)}/${n(d.sensor.high)}, level ${n(d.sensor.level)}, reporting ${b(d.sensor.levelOn)}; cpu ${n(d.temps.cpu)} C, faceplate ${n(d.temps.faceplateMin)} to ${n(d.temps.faceplateMax)} C, ${d.temps.modules.length} module(s); ${Array.isArray(d.meshLights) ? d.meshLights.length : '-'} light(s) with stored thresholds`
        : 'nothing read';
      lines.push(`  panel ${String(p.name).slice(0, 60)}: ${one}${p.error ? `; error: ${err(p.error)}` : ''}`);
    }
    for (const w of state.switches.slice(0, 200)) {
      const v = w.values ?? {};
      const values = ['motionLow', 'motionHigh', 'motionScore', 'motionDetected', 'temperature', 'led'].map((k) => `${k} ${typeof v[k] === 'boolean' ? b(v[k]) : n(v[k])}`).join(', ');
      lines.push(`  switch ${n(w.address)} ${String(w.name).slice(0, 60)}${w.companion ? ' (companion)' : ''}: ${values}${w.error ? `; error: ${err(w.error)}` : ''}`);
    }
    return lines;
  }

  /** A set-up panel's own lights, from its agent (with the token in the settings), for Hide. */
  async panelLights(body: Body): Promise<Answer> {
    try {
      const token = typeof body?.token === 'string' && /^[0-9a-f]{64}$/i.test(body.token) ? body.token : '';
      if (!token) throw new Error('this panel has no agent token yet: set it up first');
      const loads = await this.d.panelLights(host(body), port(body), token);
      // `lights` are the names (as before); `loads` also carry the panel's own id, which doesn't change when a light is renamed.
      return { ok: true, message: '', lights: loads.map((l) => l.name), loads };
    } catch (err) {
      return fail(err);
    }
  }

  async removeAgent(body: Body): Promise<Answer> {
    let shell: PanelShell | null = null;
    let usedSaved = false;
    try {
      const h = host(body);
      const picked = this.password(body, h);
      usedSaved = !picked.typed;
      shell = await this.login(body, h, picked.pw);
      this.afterLogin(body, h, picked);
      await this.d.uninstallAgent(shell);
      return { ok: true, message: 'The agent was removed from the panel. Turn Root SSH off again in the Brilliant app.' };
    } catch (err) {
      const failed = fail(err);
      if (usedSaved && !failed.hostKeyChanged) failed.message += ' (The saved password for this panel was used: type the right one to replace it.)';
      return failed;
    } finally {
      shell?.close();
    }
  }

  /** The encrypted backup file's text, for the page to download. The passphrase comes from the page and is used once. */
  backup(body: Body): Answer {
    try {
      const pass = typeof body?.passphrase === 'string' ? body.passphrase : '';
      const text = sealBackup(collectBackup(this.d.storagePath, this.d.versions().plugin), pass);
      const lines = describeBackup(openBackup(text, pass)); // checked right away: it opens with this passphrase
      const name = `brilliant-local-backup-${new Date().toISOString().slice(0, 10)}.blb`;
      return { ok: true, message: 'The backup is ready.', file: text, name, lines };
    } catch (err) {
      return err instanceof BackupError ? { ok: false, message: `${err.message[0].toUpperCase()}${err.message.slice(1)}.` } : fail(err);
    }
  }

  /** Opens a backup file with its passphrase and says what is inside (nothing is changed). */
  backupCheck(body: Body): Answer {
    try {
      const text = typeof body?.file === 'string' ? body.file : '';
      if (text.length > 16 * 1024 * 1024) throw new BackupError('this file is too big to be a backup');
      const lines = describeBackup(openBackup(text, typeof body?.passphrase === 'string' ? body.passphrase : ''));
      return { ok: true, message: 'The backup opens.', lines };
    } catch (err) {
      return err instanceof BackupError ? { ok: false, message: `${err.message[0].toUpperCase()}${err.message.slice(1)}.` } : fail(err);
    }
  }

  /** Forgets the password kept for a panel. */
  forgetPassword(body: Body): Answer {
    try {
      this.d.passwords?.forget(host(body));
      return { ok: true, message: 'The saved password was forgotten.' };
    } catch (err) {
      return fail(err);
    }
  }

  /** The sensors' motion thresholds, as the plugin last wrote them (null: it hasn't yet). */
  limits(): Answer {
    let state: LimitsState | null = null;
    try {
      const parsed = JSON.parse(readFileSync(join(this.d.storagePath, LIMITS_FOLDER, STATE_FILE), 'utf8')) as LimitsState;
      if (parsed && Array.isArray(parsed.sensors)) state = parsed;
    } catch {
      // not written yet
    }
    return { ok: true, message: '', state };
  }

  /**
   * Asks the plugin to read the sensors' thresholds, or to set or undo one sensor's: it's written
   * to a file the plugin takes within a couple of seconds, and the page then looks for the
   * answer (`limits()`) under the id returned. The plugin checks it all again.
   */
  limitsRequest(body: Body): Answer {
    try {
      const action = body?.action;
      if (action !== 'read' && action !== 'set' && action !== 'undo') throw new Error('unknown request');
      const request: Record<string, unknown> = { id: randomUUID(), at: Date.now(), action };
      if (action !== 'read') {
        const address = body?.address;
        if (typeof address !== 'number' || !Number.isInteger(address) || address < 1 || address > 0x7fff) throw new Error("that isn't a switch address");
        request.address = address;
      }
      if (action === 'undo') {
        const expect = body?.expect as { low?: unknown; high?: unknown } | null | undefined;
        const problem = limitsProblem(expect?.low, expect?.high);
        if (problem) throw new Error(problem);
        request.expect = { low: expect?.low, high: expect?.high };
      }
      if (action === 'set') {
        const problem = limitsProblem(body?.low, body?.high);
        if (problem) throw new Error(problem);
        request.low = body?.low;
        request.high = body?.high;
      }
      const file = join(this.d.storagePath, LIMITS_FOLDER, REQUEST_FILE);
      postRequest(file, JSON.stringify(request));
      return { ok: true, message: '', id: request.id };
    } catch (err) {
      return fail(err);
    }
  }

  /** What the plugin last read of the panels and switches (read-only; null: it hasn't yet). */
  details(): Answer {
    let state: DetailsState | null = null;
    try {
      const parsed = JSON.parse(readFileSync(join(this.d.storagePath, LIMITS_FOLDER, DETAILS_FILE), 'utf8')) as DetailsState;
      if (parsed && Array.isArray(parsed.panels) && Array.isArray(parsed.switches)) state = parsed;
    } catch {
      // not written yet
    }
    return { ok: true, message: '', state: state ? { ...state, pluginVersion: this.d.versions().plugin } : null };
  }

  /** Asks the plugin to read the panels and switches again, or (`action: "panels"`) only the panels (a file it takes within a couple of seconds). */
  detailsRequest(body?: Body): Answer {
    try {
      const file = join(this.d.storagePath, LIMITS_FOLDER, DETAILS_REQUEST_FILE);
      const action = body?.action === 'panels' ? 'panels' : 'read';
      const id = randomUUID();
      postRequest(file, JSON.stringify({ id, at: Date.now(), action }), action === 'read' ? () => waitingIsPanelsOnly(file) : undefined);
      return { ok: true, message: '', id };
    } catch (err) {
      return fail(err);
    }
  }

  /** What the plugin's motion rules published for the Rules tab (null before the plugin wrote it). */
  rules(): Answer {
    let state: RulesState | null = null;
    try {
      const parsed = JSON.parse(readFileSync(join(this.d.storagePath, LIMITS_FOLDER, RULES_FILE), 'utf8')) as RulesState;
      if (parsed && Array.isArray(parsed.lights) && Array.isArray(parsed.sensors) && Array.isArray(parsed.rules) && Array.isArray(parsed.problems) && parsed.lights.every((l) => Array.isArray(l?.names)) && parsed.sensors.every((x) => Array.isArray(x?.names))) state = { ...parsed, motion: Array.isArray(parsed.motion) ? parsed.motion.filter((m) => m && typeof m.at === 'number' && Number.isFinite(m.at) && typeof m.source === 'string' && typeof m.light === 'string' && typeof m.outcome === 'string' && typeof m.count === 'number').slice(0, 40) : [], brilliant: Array.isArray(parsed.brilliant) ? parsed.brilliant.filter((b) => b && typeof b.light === 'number') : [], records: Array.isArray(parsed.records) ? parsed.records.filter((r) => r && typeof r.light === 'string') : [] };
    } catch {
      // not written yet
    }
    return { ok: true, message: '', state };
  }

  /** "Use the plugin's names for everything": asks the plugin to put its names on every tile (a file it takes within a couple of seconds). */
  resetNames(): Answer {
    try {
      const file = join(this.d.storagePath, LIMITS_FOLDER, RESET_NAMES_FILE);
      const id = randomUUID();
      postRequest(file, JSON.stringify({ id, at: Date.now() }));
      return { ok: true, message: '', id };
    } catch (err) {
      return fail(err);
    }
  }

  /** "Test this rule": asks the plugin to switch these lights on as if motion was seen (a file it takes within a second). */
  rulesTest(body?: Body): Answer {
    try {
      const raw = body?.lights;
      const lights = Array.isArray(raw) ? raw.filter((l): l is number => typeof l === 'number' && Number.isInteger(l) && l >= -0xffff && l <= 0xffff) : [];
      if (!lights.length || lights.length > 32) throw new Error('no light to test');
      const file = join(this.d.storagePath, LIMITS_FOLDER, RULES_TEST_FILE);
      const id = randomUUID();
      postRequest(file, JSON.stringify({ id, at: Date.now(), lights }));
      return { ok: true, message: '', id };
    } catch (err) {
      return fail(err);
    }
  }

  /** The Tuning tab's switches as the plugin last read them (null: it hasn't yet). */
  tuning(): Answer {
    let state: TuningState | null = null;
    try {
      const parsed = JSON.parse(readFileSync(join(this.d.storagePath, LIMITS_FOLDER, TUNING_FILE), 'utf8')) as TuningState;
      if (parsed && Array.isArray(parsed.switches)) state = parsed;
    } catch {
      // not written yet
    }
    return { ok: true, message: '', state };
  }

  /** Asks the plugin to read the tunable settings, or to set or undo one setting on one switch (checked again by the plugin). */
  tuningRequest(body: Body): Answer {
    try {
      const action = body?.action;
      if (action !== 'read' && action !== 'set' && action !== 'undo' && action !== 'panel-set' && action !== 'panel-undo') throw new Error('unknown request');
      const request: Record<string, unknown> = { id: randomUUID(), at: Date.now(), action };
      if (action !== 'read') {
        const address = body?.address;
        if (typeof address !== 'number' || !Number.isInteger(address) || address < 1 || address > 0x7fff) throw new Error("that isn't a switch address");
        request.address = address;
        request.key = body?.key;
        if (action === 'panel-set' || action === 'panel-undo') {
          // The panels' copy of a switch's settings: its own five keys and ranges (the plugin checks again).
          if (!isPanelKey(body?.key)) throw new Error("that isn't a setting the panels' copy has");
          if (action === 'panel-set') {
            const problem = panelValueProblem(body?.key, body?.value);
            if (problem) throw new Error(problem);
            request.value = body?.value;
          }
        } else {
          const value = action === 'set' ? body?.value : body?.expect;
          const problem = tuningProblem(body?.key, value);
          if (problem) throw new Error(problem);
          request[action === 'set' ? 'value' : 'expect'] = value;
        }
      }
      const file = join(this.d.storagePath, LIMITS_FOLDER, TUNING_REQUEST_FILE);
      postRequest(file, JSON.stringify(request));
      return { ok: true, message: '', id: request.id };
    } catch (err) {
      return fail(err);
    }
  }

  /** The answer to the last change of a panel's own setting (null: none yet). */
  panelSelf(): Answer {
    let state: PanelSelfState | null = null;
    try {
      const parsed = JSON.parse(readFileSync(join(this.d.storagePath, LIMITS_FOLDER, PANEL_SELF_FILE), 'utf8')) as PanelSelfState;
      if (parsed && typeof parsed === 'object') state = parsed;
    } catch {
      // not written yet
    }
    return { ok: true, message: '', state };
  }

  /** Asks the plugin to change one setting of a panel itself (checked again by the plugin and by the panel's agent). */
  panelSelfRequest(body: Body): Answer {
    try {
      const panel = body?.panel;
      if (typeof panel !== 'string' || !panel.trim() || panel.length > 64) throw new Error('which panel?');
      let request: Record<string, unknown>;
      if (body?.action === 'mute') {
        if (typeof body.on !== 'boolean') throw new Error('mute on or off?');
        const which = body.which === undefined ? 'all' : body.which;
        if (which !== 'all' && which !== 'media' && which !== 'alert') throw new Error('mute which volume?');
        request = { id: randomUUID(), at: Date.now(), action: 'mute', panel, on: body.on, which, was: parseWas(body.was) };
      } else if (body?.action === 'load') {
        const problem = panelLoadProblem(body.load, body.key, body.value);
        if (problem) throw new Error(problem);
        request = { id: randomUUID(), at: Date.now(), action: 'load', panel, load: body.load, key: body.key, value: body.value };
      } else {
        const problem = panelSelfProblem(body?.key, body?.value);
        if (problem) throw new Error(problem);
        request = { id: randomUUID(), at: Date.now(), action: 'set', panel, key: body?.key, value: body?.value };
      }
      const file = join(this.d.storagePath, LIMITS_FOLDER, PANEL_SELF_REQUEST_FILE);
      postRequest(file, JSON.stringify(request));
      return { ok: true, message: '', id: request.id as string };
    } catch (err) {
      return fail(err);
    }
  }
}
