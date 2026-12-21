// Everything the mesh accessories share: the radio helper connection, the mesh client, the
// keys, the sequence number and the regular state reads.
import type { Logging } from 'homebridge';
import { join } from 'node:path';

import type { MeshSettings } from './config.js';
import { MeshClient, type MeshTrace } from './mesh/client.js';
import { LIMITS_FOLDER, SensorLimits } from './limits.js';
import { SensorLog } from './sensorLog.js';
import { PROP_MOTION_DETECTED } from './mesh/messages.js';
import { appName, companionGroups, resolveMesh, type DiscoveredSwitch, type ResolvedMesh } from './mesh/devices.js';
import { loadKeysFile } from './mesh/keys.js';
import { MeshCredentials } from './mesh/pdu.js';
import { HelperRadio, type Radio } from './mesh/radio.js';
import { SequenceStore, type SequenceSource } from './mesh/sequence.js';

export interface MeshLinkOptions {
  settings: MeshSettings;
  log: Logging;
  /** Homebridge's storage folder (the sequence number is kept there). */
  storagePath: string;
  /** For tests: a radio and keys instead of the helper and the keys file. */
  radio?: Radio;
  credentials?: MeshCredentials;
  /** For tests: the switches a keys file would list. */
  devices?: DiscoveredSwitch[];
  sequence?: SequenceSource;
  /** Pause between the reads of a poll, so the radio isn't flooded. */
  pollGapMs?: number;
  /** How long after the radio comes up the sensors' thresholds are read (tests make it short). */
  limitsDelayMs?: number;
  /** For tests: shorter reply timeouts. */
  replyTimeoutMs?: number;
  attempts?: number;
}

export class MeshLink {
  readonly client: MeshClient;
  readonly radio: Radio;
  /** The lights, motion sensors and companions to use: the keys file's switches with the settings applied. */
  readonly resolved: ResolvedMesh;
  /** The motion sensor level log, when the settings ask for it. */
  private sensorLog: SensorLog | null = null;
  private limits: SensorLimits | null = null;
  /** The switches that report motion (the Sensors and Details tabs list them). */
  /** Every switch in the keys file with its name in the Brilliant app (hidden and non-motion ones too). */
  deviceNames: Array<{ address: number; brilliant: string | null; companion: boolean }> = [];
  readonly sensors: { address: number; name: string; companion: boolean; brilliant: string | null; lightSwitch: number | null }[];
  /** Each switch's name in the Brilliant app (from the keys file), for finding its copy on the panels. */
  readonly brilliantNames = new Map<number, string>();
  private readonly upListeners: Array<() => void> = [];
  /** Called after the plugin changed a light for Home and the switch confirmed it (the panels may want to know). */
  onHomeChange: ((name: string, state: { on: boolean; level?: number }, address: number) => void) | null = null;
  /** Told the moment Home's brightness slider asks for a level on a light: a level chosen on purpose (the motion rules leave it alone). */
  readonly homeLevelListeners = new Set<(address: number) => void>();
  /** Set by the platform when the panels' copies are kept in step: a motion threshold change on a switch also goes to the panels. */
  copyThresholds: ((address: number, low: number, high: number) => Promise<{ ok: boolean; message: string }>) | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private polling = false;
  private stopped = false;
  private shapeSaid = '';
  private readonly pollGapMs: number;

