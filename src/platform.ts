import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';

import { join } from 'node:path';

import { MeshLight, MeshMotionSensor, type MeshAccessoryContext } from './accessories.js';
import { parseSettings, type BrilliantLocalSettings } from './config.js';
import { MeshLink, type MeshLinkOptions } from './meshLink.js';
import { brilliantMotionFor, brilliantRecordsOf } from './rules/brilliant.js';
import { MotionRulesRunner } from './rules/runner.js';
import { LiveRules } from './liveRules.js';
import { MotionInput, type InputAccessoryContext } from './inputs.js';
import { InputSocket } from './inputSocket.js';
import { PanelLight, PanelMotion, type PanelAccessoryContext } from './panels/accessories.js';
import { PanelClient, type PanelLoad, type PanelState } from './panels/client.js';
import { DeviceDetails } from './details.js';
import { DeviceTuning } from './tuning.js';
import { PanelLevelKeeper } from './panelLevelKeeper.js';
import { PanelSelf } from './panelSelf.js';
import { PanelCopies } from './panelCopies.js';
import { LIMITS_FOLDER, takeRequestText } from './limits.js';
import { RESET_NAMES_FILE, parseResetNamesRequest, resetNames } from './names.js';
import type { PanelSettings } from './config.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

/** For tests: replaces what MeshLink would otherwise open (radio helper, keys file, sequence file). */
export type MeshLinkOverrides = Pick<MeshLinkOptions, 'radio' | 'credentials' | 'devices' | 'sequence' | 'pollGapMs' | 'limitsDelayMs' | 'replyTimeoutMs' | 'attempts'>;

/**
 * One platform with two independent parts, each turned on in its own settings section:
 *
 * - mesh: the Brilliant switches, over Bluetooth mesh through the radio helper (no panel or cloud);
 * - panels: each panel's own wired loads, through a small agent on the panel (not in this version).
 */
const MESH_PAUSE_MS = 60_000;

interface MeshQueue {
  pending: Map<string, { name: string; state: { on: boolean; level?: number }; panelName: string; switchName?: string; changedAt: number; queuedAt: number }>;
  busy: boolean;
  failures: number;
  pausedUntil: number;
}

export class BrilliantLocalPlatform implements DynamicPlatformPlugin {
  private async refreshAll(): Promise<void> {
    if (this.stopped || !this.mesh?.isUp) return;
    for (const step of [() => this.mesh?.refreshLimits(), () => this.details?.refresh(), () => this.tuning?.refresh()]) {
      if (this.stopped) return;
      try {
        await step();
      } catch (err) {
        this.log.debug(`Refresh: ${(err as Error).message}`);
      }
    }
  }

  /** Accessories Homebridge restored from its cache, by UUID. */
  public readonly accessories = new Map<string, PlatformAccessory>();
  public readonly settings: BrilliantLocalSettings;
  public mesh: MeshLink | null = null;
  public readonly lights: MeshLight[] = [];
  public readonly motionSensors: MeshMotionSensor[] = [];
  public readonly panelClients: PanelClient[] = [];
  /** The names the panels are called in the settings, in the order of `panelClients`. */
  private readonly panelNames: string[] = [];
  private details: DeviceDetails | null = null;
  private rules: MotionRulesRunner | null = null;
  private liveRules: LiveRules | null = null;
  private readonly rawConfig: Record<string, unknown>;
  private tuning: DeviceTuning | null = null;
  private panelSelf: PanelSelf | null = null;
  /** Keeps the panels' motion level reporting on while the level log is on (mesh.logSensorLevels, mesh.keepPanelLevels). */
  private levelKeeper: PanelLevelKeeper | null = null;
  /** Lights whose new state is about to be told to the panels (the last state for a light wins), by mesh address (by name when there is none). */
  private meshTimingShown = 0;
  private readonly meshTell = new Map<string, { timer: NodeJS.Timeout; state: { on: boolean; level?: number } }>();
  private readonly meshTellWarned = new Set<string>();
  private meshTellOk = new Set<string>();
  private readonly meshQueues: MeshQueue[] = [];
  private stopped = false;
  private refreshTimer: NodeJS.Timeout | undefined;
  private namesTimer: NodeJS.Timeout | undefined;
  private copies: PanelCopies | null = null;
  private readonly panelLights = new Map<string, PanelLight>();
  private readonly inputs: MotionInput[] = [];
  private inputSocket: InputSocket | null = null;
  private readonly panelMotion = new Map<string, PanelMotion>();
  /** What each panel's motion sensor showed last (a rule is told only when it goes from false to true; null: not known since it connected). */
  private readonly panelMotionLast = new Map<string, boolean | null>();
  /** Each panel's motion as last written to the level log (only changes are rows). */
  private readonly panelMotionLogged = new Map<string, boolean | null>();

