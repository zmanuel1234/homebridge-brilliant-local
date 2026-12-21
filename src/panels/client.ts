// The connection to the agent on one Brilliant panel (agent/brilliant_local_agent.py).
//
// Each connection starts with a challenge-response in both directions on the shared token (the
// token itself never crosses the network); then every message is a JSON line
// {"n": <sequence>, "b": "<json body>", "mac": "<HMAC-SHA256>"} under a per-connection key,
// so nothing can be forged, replayed, reordered or injected.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createConnection, type Socket } from 'node:net';

export const AGENT_PROTOCOL_VERSION = 1;

export interface PanelLoad {
  id: string;
  name: string;
  kind: 'light' | 'always_on';
  on: boolean | null;
  level: number | null;
  max: number;
  dimmable: boolean;
  online: boolean;
}

export interface PanelState {
  /** A stable, anonymous id of the panel (a hash of its device id). */
  panel: string;
  loads: PanelLoad[];
  motion: boolean | null;
  /** The motion sensor's level, on the scale of its thresholds; null unless the panel's own motion level reporting is on (an older agent never says). */
  motionLevel: number | null;
}

/** One of the panel's own lights, with the dim range the panel keeps for it. */
export interface PanelLoadDim {
  id: string;
  name: string;
  dimmable: boolean | null;
  dimMin: number | null;
  dimMax: number | null;
  dimMinSet: boolean;
  dimMaxSet: boolean;
}

/** What the agent's read-only "details" answer holds: the panel's own motion sensor and temperatures (null: not reported). */
export interface PanelDetails {
  /** The plugin release the agent was installed from (null: an agent older than this, or one installed by hand). */
  agent?: string | null;
  sensor: { low: number | null; high: number | null; level: number | null; levelOn: boolean | null; screen: boolean | null; lights: boolean | null };
  temps: { cpu: number | null; faceplateMin: number | null; faceplateMax: number | null; modules: { name: string; c: number | null }[] };
  /** The panel's own lights with their dim range (lowest and highest level, the panel's own 0 to 1000 units); null/absent: not reported (an older agent). */
  loads?: PanelLoadDim[] | null;
  /** The panel's stored copy of each mesh light's motion thresholds; null if the panel didn't answer that read. */
  meshLights: { name: string; low: number | null; high: number | null; lowSet: boolean; highSet: boolean }[] | null;
  /** Brilliant's own motion lighting as the panel stores it: which light each switch's motion controls and what it does; null if not read (an older agent, or the panel didn't answer). */
  lightMotion: LightMotionEntry[] | null;
  /** Everything the panel stores for the mesh switches and lights, read only (nothing key-like); null if not read. */
  meshAll: PanelEntry[] | null;
  /** The same for the panel's own entries (its motion sensor, screen, lights); null if not read (an older agent). */
  panelAll: PanelEntry[] | null;
}

export interface MotionWindow {
  days: number[];
  ranges: Array<{ start: number | null; end: number | null; startType: number | null; endType: number | null }>;
}

export interface LightMotionEntry {
  /** The switch whose motion sensor it is, and the light it controls, by their names in the Brilliant app. */
  switch: string;
  light: string;
  /** The switch that hosts the light (its name in the app); the light is that switch's. Empty or missing: unknown. */
  host?: string;
  /** Motion turns the light on / off. A record with both false is only the app's stored default: Brilliant's motion lighting is not active. */
  on: boolean;
  off: boolean;
  seconds: number | null;
  /** A time window limits it. */
  limited: boolean;
  /** The time window as stored: weekdays (0-6) and ranges (seconds into the day, and the two type codes as stored). */
  window?: MotionWindow | null;
  /** The record couldn't be read cleanly, or the light's name isn't unique: what it says is unknown (never "off"). */
  unreadable?: boolean;
  /** Stored under the panel's own motion sensor, not a switch's (the plugin then names the sensor after the panel). */
  panelSensor?: boolean;
  /** The light is one of the panel's own (not a mesh light): the plugin's mesh lights are never matched to it. */
  panelLight?: boolean;
}