  /** Throws (with a message fit for the log) when the keys file can't be used. */
  constructor(private readonly o: MeshLinkOptions) {
    const s = o.settings;
    let credentials = o.credentials;
    let devices = o.devices ?? [];
    if (!credentials) {
      if (!s.keysFile) throw new Error('no keys file is set: set up a panel on the settings page (Setup tab), or enter the keys file');
      const loaded = loadKeysFile(s.keysFile);
      if (loaded.warning) o.log.warn(`Mesh: ${loaded.warning}`);
      for (const problem of loaded.deviceProblems) o.log.warn(`Mesh: ${problem}.`);
      credentials = new MeshCredentials(loaded.keys);
      devices = loaded.devices;
    }
    if (s.discover && devices.length) {
      const lights = devices.filter((d) => d.role === 'light').length;
      o.log.info(`Mesh: the keys file lists ${devices.length} switch(es): ${lights} with a light, ${devices.length - lights} companion(s).`);
    }
    this.resolved = resolveMesh(s, devices);
    for (const d of devices) if (appName(d)) this.brilliantNames.set(d.address, appName(d) as string);
    // Names for the debug log: the settings' names over the keys file's.
    const names = new Map<number, string>();
    for (const d of devices) if (d.name) names.set(d.address, d.name);
    // A switch's light name over its motion sensor's (same address).
    for (const a of [...this.resolved.motionSensors, ...this.resolved.lights]) if (a.name) names.set(a.address, a.name);
    for (const problem of this.resolved.problems) o.log.warn(`Mesh: ${problem}.`);
    for (const note of this.resolved.notes) o.log.info(`Mesh: ${note}.`);
    this.radio = o.radio ?? new HelperRadio(s.radioSocket);
    // One listener per accessory: many accessories are normal, not a leak.
    this.radio.setMaxListeners(0);
    const sequence = o.sequence ?? new SequenceStore(join(o.storagePath, 'brilliant-local', `sequence-${s.address}.json`));
    this.client = new MeshClient(credentials, this.radio, sequence, {
      address: s.address,
      replyTimeoutMs: o.replyTimeoutMs,
      attempts: o.attempts,
      neverSend: this.resolved.companions,
      trace: (event) => {
        o.log.debug(formatTrace(event, (address) => names.get(address), s.address));
        this.sensorLog?.onTrace(event);
      },
    });
    this.pollGapMs = o.pollGapMs ?? 300;
    // Every switch that sends motion (the keys file says; older files don't, so those count), not
    // the ones hidden in the settings; companions too: they're only ever asked property reads (and
    // a threshold change the settings page asks for). Named as in the debug log.
    const lightOf = new Map<number, number>();
    for (const g of companionGroups(devices)) for (const f of g.followers) lightOf.set(f, g.source);
    const sensors = devices
      .filter((d) => d.motion !== false && !s.hide.includes(d.address))
      // The settings page's sensor tables show the motion sensor's name as Home gets it (the light's name is only for a switch without a sensor)
      .map((d) => ({ address: d.address, name: this.resolved.motionSensors.find((m) => m.address === d.address)?.name ?? names.get(d.address) ?? `Switch ${d.address}`, companion: this.resolved.companions.includes(d.address) || d.role === 'companion', brilliant: appName(d), lightSwitch: lightOf.get(d.address) ?? null }));
    this.sensors = sensors;
    this.deviceNames = devices.map((d) => ({ address: d.address, brilliant: appName(d), companion: d.role === 'companion' }));
    if (s.logSensorLevels) {
      const file = join(o.storagePath, 'brilliant-local', 'sensor-levels.csv');
      // The Sensors & tuning tab's own threshold reads (below) are handed to it, so they aren't read twice.
      this.sensorLog = new SensorLog({ file, sensors, plugin: s.address, client: this.client, isUp: () => this.radio.isUp, log: o.log, limitsFromElsewhere: sensors.length > 0 });
      o.log.info(`Mesh: logging ${sensors.length} motion sensor(s)' levels to ${file}.`);
    }
    // The settings page's Sensors tab: their thresholds, read and changed here.
    if (sensors.length) {
      this.limits = new SensorLimits({ dir: join(o.storagePath, LIMITS_FOLDER), sensors, client: this.client, isUp: () => this.radio.isUp, log: o.log, startDelayMs: o.limitsDelayMs, mirror: s.mirrorCompanions ? companionGroups(devices).filter((g) => sensors.some((x) => x.address === g.source)).map((g) => ({ source: g.source, followers: g.followers.filter((a) => sensors.some((x) => x.address === a)) })).filter((g) => g.followers.length) : [], copies: (a, l, h) => (this.copyThresholds ? this.copyThresholds(a, l, h) : Promise.resolve({ ok: true, message: '' })), onRead: (a, l, h) => this.sensorLog?.noteLimits(a, l, h) });
    }

    // A switch renamed in the Brilliant app: its new name is picked up whenever the radio (re)connects, no restart needed.
    const refreshNames = (): void => {
      if (o.credentials || !s.keysFile) return; // devices were handed in: nothing to read again
      try {
        const now = loadKeysFile(s.keysFile).devices;
        // A different set of switches (the panel was read again since this started): said once, it needs a restart.
        const shape = (list: { address: number; role: string }[]): string => list.map((d) => `${d.address}:${d.role}`).sort().join(',');
        if (now.length && shape(now) !== shape(devices) && shape(now) !== this.shapeSaid) {
          this.shapeSaid = shape(now);
          const added = now.filter((d) => !devices.some((x) => x.address === d.address)).map((d) => d.name ?? d.address);
          const removed = devices.filter((d) => !now.some((x) => x.address === d.address)).map((d) => d.name ?? d.address);
          const roles = now.filter((d) => devices.some((x) => x.address === d.address && x.role !== d.role)).map((d) => d.name ?? d.address);
          const bits = [added.length ? `added: ${added.join(', ')}` : '', removed.length ? `no longer listed: ${removed.join(', ')}` : '', roles.length ? `light or companion changed: ${roles.join(', ')}` : ''].filter(Boolean);
          o.log.warn(`Mesh: the keys file now lists different switches (${bits.join('; ')}). Restart the plugin's child bridge (or Homebridge) to use them.`);
        }
        for (const d of now) {
          const nowName = appName(d);
          if (!nowName) continue;
          const before = this.brilliantNames.get(d.address);
          if (before === nowName) continue;
          this.brilliantNames.set(d.address, nowName);
          const sensor = sensors.find((x) => x.address === d.address);
          if (sensor) sensor.brilliant = nowName;
          if (before) o.log.info(`Mesh: the switch "${before}" (${d.address}) is now called "${nowName}" in the Brilliant app; the panels' copy is found by that name from now on. (Its name in Home is unchanged.)`);
        }
      } catch (err) {
        o.log.debug(`Mesh: the keys file couldn't be read again: ${(err as Error).message}.`);
      }
    };
    this.radio.on('up', () => {
      refreshNames();
      o.log.info('Mesh: connected to the radio helper.');
      this.limits?.onRadioUp();
      for (const f of this.upListeners) f();
      void this.poll();
    });
    this.radio.on('down', (reason) => {
      if (this.stopped) return;
      o.log.warn(`Mesh: radio helper unavailable (${reason}); the switches show as not responding until it's back. Is the brilliant-mesh-radio service running?`);
    });
    this.radio.on('problem', (message) => o.log.warn(`Mesh: ${message}`));
    this.client.on('replay', (address, ignored) => {
      const name = devices.find((d) => d.address === address)?.name;
      o.log.warn(
        `Mesh: ignoring old messages from ${name ? `"${name}" (${address})` : address} (${ignored} so far, each 64 or more sequence numbers older than its newest): ` +
          "a replay, or that switch was reset. If it was reset, its state in Home won't update until the plugin's child bridge (or Homebridge) restarts.",
      );
    });
  }