  constructor(
    public readonly log: Logging,
    config: PlatformConfig,
    public readonly api: API,
    private readonly overrides: MeshLinkOverrides = {},
  ) {
    const { settings, errors } = parseSettings((config ?? {}) as Record<string, unknown>);
    this.settings = settings;
    this.rawConfig = (config ?? {}) as Record<string, unknown>;
    for (const error of errors) this.log.error(`Settings: ${error}`);

    this.api.on('didFinishLaunching', () => {
      try {
        this.start();
      } catch (err) {
        // Never let a start-up problem take Homebridge (or its child bridge) down with it.
        this.log.error(`Couldn't finish starting: ${(err as Error).message ?? String(err)}`);
      }
    });
    this.api.on('shutdown', () => {
      try {
        this.stop();
      } catch (err) {
        this.log.debug(`Stopping: ${(err as Error).message}`);
      }
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.set(accessory.UUID, accessory);
  }

  /** The rules follow config.json while the plugin runs (the settings page's Save), without a restart. */
  private watchRules(): void {
    const runner = this.rules;
    const path = this.api.user?.configPath?.();
    if (!runner || !path) return;
    this.liveRules = new LiveRules({
      path,
      platform: PLATFORM_NAME,
      startedWith: this.rawConfig,
      apply: (rules) => runner.update(rules),
      log: this.log,
    });
    this.liveRules.start();
  }

  private start(): void {
    const wanted = new Set<string>();
    const { mesh, panels } = this.settings;

    if (mesh.enabled) {
      try {
        this.mesh = new MeshLink({ settings: mesh, log: this.log, storagePath: this.api.user.storagePath(), ...this.overrides });
      } catch (err) {
        this.log.error(`Mesh: ${(err as Error).message}. The switches show as not responding until this is fixed.`);
        // Keep their accessories: removing them from Home would lose their rooms, scenes and
        // automations over a problem that's usually fixed in a minute (a moved or unreadable file).
        for (const accessory of this.accessories.values()) {
          const kind = (accessory.context as Partial<MeshAccessoryContext>).kind;
          if (kind === 'light' || kind === 'motion') {
            wanted.add(accessory.UUID);
            this.markUnavailable(accessory);
          } else if ((accessory.context as Partial<InputAccessoryContext>).kind === 'motion-input') {
            wanted.add(accessory.UUID); // a Home automation may use it
          }
        }
      }
    } else {
      this.log.info('Mesh: off.');
    }

    if (this.mesh) {
      const link = this.mesh;
      const { lights, motionSensors } = link.resolved;
      const added: PlatformAccessory[] = [];
      for (const light of lights) {
        light.name = this.steadyName('light', light.address, light.name);
        const accessory = this.accessory(wanted, added, { kind: 'light', address: light.address, name: light.name });
        this.lights.push(new MeshLight(this.api, this.log, link, accessory, light));
      }
      for (const sensor of motionSensors) {
        sensor.name = this.steadyName('motion', sensor.address, sensor.name);
        const accessory = this.accessory(wanted, added, { kind: 'motion', address: sensor.address, name: sensor.name });
        this.motionSensors.push(new MeshMotionSensor(this.api, link, accessory, sensor));
      }
      // Registered once their services are set up, as Homebridge expects.
      if (this.settings.motionRules.enabled) {
        for (const name of this.settings.motionRules.inputs) {
          const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:motion-input:${name.toLowerCase()}`);
          wanted.add(uuid);
          let accessory = this.accessories.get(uuid) as PlatformAccessory<InputAccessoryContext> | undefined;
          if (!accessory) {
            accessory = new this.api.platformAccessory<InputAccessoryContext>(name, uuid);
            this.accessories.set(uuid, accessory);
            added.push(accessory);
          }
          accessory.context = { kind: 'motion-input', name };
          if (accessory.displayName !== name) accessory.updateDisplayName(name);
          if (!added.includes(accessory)) this.api.updatePlatformAccessories([accessory]);
          const clash = [...this.accessories.values()].some((a) => a.UUID !== uuid && a.displayName.toLowerCase() === name.toLowerCase());
          if (clash) this.log.warn(`Motion inputs: another tile in Home is also called "${name}". Rename the input on the Rules tab (and restart), or a rule can't tell them apart.`);
          this.inputs.push(new MotionInput(this.api, this.log, accessory, name, () => {
            this.mesh?.inputSensorRow(name, 'motion', 'home');
            this.rules?.onInput(name);
          }));
        }
        if (this.inputs.length) {
          this.inputSocket = new InputSocket({
            folder: join(this.api.user.storagePath(), LIMITS_FOLDER),
            log: this.log,
            onInput: (asked) => {
              const name = this.settings.motionRules.inputs.find((n) => n.toLowerCase() === asked.toLowerCase());
              if (name === undefined) return 'unknown input';
              this.mesh?.inputSensorRow(name, 'motion', 'socket'); // in the level log even if the rules aren't running
              return this.rules?.onInput(name) ? 'ok' : 'not ready';
            },
            // The end of an input's motion: only for the level log (the rules' quiet time counts from the motion).
            onCleared: (asked) => {
              const name = this.settings.motionRules.inputs.find((n) => n.toLowerCase() === asked.toLowerCase());
              if (name === undefined) return 'unknown input';
              this.mesh?.inputSensorRow(name, 'cleared', 'socket');
              return 'ok';
            },
          });
          void this.inputSocket.start();
        }
        if (this.inputs.length) this.log.info(`Motion inputs: ${this.settings.motionRules.inputs.join(', ')} (a switch in Home each; turn it on to tell the rules about motion).`);
      }
      if (added.length) this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, added);
      this.log.info(`Mesh: ${lights.length} light(s) and ${motionSensors.length} motion sensor(s), plugin address ${mesh.address}.`);
      link.start();
      // The level log knows from when each input's motion is in it (for the report's "missed")
      for (const input of this.inputs.length ? this.settings.motionRules.inputs : []) link.inputSensorRow(input, 'connected', 'connected');
      this.rules = new MotionRulesRunner({ link, settings: this.settings.motionRules, log: this.log, stateDir: join(this.api.user.storagePath(), LIMITS_FOLDER), brilliantRecords: () => brilliantRecordsOf(this.details?.panelsNow() ?? []),
        brilliantMotion: () => brilliantMotionFor(this.details?.panelsNow() ?? [], link.deviceNames),
        panelSensors: () => this.settings.panels.devices.filter((p) => p.motion).map((p) => ({ id: p.id, name: `${p.name} Motion${this.suffix()}` })),
        panelLights: () => [...this.panelLights.values()].map((l) => l.ruleInfo).map((i) => ({ id: i.key, name: i.name, dimmable: i.dimmable, max: i.max, level: i.level, on: i.on })),
        panelSet: (id, change) => {
          const light = [...this.panelLights.values()].find((l) => l.ruleInfo.key === id);
          return light ? light.command(change) : Promise.reject(new Error('the panel light is gone'));
        } });
      this.rules.inputsExist = this.inputs.length > 0;
      // Started below, once the panels have put back the lights they had at the last run: a rule for a panel light
      // is then worked out once, with that light known (not warned about as unknown first).
    }

    if (panels.enabled) {
      // Never log the tokens.
      const names = panels.devices.map((p) => p.name).join(', ') || 'none';
      this.log.info(`Panels: ${panels.devices.length} configured (${names}).`);
      for (const panel of panels.devices) {
        try {
          this.startPanel(panel, wanted);
        } catch (err) {
          this.log.error(`[${panel.name}] couldn't start (${(err as Error).message}).`);
        }
      }
    } else {
      this.log.info('Panels: off.');
    }
    if (this.rules) {
      try {
        this.rules.start(); // the lights the panels had at the last run are known now
      } catch (err) {
        this.log.error(`Motion rules: couldn't start (${(err as Error).message}).`);
      }
      this.watchRules();
    }

    // Off by default: keep the panels in step with the switches. After Home changes a
    // switch's light the panels are told too, and a change of a switch's motion thresholds or status
    // light brightness (from the settings page) also goes to the panels' copy.
    if (this.mesh && panels.enabled && panels.updateMeshLights && this.panelClients.length) {
      const link = this.mesh;
      this.copies = new PanelCopies({
        panels: () => this.panelClients.map((client, i) => ({ name: this.panelNames[i], client })),
        brilliantName: (address) => link.brilliantNames.get(address) ?? null,
        log: this.log,
      });
      const copies = this.copies;
      link.copyThresholds = async (address, low, high) => {
        // A copy that fails is tried once more (the panel is sometimes slow to show its own change).
        const write = async (key: 'motionLow' | 'motionHigh', value: number) => {
          const first = await copies.write(address, key, value);
          return first.ok ? first : copies.write(address, key, value);
        };
        const a = await write('motionLow', low);
        const b = await write('motionHigh', high);
        this.details?.onPanelUp(); // the settings page then shows what the panels hold now
        return { ok: a.ok && b.ok, message: a.ok && b.ok ? a.message : [a.ok ? '' : a.message, b.ok ? '' : b.message].filter(Boolean).join(' ') };
      };
      link.onHomeChange = (name, state, address) => this.tellPanels(name, state, address);
      this.log.info('Panels: they will be kept in step with the switches.');
    }

    // The settings page's Details tab: read-only extras from the panels and the switches.
    if (this.mesh || this.panelClients.length) {
      const link = this.mesh;
      this.details = new DeviceDetails({
        dir: join(this.api.user.storagePath(), LIMITS_FOLDER),
        panels: () => this.panelClients.map((client, i) => ({ name: this.panelNames[i], client })),
        switches: link?.sensors ?? [],
        client: link?.client ?? null,
        isUp: () => !!link?.isUp,
        log: this.log,
      });
      this.panelSelf = new PanelSelf({
        dir: join(this.api.user.storagePath(), LIMITS_FOLDER),
        panels: () => this.panelClients.map((client, i) => ({ name: this.panelNames[i], client })),
        log: this.log,
        onChanged: () => this.details?.onPanelUp(),
        onBeforeSet: (panel, key, value) => {
          if (key === 'motionScore') this.levelKeeper?.onUserSet(panel, value === 1);
        },
      });
      this.panelSelf.start();
      // The level log only exists with the mesh (it's the switches' log); the panels' levels go in it too.
      if (link && this.settings.mesh.logSensorLevels && this.settings.mesh.keepPanelLevels && this.panelClients.length) {
        this.levelKeeper = new PanelLevelKeeper({ log: this.log });
        this.panelClients.forEach((client, i) => this.levelKeeper?.add(this.panelNames[i], client));
        this.levelKeeper.start();
      }
      link?.onRadioUp(() => this.details?.onRadioUp());
      if (link?.isUp) this.details.onRadioUp();
      this.details.start();
      if (link) {
        this.tuning = new DeviceTuning({ dir: join(this.api.user.storagePath(), LIMITS_FOLDER), switches: link.sensors, client: link.client ?? null, isUp: () => !!link.isUp, log: this.log, copies: this.copies, onPanelsChanged: () => this.details?.onPanelUp() });
        this.tuning.start();
      }
      // Once an hour, follow what was changed in the Brilliant app: one read after another, so they never collide on a switch.
      this.refreshTimer = setInterval(() => void this.refreshAll(), 3_600_000);
      this.refreshTimer.unref?.();
    }

    // Accessories from earlier settings (or versions) that aren't wanted any more.
    const stale = [...this.accessories.values()].filter((a) => !wanted.has(a.UUID));
    if (stale.length) {
      for (const accessory of stale) {
        this.log.info(`Removed "${accessory.displayName}": it's no longer in the settings.`);
        this.accessories.delete(accessory.UUID);
      }
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    }
    this.watchNameReset();
  }

  /** The settings page's "Use the plugin's names for everything": every tile takes the name the plugin gives it, even one chosen in Home. */
  private watchNameReset(): void {
    if (this.namesTimer) return;
    const file = join(this.api.user.storagePath(), LIMITS_FOLDER, RESET_NAMES_FILE);
    this.namesTimer = setInterval(() => {
      try {
        const text = takeRequestText(file);
        if (text === null || !parseResetNamesRequest(text, Date.now())) return;
        let changed = 0;
        for (const accessory of this.accessories.values()) changed += resetNames(this.api, accessory);
        this.log.info(`Names: ${changed} tile(s) took the plugin's name again${changed ? ' (Home may need a moment, or a reopen, to show them)' : ''}.`);
      } catch (err) {
        this.log.debug(`Names: ${(err as Error).message}`);
      }
    }, 2000);
    this.namesTimer.unref?.();
  }

  /** A cached accessory with nothing behind it: every read in Home answers "No Response". */
  private markUnavailable(accessory: PlatformAccessory): void {
    const { Service, Characteristic, HapStatusError, HAPStatus } = this.api.hap;
    const fail = () => {
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    };
    accessory.getService(Service.Lightbulb)?.getCharacteristic(Characteristic.On).onGet(fail).onSet(fail);
    accessory.getService(Service.Lightbulb)?.getCharacteristic(Characteristic.Brightness).onGet(fail).onSet(fail);
    accessory.getService(Service.MotionSensor)?.getCharacteristic(Characteristic.MotionDetected).onGet(fail);
    accessory.getService(Service.MotionSensor)?.updateCharacteristic(Characteristic.StatusActive, false);
  }

  /**
   * A name made up for want of one ("Brilliant switch 5") never replaces the name a cached accessory already has when the
   * keys file gave no names at all this time: it would rename the tile in Home and back again. A name from the settings, or
   * a keys file that does list names, is believed.
   */
  /** The word added to names ("Test"), with its space; empty when none is set. */
  private suffix(): string {
    return this.settings.nameSuffix ? ` ${this.settings.nameSuffix}` : '';
  }

  private steadyName(kind: 'light' | 'motion', address: number, name: string): string {
    if (!/^Brilliant switch \d+( Motion)?$/.test(name)) return name;
    if ((this.mesh?.brilliantNames.size ?? 0) > 0) return name;
    const m = this.settings.mesh;
    if (m.lights.some((l) => l.address === address) || m.motionSensors.some((x) => x.address === address && x.name)) return name;
    const cached = this.accessories.get(this.api.hap.uuid.generate(`${PLUGIN_NAME}:mesh-${kind}:${address}`));
    const had = (cached?.context as { givenName?: string } | undefined)?.givenName ?? cached?.displayName;
    return had && !/^Brilliant switch \d+( Motion)?$/.test(had) ? had : name;
  }

  /** The cached accessory for this device, or a new one (added to `added`, to be registered). */
  private accessory(wanted: Set<string>, added: PlatformAccessory[], context: MeshAccessoryContext): PlatformAccessory<MeshAccessoryContext> {
    const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:mesh-${context.kind}:${context.address}`);
    wanted.add(uuid);
    const cached = this.accessories.get(uuid) as PlatformAccessory<MeshAccessoryContext> | undefined;
    if (cached) {
      const old = cached.context as { givenName?: string; givenNames?: string[] };
      cached.context = { ...context, givenName: old.givenName, givenNames: old.givenNames } as MeshAccessoryContext;
      if (cached.displayName !== context.name) cached.updateDisplayName(context.name);
      this.api.updatePlatformAccessories([cached]);
      return cached;
    }
    const accessory = new this.api.platformAccessory<MeshAccessoryContext>(context.name, uuid);
    accessory.context = context;
    added.push(accessory);
    this.accessories.set(uuid, accessory);
    return accessory;
  }

  /** Hidden in the settings: listed by the panel's id for the light (it survives a rename on the panel) or by its name. */
  private isHidden(panel: PanelSettings, name: string, id?: string): boolean {
    const n = name.trim().toLowerCase();
    const i = id?.trim().toLowerCase();
    return panel.hide.some((h) => h.toLowerCase() === n || (!!i && h.toLowerCase() === i));
  }

  private panelUuid(kind: PanelAccessoryContext['kind'], panel: string, load: string): string {
    return this.api.hap.uuid.generate(`${PLUGIN_NAME}:${kind}:${panel}:${load}`);
  }

  /**
   * A panel's lights appear once its agent has sent its state: their names and how many there are
   * come from the panel. Until then, accessories cached from an earlier run show "No Response".
   */
  /** After a short pause (a slider sends many values), tells every connected panel a light's new state; problems are logged once. */
  private tellPanels(name: string, state: { on: boolean; level?: number }, address?: number): void {
    const changedAt = Date.now();
    // The panel's entries are found by the switch's name in the Brilliant app (its light name here is the fallback).
    const target = { panelName: name, switchName: address === undefined ? undefined : this.mesh?.brilliantNames.get(address) };
    // One entry per switch: its address, so two lights with the same name can't overwrite each other.
    const key = address === undefined ? name : `#${address}`;
    const earlier = this.meshTell.get(key);
    if (earlier) clearTimeout(earlier.timer);
    const timer = setTimeout(() => {
      this.meshTell.delete(key);
      this.panelClients.forEach((client, i) => {
        if (!client.isUp) return;
        const queue = this.meshQueues[i] ?? (this.meshQueues[i] = { pending: new Map(), busy: false, failures: 0, pausedUntil: 0 });
        if (Date.now() < queue.pausedUntil) return;
        queue.pending.set(key, { name, state, ...target, changedAt, queuedAt: Date.now() }); // only the latest state of each light is kept
        this.drainMeshQueue(client, i, queue).catch((err) => this.log.debug(`[${this.panelNames[i]}] Telling the panel failed: ${(err as Error).message}`));
      });
    }, state.level === undefined ? 100 : 400); // a slider sends many values: wait a little; a plain on/off needs no wait
    timer.unref();
    this.meshTell.set(key, { timer, state });
  }

  /** One update in flight per panel, one after another; three failures in a row pause the panel for a minute. */
  private async drainMeshQueue(client: PanelClient, i: number, queue: MeshQueue): Promise<void> {
    if (queue.busy) return;
    queue.busy = true;
    const panel = this.panelNames[i];
    try {
      while (queue.pending.size && !this.stopped) {
        const [key, { name, state, panelName, switchName, changedAt, queuedAt }] = queue.pending.entries().next().value as [string, MeshQueue['pending'] extends Map<string, infer V> ? V : never];
        queue.pending.delete(key);
        try {
          const sentAt = Date.now();
          const agent = await client.meshSet(panelName, state.level === undefined ? { on: state.on } : { on: state.on, level: state.level }, switchName);
          const doneAt = Date.now();
          queue.failures = 0;
          const what = `${state.on ? 'on' : 'off'}${state.level === undefined ? '' : ` at ${state.level}`}`;
          this.log.debug(`[${panel}] Told the panel about "${name}": ${what}.`);
          // Where the time between the change in Home and the panel's answer went; the first few are shown without debug logging.
          const timing = `[${panel}] Timing for "${name}" (${what}): ${doneAt - changedAt} ms from the mesh switch's confirmation to the panel's answer (waited ${queuedAt - changedAt} ms to batch, ${sentAt - queuedAt} ms in the queue, ${doneAt - sentAt} ms with the panel${agent ? `: finding the light ${agent.readMs} ms, writing ${agent.writeMs} ms` : ''}).`;
          if (this.meshTimingShown++ < 12) this.log.info(timing);
          else this.log.debug(timing);
          const ok = `${panel}|${key}`;
          if (!this.meshTellOk.has(ok)) {
            this.meshTellOk.add(ok);
            this.log.info(`[${panel}] The panel accepted the new state of "${name}".`);
          }
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          const warnKey = `${panel}|${key}|${message}`;
          if (!this.meshTellWarned.has(warnKey)) {
            this.meshTellWarned.add(warnKey);
            this.log.warn(`[${panel}] Couldn't tell the panel about "${name}": ${message}. (Shown once. An older agent needs installing again on the Setup tab.)`);
          }
          if (++queue.failures >= 3) {
            queue.failures = 0;
            queue.pausedUntil = Date.now() + MESH_PAUSE_MS;
            queue.pending.clear();
            break;
          }
        }
      }
    } finally {
      queue.busy = false;
    }
  }

  private startPanel(panel: PanelSettings, wanted: Set<string>): void {
    const client = new PanelClient({ host: panel.host, port: panel.port, token: panel.token });
    this.panelClients.push(client);
    this.panelNames.push(panel.name);
    // Keep this panel's cached accessories until the panel says which loads it has.
    for (const accessory of this.accessories.values()) {
      const ctx = accessory.context as Partial<PanelAccessoryContext>;
      if (ctx.panel !== panel.id) continue;
      if (ctx.kind === 'panel-light' && ctx.load) {
        if (this.isHidden(panel, ctx.name ?? accessory.displayName, ctx.load)) continue; // removed below, as asked
        wanted.add(accessory.UUID);
        const dimmable = !!accessory.getService(this.api.hap.Service.Lightbulb)?.testCharacteristic(this.api.hap.Characteristic.Brightness);
        const placeholder: PanelLoad = { id: ctx.load, name: ctx.name ?? accessory.displayName, kind: 'light', on: null, level: null, max: 1000, dimmable, online: false };
        this.panelLights.set(accessory.UUID, this.wired(new PanelLight(this.api, this.log, client, accessory, placeholder)));
      } else if (ctx.kind === 'panel-motion' && panel.motion) {
        wanted.add(accessory.UUID);
        // Named after the panel as it is called now (a rename follows, unless the name was changed in Home)
        const motionName = `${panel.name} Motion${this.suffix()}`;
        ctx.name = motionName;
        if (accessory.displayName !== motionName) {
          accessory.updateDisplayName(motionName);
          this.api.updatePlatformAccessories([accessory]);
        }
        this.panelMotion.set(accessory.UUID, new PanelMotion(this.api, client, accessory, motionName, this.log));
      }
    }
    client.on('up', () => {
      this.log.info(`[${panel.name}] Connected to the panel agent.`);
      this.details?.onPanelUp();
      this.levelKeeper?.onUp(panel.name);
      this.panelLogRow(panel, 'connected', null); // the level log knows from when this panel's motion is in it
    });
    client.on('down', () => {
      this.panelMotionLast.set(panel.id, null);
      this.panelMotionLogged.set(panel.id, null);
      this.details?.onPanelMotion(panel.name, null);
    });
    client.on('level', (level) => this.panelLevel(panel, level));
    client.on('down', (reason) => this.log.warn(`[${panel.name}] Not connected to the panel agent (${reason}); its lights show as not responding until it's back.`));
    client.on('state', (state) => this.panelState(panel, client, state));
    client.start();
  }

  /** A panel light tells the motion rules when Home's slider chooses a level. */
  private wired(light: PanelLight): PanelLight {
    light.onHomeLevel = () => this.rules?.noteHomeLevelPanel(light.ruleInfo.key);
    return light;
  }

  /** A panel's motion level arrives (only while its motion level reporting is on): the Details tab and the level log. */
  private panelLevel(panel: PanelSettings, level: number | null): void {
    this.details?.onPanelLevel(panel.name, level);
    // A level that stops (the panel turned reporting off, or went away) is a row too, so the report doesn't hold the last one.
    this.panelLogRow(panel, level === null ? 'stopped' : 'level', level);
    this.levelKeeper?.onLevel(panel.name, level);
  }

  /** A row in the motion level log (mesh.logSensorLevels), with the panel's thresholds as last read for the Details tab. */
  private panelLogRow(panel: PanelSettings, event: 'motion' | 'cleared' | 'level' | 'stopped' | 'connected', level: number | null): void {
    if (!this.mesh) return;
    const sensor = this.details?.panelsNow().find((e) => e.name === panel.name)?.details?.sensor;
    this.mesh.panelSensorRow(`${panel.name} Motion`, event, level, sensor?.low ?? null, sensor?.high ?? null);
  }

  private panelState(panel: PanelSettings, client: PanelClient, state: PanelState): void {
    this.details?.onPanelMotion(panel.name, state.motion);
    if (state.motion !== null) {
      // Only a change is a row (a state also arrives on connect and with every change to a light).
      const logged = this.panelMotionLogged.get(panel.id);
      if (typeof logged === 'boolean' && logged !== state.motion) this.panelLogRow(panel, state.motion ? 'motion' : 'cleared', state.motionLevel);
      this.panelMotionLogged.set(panel.id, state.motion);
    }
    const present = new Set<string>();
    const added: PlatformAccessory[] = [];
    const hidden: PlatformAccessory[] = [];
    for (const load of state.loads) {
      if (load.kind !== 'light') continue; // always-on circuits can't be switched
      const uuid = this.panelUuid('panel-light', panel.id, load.id);
      if (this.isHidden(panel, load.name, load.id)) {
        // Hidden in the settings: never an accessory (and removed if it was one, under another name).
        const existing = this.accessories.get(uuid);
        if (existing) hidden.push(existing);
        continue;
      }
      present.add(uuid);
      let light = this.panelLights.get(uuid);
      if (!light) {
        const context: PanelAccessoryContext = { kind: 'panel-light', panel: panel.id, load: load.id, name: load.name };
        const accessory = new this.api.platformAccessory<PanelAccessoryContext>(load.name, uuid);
        accessory.context = context;
        light = this.wired(new PanelLight(this.api, this.log, client, accessory, load));
        this.panelLights.set(uuid, light);
        this.accessories.set(uuid, accessory);
        added.push(accessory);
      }
      light.update(load);
      this.rules?.onPanelLight(light.ruleInfo.key, load.on, load.level);
      // Keep the cached name current, so the start-up hide check uses the panel's name of today.
      const accessory = this.accessories.get(uuid);
      const ctx = accessory?.context as PanelAccessoryContext | undefined;
      if (accessory && ctx && ctx.name !== load.name) {
        ctx.name = load.name;
        this.api.updatePlatformAccessories([accessory]);
      }
    }
    if (panel.motion && state.motion !== null) {
      const uuid = this.panelUuid('panel-motion', panel.id, '');
      present.add(uuid);
      let motion = this.panelMotion.get(uuid);
      if (!motion) {
        const name = `${panel.name} Motion${this.suffix()}`;
        const accessory = new this.api.platformAccessory<PanelAccessoryContext>(name, uuid);
        accessory.context = { kind: 'panel-motion', panel: panel.id, load: '', name };
        motion = new PanelMotion(this.api, client, accessory, name, this.log);
        this.panelMotion.set(uuid, motion);
        this.accessories.set(uuid, accessory);
        added.push(accessory);
      }
      motion.update(state.motion);
      // A state is a level, not an event (it also arrives on connect and with every change to a light): only a rise counts.
      if (state.motion === true && this.panelMotionLast.get(panel.id) === false) this.rules?.onPanelMotion(panel.id);
      this.panelMotionLast.set(panel.id, state.motion);
    } else if (panel.motion) {
      // The panel didn't report its motion sensor this time: No Response, not removed.
      this.panelMotion.get(this.panelUuid('panel-motion', panel.id, ''))?.markMissing();
    }
    if (hidden.length) {
      for (const a of hidden) {
        this.log.info(`[${panel.name}] Removed "${a.displayName}": it's hidden in the settings.`);
        this.accessories.delete(a.UUID);
        this.panelLights.delete(a.UUID);
      }
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, hidden);
    }
    if (added.length) {
      this.log.info(`[${panel.name}] Adding ${added.map((a) => `"${a.displayName}"`).join(', ')}.`);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, added);
    }
    // A load missing from this state is shown as not responding, never removed: an accessory
    // removed from Home loses its room, scenes and automations. Panel accessories are only removed
    // when the panel is taken out of the settings (at start-up).
    for (const [uuid, light] of this.panelLights) {
      const ctx = this.accessories.get(uuid)?.context as Partial<PanelAccessoryContext> | undefined;
      if (ctx?.panel === panel.id && !present.has(uuid)) light.markMissing();
    }
    this.rules?.refreshPanelLights(); // a light that appeared or was renamed can now be named in a rule
  }

  private stop(): void {
    for (const input of this.inputs) input.stop();
    this.inputSocket?.stop();
    for (const p of this.meshTell.values()) clearTimeout(p.timer);
    this.meshTell.clear();
    this.stopped = true;
    this.meshQueues.length = 0;
    // Each on its own: one failing must not skip the rest.
    const each = (f: () => void): void => {
      try {
        f();
      } catch (err) {
        this.log.debug(`Stopping: ${(err as Error).message}`);
      }
    };
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    if (this.namesTimer) clearInterval(this.namesTimer);
    each(() => this.liveRules?.stop());
    each(() => this.rules?.stop());
    each(() => this.details?.stop());
    each(() => this.tuning?.stop());
    each(() => this.panelSelf?.stop());
    each(() => this.levelKeeper?.stop());
    for (const client of this.panelClients) each(() => client.close());
    for (const sensor of this.motionSensors) each(() => sensor.stop());
    each(() => this.mesh?.stop());
  }
}