export type PanelEntry = { device: string; id: string; name: string; vars: { k: string; v: string; s: boolean }[] };

function parseEntries(list: unknown): PanelEntry[] | null {
  if (!Array.isArray(list)) return null;
  return list.slice(0, 160).flatMap((m: unknown) => {
    const x = m as { device?: unknown; id?: unknown; name?: unknown; vars?: unknown } | null;
    if (!x || typeof x.id !== 'string' || !Array.isArray(x.vars)) return [];
    const vars = x.vars.slice(0, 60).flatMap((r: unknown) => {
      const y = r as { k?: unknown; v?: unknown; s?: unknown } | null;
      return y && typeof y.k === 'string' && typeof y.v === 'string' ? [{ k: y.k.slice(0, 60), v: y.v.slice(0, 80), s: y.s === true }] : [];
    });
    return [{ device: typeof x.device === 'string' ? x.device.slice(0, 20) : '', id: x.id.slice(0, 64), name: typeof x.name === 'string' ? x.name.slice(0, 60) : '', vars }];
  });
}

function parseWindow(w: unknown): MotionWindow | null {
  const x = w as { days?: unknown; ranges?: unknown } | null;
  if (!x || !Array.isArray(x.ranges) || !x.ranges.length) return null;
  const days = (Array.isArray(x.days) ? x.days : []).filter((d): d is number => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6).slice(0, 7);
  const ranges = x.ranges.slice(0, 6).map((r: unknown) => {
    const y = (r ?? {}) as Record<string, unknown>;
    return { start: num(y.start, 0, 86_400), end: num(y.end, 0, 86_400), startType: num(y.startType, 0, 99), endType: num(y.endType, 0, 99) };
  });
  return { days, ranges };
}

function parseLightMotion(list: unknown): LightMotionEntry[] | null {
  if (!Array.isArray(list)) return null;
  return list.slice(0, 300).flatMap((m: unknown) => {
    const x = m as { switch?: unknown; light?: unknown; host?: unknown; on?: unknown; off?: unknown; seconds?: unknown; limited?: unknown; unreadable?: unknown; panelSensor?: unknown; panelLight?: unknown } | null;
    if (!x || typeof x.light !== 'string' || !x.light || typeof x.on !== 'boolean' || typeof x.off !== 'boolean') return [];
    return [{ switch: typeof x.switch === 'string' ? x.switch.slice(0, 60) : '', light: x.light.slice(0, 60), host: typeof x.host === 'string' ? x.host.slice(0, 60) : '', on: x.on, off: x.off, seconds: num(x.seconds, 0, 86_400), limited: x.limited === true, window: parseWindow((x as { window?: unknown }).window), ...(x.unreadable === true ? { unreadable: true } : {}), ...(x.panelSensor === true ? { panelSensor: true } : {}), ...(x.panelLight === true ? { panelLight: true } : {}) }];
  });
}

const num = (v: unknown, low: number, high: number): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= low && v <= high ? v : null);
const flag = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);