  get isUp(): boolean {
    return this.radio.isUp;
  }

  /** A panel's own motion sensor, for the level log (if it is on): see SensorLog.panelRow. */
  panelSensorRow(name: string, event: 'motion' | 'cleared' | 'level' | 'stopped' | 'connected', level: number | null, low: number | null, high: number | null): void {
    this.sensorLog?.panelRow(name, event, level, low, high);
  }

  /** A motion input (another sensor, such as a Ring one, passed on by Home or over the socket), for the level log (if it is on). */
  inputSensorRow(name: string, event: 'motion' | 'cleared' | 'connected', why: string): void {
    this.sensorLog?.inputRow(name, event, why);
  }

  /** Calls `f` whenever the radio comes up (for the Details tab's reads). */
  onRadioUp(f: () => void): void {
    this.upListeners.push(f);
  }

  start(): void {
    if (this.radio instanceof HelperRadio) this.radio.start();
    else if (this.radio.isUp) {
      this.limits?.onRadioUp();
      for (const f of this.upListeners) f();
      void this.poll();
    }
    this.sensorLog?.start();
    this.limits?.start();
    if (this.o.settings.pollSeconds > 0) {
      this.pollTimer = setInterval(() => void this.poll(), this.o.settings.pollSeconds * 1000);
    }
  }