/** The agent's details, checked: numbers within sane ranges and short names, never anything else. Null if it isn't the right shape. */
export function parsePanelDetails(data: unknown): PanelDetails | null {
  if (typeof data !== 'object' || data === null) return null;
  const d = data as { sensor?: Record<string, unknown>; temps?: Record<string, unknown>; meshLights?: unknown; lightMotion?: unknown; meshAll?: unknown; panelAll?: unknown; agent?: unknown; loads?: unknown };
  if (typeof d.sensor !== 'object' || d.sensor === null || typeof d.temps !== 'object' || d.temps === null) return null;
  const s = d.sensor;
  const t = d.temps;
  const modules = Array.isArray(t.modules) ? t.modules : [];
  return {
    agent: typeof d.agent === 'string' && /^[0-9A-Za-z.+-]{1,40}$/.test(d.agent) ? d.agent : null,
    sensor: { low: num(s.low, 0, 255), high: num(s.high, 0, 255), level: num(s.level, 0, 100_000), levelOn: flag(s.levelOn), screen: flag(s.screen), lights: flag(s.lights) },
    temps: {
      cpu: num(t.cpu, -50, 200),
      faceplateMin: num(t.faceplateMin, -50, 200),
      faceplateMax: num(t.faceplateMax, -50, 200),
      modules: modules.slice(0, 8).flatMap((m: unknown) => {
        const x = m as { name?: unknown; c?: unknown } | null;
        return x && typeof x.name === 'string' ? [{ name: x.name.slice(0, 60), c: num(x.c, -50, 200) }] : [];
      }),
    },
    meshLights: Array.isArray(d.meshLights)
      ? d.meshLights.slice(0, 40).flatMap((m: unknown) => {
          const x = m as { name?: unknown; low?: unknown; high?: unknown; lowSet?: unknown; highSet?: unknown } | null;
          return x && typeof x.name === 'string' ? [{ name: x.name.slice(0, 60), low: num(x.low, 0, 255), high: num(x.high, 0, 255), lowSet: x.lowSet === true, highSet: x.highSet === true }] : [];
        })
      : null,
    loads: Array.isArray(d.loads)
      ? d.loads.slice(0, 8).flatMap((m: unknown) => {
          const x = m as { id?: unknown; name?: unknown; dimmable?: unknown; dimMin?: unknown; dimMax?: unknown; dimMinSet?: unknown; dimMaxSet?: unknown } | null;
          return x && typeof x.id === 'string' && /^gangbox_peripheral_[0-9]{1,2}$/.test(x.id) && typeof x.name === 'string'
            ? [{ id: x.id, name: x.name.slice(0, 60), dimmable: flag(x.dimmable), dimMin: num(x.dimMin, 0, 1000), dimMax: num(x.dimMax, 0, 1000), dimMinSet: x.dimMinSet === true, dimMaxSet: x.dimMaxSet === true }]
            : [];
        })
      : null,
    lightMotion: parseLightMotion(d.lightMotion),
    meshAll: parseEntries(d.meshAll),
    panelAll: parseEntries(d.panelAll),
  };
}

export interface PanelClientEvents {
  /** The panel's lights or motion changed, or the first state after connecting. A change of only the motion level is not one of these. */
  state: [state: PanelState];
  /** The motion level changed (null: no longer reported, or the panel went away). Kept apart from "state" so a level that moves every
   * second or so never looks like a new report of the lights to the motion rules. */
  level: [level: number | null];
  up: [];
  down: [reason: string];
}

export interface PanelClientOptions {
  host: string;
  port: number;
  /** 64 hex characters, the same as in the agent's token file. */
  token: string;
  /** How long a command may take before it fails. */
  commandTimeoutMs?: number;
  /** A keepalive is sent this often; silence for 2.5× this long drops the connection. */
  pingMs?: number;
}

const hmac = (key: Buffer, text: string) => createHmac('sha256', key).update(text).digest('hex');
const sameHex = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

interface Waiting {
  resolve: (value?: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/** The agent closes at once, before its greeting, when the connection isn't from the address it was installed for. */
export const REFUSED_BEFORE_GREETING =
  "the agent closed the connection before greeting: it only lets in the address Homebridge had when the agent was installed (if Homebridge's address changed, install the agent again; a DHCP reservation keeps it fixed), or it's busy with other logins";

export class PanelClient extends EventEmitter<PanelClientEvents> {
  private socket: Socket | null = null;
  private buffer = '';
  private phase: 'hello' | 'auth' | 'live' = 'hello';
  private clientNonce = '';
  private serverNonce = '';
  private key: Buffer | null = null;
  private outN = 0;
  private inN = 0;
  private nextId = 1;
  private readonly waiting = new Map<number, Waiting>();
  /** Requests to change the panel itself that are waiting: an older agent answers them all with "unknown request". */
  private readonly ownWaiting = new Set<number>();
  private retryMs = 2000;
  private retryTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private lastHeard = 0;
  private closed = false;
  private up = false;
  private lastReason = '';
  /** "down" was already reported for this outage (once, not on every retry). */
  private reportedDown = false;
  /** Reasons already reported during this outage: a new one is reported too, each only once. */
  private readonly reportedReasons = new Set<string>();
  private readonly token: Buffer;
  private readonly commandTimeoutMs: number;
  private readonly pingMs: number;
  state: PanelState | null = null;
  /** A state has arrived since the connection came up: until then every state is a full one, whatever changed. */
  private stateSinceUp = false;

  constructor(private readonly o: PanelClientOptions) {
    super();
    if (!/^[0-9a-f]{64}$/i.test(o.token)) throw new Error('the token must be 64 hex characters');
    this.token = Buffer.from(o.token, 'hex');
    this.commandTimeoutMs = o.commandTimeoutMs ?? 8000;
    this.pingMs = o.pingMs ?? 20_000;
  }

  get isUp(): boolean {
    return this.up;
  }

  start(): void {
    this.connect();
  }

  close(): void {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.socket?.destroy();
    this.markDown('closed');
  }

  /** Switches or dims one of the panel's lights; resolves once the panel confirms. */
  set(load: string, change: { on?: boolean; level?: number }): Promise<void> {
    if (!this.up) return Promise.reject(new Error('the panel agent is not connected'));
    const id = this.nextId++;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error('the panel did not answer'));
      }, this.commandTimeoutMs);
      this.waiting.set(id, { resolve: () => resolve(), reject, timer });
      this.send({ op: 'set', id, load, ...change });
    });
  }

  /**
   * Tells the panel a switch light's new state (off unless the settings turn it on):
   * only on and/or level (0-1000), for the mesh light called `name`. The agent checks everything
   * again and refuses what the panel doesn't mark settable.
   */
  meshSet(name: string, change: { on?: boolean; level?: number }, switchName?: string): Promise<{ readMs: number; writeMs: number } | null> {
    if (!this.up) return Promise.reject(new Error('the panel agent is not connected'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error('the panel did not answer'));
      }, this.commandTimeoutMs);
      this.waiting.set(id, {
        // How long the agent took to find the light and to write (null from an older agent).
        resolve: (body) => {
          const ms = ((body ?? {}) as { ms?: { read?: unknown; write?: unknown } }).ms;
          resolve(ms && typeof ms.read === 'number' && typeof ms.write === 'number' ? { readMs: ms.read, writeMs: ms.write } : null);
        },
        reject,
        timer,
      });
      this.send({ op: 'mesh_set', id, name, ...(switchName ? { switch: switchName } : {}), ...change });
    });
  }

  /** Changes one setting of the panel's copy of a mesh switch (found by the switch's name in the Brilliant app); resolves with what it was and what it is. */
  meshConfig(name: string, key: string, value: number): Promise<{ before: number | null; now: number }> {
    if (!this.up) return Promise.reject(new Error('the panel agent is not connected'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error('the panel did not answer'));
      }, Math.max(this.commandTimeoutMs, 20000));
      this.waiting.set(id, {
        resolve: (body) => {
          const b = (body ?? {}) as { value?: unknown; before?: unknown };
          if (typeof b.value !== 'number') return reject(new Error('the panel sent an answer this plugin cannot read (an older agent needs installing again)'));
          resolve({ before: typeof b.before === 'number' ? b.before : null, now: b.value });
        },
        reject,
        timer,
      });
      this.send({ op: 'mesh_config', id, name, key, value });
    });
  }

  /** Changes one setting of the panel itself (its motion thresholds, screen brightness, volumes); resolves with what it was and what it is. */
  ownConfig(key: string, value: number): Promise<{ before: number | null; now: number }> {
    if (!this.up) return Promise.reject(new Error('the panel agent is not connected'));
    const id = this.nextId++;
    this.ownWaiting.add(id);
    return new Promise((resolve, reject) => {
      // The agent may take up to about 27 s (a read, a write, the read-backs and a put-back): wait longer than that.
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        this.ownWaiting.delete(id);
        reject(new Error('the panel did not answer'));
      }, Math.max(this.commandTimeoutMs, 35000));
      this.waiting.set(id, {
        resolve: (body) => {
          this.ownWaiting.delete(id);
          const b = (body ?? {}) as { value?: unknown; before?: unknown };
          if (typeof b.value !== 'number') return reject(new Error('the panel sent an answer this plugin cannot read (an older agent needs installing again)'));
          resolve({ before: typeof b.before === 'number' ? b.before : null, now: b.value });
        },
        reject: (err) => {
          this.ownWaiting.delete(id);
          reject(err);
        },
        timer,
      });
      this.send({ op: 'own_config', id, key, value });
    });
  }

  /** Changes the dim range (`dimMin` or `dimMax`) of one of the panel's own lights (`gangbox_peripheral_N`); resolves with what it was and what it is. */
  loadConfig(load: string, key: string, value: number): Promise<{ before: number | null; now: number }> {
    if (!this.up) return Promise.reject(new Error('the panel agent is not connected'));
    const id = this.nextId++;
    this.ownWaiting.add(id);
    return new Promise((resolve, reject) => {
      // The agent may take up to about 27 s (a read, a write, the read-backs and a put-back): wait longer than that.
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        this.ownWaiting.delete(id);
        reject(new Error('the panel did not answer'));
      }, Math.max(this.commandTimeoutMs, 35000));
      this.waiting.set(id, {
        resolve: (body) => {
          this.ownWaiting.delete(id);
          const b = (body ?? {}) as { value?: unknown; before?: unknown };
          if (typeof b.value !== 'number') return reject(new Error('the panel sent an answer this plugin cannot read (an older agent needs installing again)'));
          resolve({ before: typeof b.before === 'number' ? b.before : null, now: b.value });
        },
        reject: (err) => {
          this.ownWaiting.delete(id);
          reject(err);
        },
        timer,
      });
      this.send({ op: 'load_config', id, load, key, value });
    });
  }

  /** Asks for the panel's own motion sensor and temperatures: a read, the agent changes nothing. */
  details(): Promise<PanelDetails> {
    if (!this.up) return Promise.reject(new Error('the panel agent is not connected'));
    const id = this.nextId++;
    return new Promise<PanelDetails>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error("the agent didn't answer (an agent installed before this was added needs to be installed again)"));
      }, this.commandTimeoutMs);
      this.waiting.set(id, { resolve: (v) => resolve(v as PanelDetails), reject, timer });
      this.send({ op: 'details', id });
    });
  }

  private connect(): void {
    if (this.closed) return;
    this.lastReason = '';
    this.phase = 'hello';
    this.buffer = '';
    this.key = null;
    this.outN = 0;
    this.inN = 0;
    const socket = createConnection({ host: this.o.host, port: this.o.port });
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.setTimeout(15_000, () => socket.destroy(new Error('connection timed out')));
    let heard = false;
    socket.on('data', (chunk: string) => {
      heard = true;
      try {
        this.receive(chunk);
      } catch (err) {
        // A listener (or anything else) that threw must not become an uncaught exception.
        this.fail(`an error handling the panel's message: ${(err as Error).message}`);
      }
    });
    socket.on('error', (err: NodeJS.ErrnoException) => {
      this.lastReason = err.code === 'ECONNREFUSED' ? 'nothing is listening (is the agent installed and running?)' : err.message;
    });
    socket.on('close', () => {
      if (this.socket === socket) this.socket = null;
      this.markDown(this.lastReason || (heard ? 'the connection closed' : REFUSED_BEFORE_GREETING));
      this.scheduleRetry();
    });
  }

  private scheduleRetry(): void {
    if (this.closed || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      try {
        this.connect();
      } catch {
        // A connection that can't even be started (a bad port, say) is tried again later, never thrown from a timer.
        this.scheduleRetry();
      }
    }, this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, 60_000);
  }

  private markDown(reason: string): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    for (const [, w] of this.waiting) {
      clearTimeout(w.timer);
      w.reject(new Error(reason));
    }
    this.waiting.clear();
    if (this.closed && !this.up) return; // shutting down while already down: nothing new to say
    if (this.up || !this.reportedDown || !this.reportedReasons.has(reason)) {
      this.up = false;
      this.reportedDown = true;
      this.reportedReasons.add(reason);
      this.emit('down', reason);
    }
    // A level from a panel that is gone says nothing now.
    if (this.state && this.state.motionLevel !== null) {
      this.state.motionLevel = null;
      this.emit('level', null);
    }
  }

  private fail(reason: string): void {
    this.lastReason = reason;
    this.socket?.destroy();
  }

  private writeRaw(obj: unknown): void {
    this.socket?.write(`${JSON.stringify(obj)}\n`);
  }

  private send(body: unknown): void {
    if (!this.key) return;
    this.outN++;
    const b = JSON.stringify(body);
    this.writeRaw({ n: this.outN, b, mac: hmac(this.key, `p|${this.outN}|${b}`) });
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > 1_000_000) return this.fail('the panel sent too much without a line break');
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return this.fail('the panel sent something that is not JSON');
      }
      this.lastHeard = Date.now();
      this.handle(msg);
      if (!this.socket) return;
    }
  }

  private handle(msg: Record<string, unknown>): void {
    if (this.phase === 'hello') {
      if (msg.hello !== 'brilliant-local-agent' || typeof msg.nonce !== 'string') return this.fail('that is not a Brilliant Local agent');
      if (msg.version !== AGENT_PROTOCOL_VERSION) return this.fail(`the agent speaks protocol ${String(msg.version)}, the plugin ${AGENT_PROTOCOL_VERSION}: update the agent`);
      this.serverNonce = msg.nonce;
      this.clientNonce = randomBytes(16).toString('hex');
      this.writeRaw({ nonce: this.clientNonce, auth: hmac(this.token, `client|${this.serverNonce}|${this.clientNonce}`) });
      this.phase = 'auth';
      return;
    }
    if (this.phase === 'auth') {
      if (msg.error === 'auth') return this.fail('the panel refused the token (check panels.devices[].token)');
      if (typeof msg.auth !== 'string' || !sameHex(msg.auth, hmac(this.token, `server|${this.clientNonce}|${this.serverNonce}`))) {
        return this.fail("the panel couldn't prove it knows the token");
      }
      this.key = createHmac('sha256', this.token).update(`session|${this.serverNonce}|${this.clientNonce}`).digest();
      this.phase = 'live';
      this.socket?.setTimeout(0);
      this.up = true;
      this.reportedDown = false;
      this.reportedReasons.clear();
      this.lastReason = '';
      this.retryMs = 2000;
      this.pingTimer = setInterval(() => this.keepalive(), this.pingMs);
      this.stateSinceUp = false;
      this.emit('up');
      return;
    }
    const { n, b, mac } = msg;
    if (!this.key || typeof n !== 'number' || typeof b !== 'string' || typeof mac !== 'string') return this.fail('a malformed message');
    if (n !== this.inN + 1 || !sameHex(mac, hmac(this.key, `a|${n}|${b}`))) return this.fail('a message failed its check');
    this.inN = n;
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(b) as Record<string, unknown>;
    } catch {
      return this.fail('a malformed message');
    }
    this.body(body);
  }

  private body(body: Record<string, unknown>): void {
    switch (body.ev) {
      case 'state': {
        if (typeof body.panel !== 'string' || !Array.isArray(body.loads)) return;
        const lv = body.motionLevel;
        const motionLevel = typeof lv === 'number' && Number.isFinite(lv) && lv >= 0 && lv <= 100_000 ? lv : null;
        const next: PanelState = { panel: body.panel, loads: (body.loads as unknown[]).filter((l): l is PanelLoad => typeof l === 'object' && l !== null && typeof (l as PanelLoad).id === 'string' && typeof (l as PanelLoad).name === 'string'), motion: typeof body.motion === 'boolean' ? body.motion : null, motionLevel };
        const prev = this.state;
        const levelChanged = (prev?.motionLevel ?? null) !== motionLevel;
        // Only the level moved: the lights and motion are what they were, so it is not a new report of them.
        const onlyLevel = this.stateSinceUp && prev !== null && levelChanged && JSON.stringify([prev.panel, prev.loads, prev.motion]) === JSON.stringify([next.panel, next.loads, next.motion]);
        this.state = next;
        this.stateSinceUp = true;
        if (!onlyLevel) this.emit('state', next);
        if (levelChanged) this.emit('level', motionLevel);
        return;
      }
      case 'result': {
        const w = typeof body.id === 'number' ? this.waiting.get(body.id) : undefined;
        if (!w) return;
        this.waiting.delete(body.id as number);
        clearTimeout(w.timer);
        if (body.ok === true) w.resolve(body);
        else w.reject(refused(body));
        return;
      }
      case 'details': {
        const w = typeof body.id === 'number' ? this.waiting.get(body.id) : undefined;
        if (!w) return;
        this.waiting.delete(body.id as number);
        clearTimeout(w.timer);
        const parsed = body.ok === true ? parsePanelDetails(body.data) : null;
        if (parsed) w.resolve(parsed);
        else w.reject(new Error(body.ok === true ? 'the agent sent details this plugin cannot read' : `the panel refused: ${typeof body.error === 'string' ? body.error.slice(0, 100) : 'unknown error'}`));
        return;
      }
      case 'error': {
        // An agent from before this request existed answers it with "unknown request" and no id.
        if (body.message !== 'unknown request') return;
        for (const id of [...this.ownWaiting]) {
          const w = this.waiting.get(id);
          if (!w) continue;
          this.waiting.delete(id);
          clearTimeout(w.timer);
          w.reject(new Error("this panel's agent is too old for this: install it again on the Setup tab"));
        }
        return;
      }
      default:
        return;
    }
  }

  private keepalive(): void {
    if (Date.now() - this.lastHeard > this.pingMs * 2.5) return this.fail('the panel stopped answering');
    this.send({ op: 'ping' });
  }
}