  /** The hourly quiet re-read of the motion thresholds (the platform runs it, one module after another). */
  async refreshLimits(): Promise<void> {
    await this.limits?.refresh();
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.sensorLog?.stop();
    this.limits?.stop();
    this.radio.close();
  }

  /** Reads every light's on/off state and brightness; the answers arrive as client events. */
  async poll(): Promise<void> {
    if (this.polling || !this.radio.isUp) return;
    this.polling = true;
    try {
      for (const light of this.resolved.lights) {
        if (this.stopped || !this.radio.isUp) return;
        try {
          await this.client.getOnOff(light.address);
          await this.pause();
          await this.client.getLevel(light.address);
        } catch (err) {
          this.o.log.debug(`[${light.name}] Reading the switch (${light.address}) failed: ${(err as Error).message}.`);
        }
        await this.pause();
      }
    } finally {
      this.polling = false;
    }
  }

  private pause(): Promise<void> {
    return new Promise((r) => setTimeout(r, this.pollGapMs));
  }
}

/**
 * One debug line per command attempt and per message heard, with its timing or signal: what the
 * timing test reads. Names come from the settings or the keys file.
 */
export function formatTrace(e: MeshTrace, nameOf: (address: number) => string | undefined, plugin: number): string {
  const who = (address: number): string => {
    if (address === plugin) return 'Homebridge';
    if (address === 0xffff) return 'everyone';
    const name = nameOf(address);
    return name ? `"${name}" (${address})` : String(address);
  };
  if (e.kind === 'attempt') {
    const what = e.what.replace(/^level (\d+)$/, (_, l: string) => `${Math.round(Number(l) / 10)} %`);
    const reply =
      e.replyMs === null
        ? `no reply within ${e.timeoutMs} ms`
        : `${e.via === 'announcement' ? 'confirmed by its announcement' : 'reply'} ${e.replyMs} ms after going on air`;
    return `Mesh timing: ${who(e.target)} ${what}: try ${e.attempt} of ${e.attempts}, waited ${e.waitedMs} ms, on air ${e.airMs} ms, ${reply}.`;
  }
  const s = e.status;
  const said = !s
    ? e.access.toString('hex')
    : s.kind === 'onoff'
      ? s.on ? 'on' : 'off'
      : s.kind === 'level'
        ? `${Math.round(s.level / 10)} %`
        : s.property === PROP_MOTION_DETECTED
          ? e.dst === plugin
            ? `motion now: ${s.value ? 'yes' : 'no'} (property 0x${s.property.toString(16)}, a read)` // an answer to the plugin's read, not an event
            : s.value ? 'motion' : 'motion cleared'
          : `property 0x${s.property.toString(16)} = ${s.value}`;
  const signal = e.rssi === null ? '' : `, signal ${e.rssi} dBm`;
  return `Mesh heard: ${who(e.src)} → ${who(e.dst)}: ${said}${signal}.`;
}