/** What an agent sends with a refusal the plugin acts on: the setting isn't one this agent changes (an older agent), the panel
 *  doesn't let it be changed, or the panel doesn't show it. Older agents send no code: then only the words say it. */
export type RefusalCode = 'unsupported' | 'not_writable' | 'not_shown';
const REFUSAL_CODES: readonly RefusalCode[] = ['unsupported', 'not_writable', 'not_shown'];

/** The error for a refused request: its message in words, and the agent's code when it sent a known one. */
function refused(body: Record<string, unknown>): Error & { refusal?: RefusalCode } {
  const err: Error & { refusal?: RefusalCode } = new Error(`the panel refused: ${typeof body.error === 'string' ? body.error.slice(0, 200) : 'unknown error'}`);
  if (typeof body.code === 'string' && (REFUSAL_CODES as readonly string[]).includes(body.code)) err.refusal = body.code as RefusalCode;
  return err;
}

/** The refusal's code: the agent's own, or, for an agent installed before it sent codes, from its words (which that agent
 *  version will never change). */
export function refusalOf(err: unknown): RefusalCode | null {
  const e = err as { refusal?: unknown; message?: unknown };
  if (typeof e?.refusal === 'string' && (REFUSAL_CODES as readonly string[]).includes(e.refusal)) return e.refusal as RefusalCode;
  const message = typeof e?.message === 'string' ? e.message : '';
  if (/not a setting this agent changes/.test(message)) return 'unsupported';
  if (/does not let/.test(message)) return 'not_writable';
  if (/did not show/.test(message)) return 'not_shown';
  return null;
}
