// Connects the motion rules to the mesh: what the switches report goes to the engine, and what the
// engine decides goes out as commands to the lights. Nothing here is on unless the settings turn the
// rules on and list at least one rule.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Logging } from 'homebridge';

import type { NamedAddress } from '../config.js';
import type { MeshClient } from '../mesh/client.js';
import { levelToPercent, percentToLevel } from '../mesh/messages.js';
import type { MeshLink } from '../meshLink.js';
import { MotionRules, type LightStatus, type RulesEnv } from './engine.js';
import { resolveRules, type MotionRulesSettings } from './settings.js';
import type { BrilliantMotion } from './brilliant.js';
import type { LightMotionEntry } from '../panels/client.js';
import { RULES_FILE, RULES_TEST_FILE, parseRulesTestRequest, type RulesState } from './state.js';
import { takeRequestText, writePrivate } from '../limits.js';
import { isDark, placeFor, sunEvents, systemZone, type Place } from './sun.js';

/** What the runner needs from the mesh link (a fake one does for the tests). */
export interface RulesLink {
  readonly client: Pick<MeshClient, 'on' | 'off' | 'setLevel' | 'setOnOff' | 'getOnOff'> & Partial<Pick<MeshClient, 'getLevel'>>;
  readonly isUp: boolean;
  onHomeChange: MeshLink['onHomeChange'];
  /** Told when Home's brightness slider asks for a level on a light (a level chosen on purpose). */
  readonly homeLevelListeners?: MeshLink['homeLevelListeners'];
  readonly resolved: { lights: NamedAddress[]; motionSensors: NamedAddress[] };
  readonly sensors: MeshLink['sensors'];
}

export interface RunnerOptions {
  link: RulesLink;
  settings: MotionRulesSettings;
  log: Logging;
  /** For tests. */
  now?: () => number;
  zone?: string | null;
  readTab?: (file: string) => string | null;
  tickMs?: number;
  retryPausesMs?: number[];
  /** The folder the settings page reads (the plugin's own folder in Homebridge's storage). Without one nothing is written. */
  stateDir?: string;
  /** What the panels say about Brilliant's own motion lighting, by switch address (empty: unknown). */
  brilliantMotion?: () => ReadonlyMap<number, BrilliantMotion>;
  /** Every motion record the panels hold (where each is stored included), for the settings page. */
  brilliantRecords?: () => readonly LightMotionEntry[];
  /** The panels' own motion sensors a rule may listen to (the panels whose motion sensor is on), by the name the settings use. */
  panelSensors?: () => ReadonlyArray<{ id: string; name: string }>;
  /** The panels' own lights a rule may switch, by the name the settings use (`id` is the panel's id and the light's). */
  panelLights?: () => ReadonlyArray<{ id: string; name: string; dimmable: boolean; max: number; level: number | null; on: boolean | null }>;
  /** Switches or dims one of those lights (`on` and a level 1 to its max, in the panel's own units). */
  panelSet?: (id: string, change: { on?: boolean; level?: number }) => Promise<void>;
}

/** A panel light as the runner knows it: a negative number stands in for its address. */
interface PanelLightInfo {
  id: string;
  name: string;
  dimmable: boolean;
  max: number;
  level: number | null;
}

/** The key of a motion input among the panels' sensors (a panel's id never starts like this). */
export const inputKey = (name: string): string => `input:${name.trim().toLowerCase()}`;

const readTabFile = (file: string): string | null => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

const clock = (ms: number): string => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

export class MotionRulesRunner {
  private engine: MotionRules | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private place: Place | null = null;
  private readonly listeners: Array<() => void> = [];
  private problems: string[] = [];
  /** The last "sunset to sunrise" line logged (it is logged again only when it changes). */
  private sunLine = '';
  private sun: string | null = null;
  private publishTimer: NodeJS.Timeout | null = null;
  private readonly warnedBrilliant = new Set<number>();
  private lastPublished = '';
  private lastPublishedAt = 0;
  private lastPublishedMotionAt = 0;
  private settings: MotionRulesSettings;
  private ruleLights = new Map<number, string>();
  /** A panel's motion sensor has no mesh address: it gets a negative number here (never a real address), kept for as long as the plugin runs. */
  private readonly panelAddress = new Map<string, number>();
  /** The same for the panels' own lights, from the same run of negative numbers. */
  private readonly panelLightAddress = new Map<string, number>();
  private readonly panelLightInfo = new Map<number, PanelLightInfo>();
  private panelLightSignature = '';
  /** The platform made the motion input switches (it does so only when the rules are on at start). */
  inputsExist = false;
  private inputWarnedAt = 0;

  constructor(private readonly o: RunnerOptions) {
    this.settings = o.settings;
  }

  /** The panels' motion sensors as sensors a rule can use (negative numbers stand in for addresses). */
  private panelEntries(): Array<{ address: number; name: string; brilliant: null }> {
    let list: ReadonlyArray<{ id: string; name: string }> = [];
    try {
      list = this.o.panelSensors?.() ?? [];
    } catch {
      // none
    }
    // The motion inputs (switches that something else turns on) are sensors too, from the settings the plugin started with.
    list = [...list, ...this.o.settings.inputs.map((name) => ({ id: inputKey(name), name }))];
    return list.map((p) => {
      let address = this.panelAddress.get(p.id);
      if (address === undefined) {
        address = this.nextPanelAddress();
        this.panelAddress.set(p.id, address);
      }
      return { address, name: p.name, brilliant: null };
    });
  }

  /** The next stand-in address for a panel's sensor or light (one run of negative numbers for both). */
  private nextPanelAddress(): number {
    return -(this.panelAddress.size + this.panelLightAddress.size + 1);
  }

  /** What each panel light is reported to be now, given to the rules that have just been (re)made: a rule made after the report would not know it. */
  private seedPanelLights(): void {
    let list: ReturnType<NonNullable<RunnerOptions['panelLights']>>;
    try {
      list = this.o.panelLights?.() ?? [];
    } catch {
      return;
    }
    for (const p of list) {
      const address = this.panelLightAddress.get(p.id);
      if (address !== undefined && p.on !== null) this.safely(() => this.engine?.onLightState(address, p.on as boolean));
    }
  }

  /** The panels' own lights as lights a rule can switch; also keeps what is known of each (name, range, last level). */
  private panelLightEntries(): Array<{ address: number; name: string }> {
    let list: ReturnType<NonNullable<RunnerOptions['panelLights']>> = [];
    try {
      list = this.o.panelLights?.() ?? [];
    } catch {
      // none
    }
    return list.map((p) => {
      let address = this.panelLightAddress.get(p.id);
      if (address === undefined) {
        address = this.nextPanelAddress();
        this.panelLightAddress.set(p.id, address);
      }
      this.panelLightInfo.set(address, { id: p.id, name: p.name, dimmable: p.dimmable, max: p.max, level: p.level });
      return { address, name: p.name };
    });
  }

  /** The panels' lights changed (one appeared, was renamed or went): work out the rules again, so a rule for one starts to work. */
  refreshPanelLights(): void {
    if (this.stopped) return;
    if (JSON.stringify(this.panelLightEntries().map((e) => [e.address, e.name])) === this.panelLightSignature) return;
    this.safely(() => this.apply());
  }

  /** Home's brightness slider asked for a level on a panel light: a level chosen on purpose. */
  noteHomeLevelPanel(id: string): void {
    const address = this.panelLightAddress.get(id);
    if (address !== undefined) this.engine?.noteHomeLevel(address);
  }

  /** A panel light's state arrives (every report of the panel's lights): feeds the rules like a mesh light's. */
  onPanelLight(id: string, on: boolean | null, level: number | null): void {
    const address = this.panelLightAddress.get(id);
    if (address === undefined) return;
    const info = this.panelLightInfo.get(address);
    if (info && level !== null) info.level = level; // before the state, so a hand switch-on's level can be read at once
    if (on === null || !this.engine) return;
    this.safely(() => this.engine?.onLightState(address, on));
  }

  /** A motion input's switch was turned on (`name` as in the settings): motion at that sensor. */
  onInput(name: string): boolean {
    const address = this.panelAddress.get(inputKey(name));
    if (address === undefined || !this.engine) {
      const now = (this.o.now ?? Date.now)();
      if (now - this.inputWarnedAt > 60_000) {
        this.inputWarnedAt = now;
        this.o.log.warn(`Motion inputs: "${name}" was turned on, but the rules aren't running (or don't know this input yet), so nothing happens.`);
      }
      return false;
    }
    this.safely(() => this.engine?.onMotion(address));
    return true;
  }

  /** A panel's own motion sensor reports motion (`id` is the panel's id in the settings). */
  onPanelMotion(id: string): void {
    const address = this.panelAddress.get(id);
    if (address === undefined || !this.engine) return;
    this.safely(() => this.engine?.onMotion(address));
  }

  start(): void {
    this.publishTimer = setInterval(() => this.safely(() => this.publish()), 5000);
    this.publishTimer.unref?.();
    this.apply();
  }

  /**
   * New settings while the plugin runs (the rules edited and saved on the settings page): the rules change at
   * once, and each light that keeps a rule keeps what the rules know about it (on by the rules, the quiet time
   * counting, a wait after a hand switch-off). A light whose rule is removed is left as it is. Nothing else
   * changes: the radio, the sensors and the names come from the settings the plugin started with.
   */
  update(settings: MotionRulesSettings): void {
    if (this.stopped || JSON.stringify(settings) === JSON.stringify(this.settings)) return;
    const before = this.ruleLights;
    const previous = this.settings;
    this.settings = settings;
    try {
      this.apply();
    } catch (err) {
      this.settings = previous; // so the same settings are tried again, not taken as already applied
      throw err;
    }
    if (settings.enabled && !previous.enabled && this.o.settings.inputs.length && !this.inputsExist) {
      this.o.log.warn('Motion inputs: the rules were switched on while the plugin runs, so the input switches do not exist in Home yet. Restart the child bridge.');
    }
    const removed = [...before].filter(([light]) => !this.ruleLights.has(light)).map(([, name]) => name);
    if (removed.length) {
      this.o.log.info(`Motion rules: no rule for ${removed.join(', ')} any more. ${removed.length === 1 ? 'It stays' : 'They stay'} as ${removed.length === 1 ? 'it is' : 'they are'} now: if ${removed.length === 1 ? 'it is' : 'they are'} on, ${removed.length === 1 ? 'it stays' : 'they stay'} on until you switch ${removed.length === 1 ? 'it' : 'them'} off.`);
    }
  }

  /** Works out the rules from the current settings: starts the engine the first time, hands the rules to it after that. */
  private apply(): void {
    const { link, log } = this.o;
    const settings = this.settings;
    const now = this.o.now ?? Date.now;
    this.problems = [];
    this.sun = null;
    this.ruleLights = new Map();
    if (!settings.enabled) {
      this.engine?.setRules([]);
      this.publish();
      return;
    }
    const panelLights = this.panelLightEntries();
    this.panelLightSignature = JSON.stringify(panelLights.map((e) => [e.address, e.name]));
    const { rules, problems } = resolveRules(settings, {
      lights: [...link.resolved.lights, ...panelLights],
      sensors: [...link.sensors, ...this.panelEntries()],
      extraNames: link.resolved.motionSensors,
    });
    this.problems = problems;
    for (const problem of problems) log.warn(`Motion rules: ${problem}.`);
    if (!rules.length) {
      log.info('Motion rules: on, but there is no rule to run.');
      this.engine?.setRules([]);
      this.publish();
      return;
    }
    this.ruleLights = new Map(rules.map((r) => [r.light, r.name]));

    const zone = this.o.zone === undefined ? systemZone() : this.o.zone;
    const override = settings.latitude !== null && settings.longitude !== null ? { lat: settings.latitude, lon: settings.longitude } : null;
    this.place = placeFor(zone, this.o.readTab ?? readTabFile, override);
    const usesSun = rules.some((r) => r.profiles.some((p) => p.when.kind === 'sun' || p.when.kind === 'day'));
    if (usesSun) {
      if (this.place) {
        const { sunrise, sunset } = sunEvents(now(), this.place);
        this.sun = override ? 'the latitude and longitude from the Rules tab' : `the time zone ${zone}`;
        const line =
          `Motion rules: sunset to sunrise follows ${override ? 'the latitude and longitude from the Rules tab' : `the time zone ${zone}`}; ` +
          `next sunset ${sunset ? clock(sunset) : 'none'}, next sunrise ${sunrise ? clock(sunrise) : 'none'}.`;
        // Only when it says something new (the rules are worked out again when a panel's lights change, for one).
        if (line !== this.sunLine) log.info(line);
        this.sunLine = line;
      } else {
        this.sun = 'unknown: sunset to sunrise and sunrise to sunset count as always';
        log.warn(`Motion rules: where this computer is isn't known (time zone ${zone ?? 'unknown'}), so "sunset to sunrise" and "sunrise to sunset" count as always. Set the latitude and longitude on the Rules tab.`);
      }
    }

    if (this.engine) {
      this.engine.setRules(rules);
      this.seedPanelLights();
      this.publish();
      log.info(`Motion rules: ${rules.length} light(s): ${this.describe(rules)}.`);
      return;
    }
    const names = new Map<number, string>();
    for (const s of link.sensors) names.set(s.address, s.name);
    for (const a of [...link.resolved.motionSensors, ...link.resolved.lights, ...this.panelEntries()]) names.set(a.address, a.name);
    const lightNames = new Map(link.resolved.lights.map((l) => [l.address, l.name]));
    const panelOf = (light: number): PanelLightInfo | undefined => (light < 0 ? this.panelLightInfo.get(light) : undefined);
    const panelSet = async (light: number, change: { on?: boolean; level?: number }) => {
      if (this.stopped) throw new Error('the plugin is stopping');
      const info = panelOf(light);
      if (!info || !this.o.panelSet) throw new Error('the panel light is not known');
      await this.o.panelSet(info.id, change);
    };
    const panelLevel = (info: PanelLightInfo, percent: number) => Math.max(1, Math.min(info.max, Math.round((percent / 100) * info.max)));

    const host: RulesEnv = {
      now,
      localMinutes: (ms) => {
        const d = new Date(ms);
        return d.getHours() * 60 + d.getMinutes();
      },
      isDark: (ms) => (this.place ? isDark(ms, this.place) : null),
      turnOn: async (light, brightness) => {
        const panel = panelOf(light);
        if (panel) return panelSet(light, panel.dimmable ? { on: true, level: panelLevel(panel, brightness) } : { on: true });
        this.ready();
        // The same command Home's brightness slider sends: a light set to a level comes on at it.
        const level = await link.client.setLevel(light, percentToLevel(brightness));
        link.onHomeChange?.(lightNames.get(light) ?? String(light), { on: true, level }, light);
        // Read the state back so Home and the engine both see it come on.
        await link.client.getOnOff(light).catch(() => undefined);
      },
      turnOff: async (light) => {
        if (panelOf(light)) return panelSet(light, { on: false });
        this.ready();
        await link.client.setOnOff(light, false);
        link.onHomeChange?.(lightNames.get(light) ?? String(light), { on: false }, light);
      },
      readLight: async (light) => {
        if (panelOf(light)) return; // a panel reports every change by itself
        this.ready();
        await link.client.getOnOff(light);
      },
      readLevel: async (light) => {
        const panel = panelOf(light);
        if (panel) {
          if (!panel.dimmable) throw new Error('this light does not dim');
        if (panel.level === null || panel.level <= 0) throw new Error('the panel has not reported a level');
          return Math.round((panel.level / panel.max) * 100);
        }
        this.ready();
        if (!link.client.getLevel) throw new Error('levels cannot be read');
        return levelToPercent(await link.client.getLevel(light));
      },
      setLevel: async (light, percent) => {
        const panel = panelOf(light);
        if (panel) return panel.dimmable ? panelSet(light, { on: true, level: panelLevel(panel, percent) }) : undefined;
        this.ready();
        const level = await link.client.setLevel(light, percentToLevel(percent));
        link.onHomeChange?.(lightNames.get(light) ?? String(light), { on: true, level }, light);
      },
      sleep: (ms) =>
        new Promise((resolve) => {
          const t = setTimeout(resolve, ms);
          t.unref?.();
        }),
      sensorName: (address) => names.get(address) ?? null,
      log: { debug: (m) => log.debug(m), info: (m) => log.info(m), warn: (m) => log.warn(m) },
    };
    const engine = new MotionRules(host, rules, { retryPausesMs: this.o.retryPausesMs });
    this.engine = engine;

    const onMotion = (address: number, detected: boolean) => {
      if (detected) this.safely(() => engine.onMotion(address));
    };
    const onOnOff = (address: number, on: boolean) => this.safely(() => engine.onLightState(address, on));
    const onHomeLevel = (address: number) => engine.noteHomeLevel(address);
    link.client.on('motion', onMotion);
    link.client.on('onoff', onOnOff);
    link.homeLevelListeners?.add(onHomeLevel);
    this.listeners.push(
      () => link.client.off('motion', onMotion),
      () => link.client.off('onoff', onOnOff),
      () => link.homeLevelListeners?.delete(onHomeLevel),
    );
    this.seedPanelLights();
    this.timer = setInterval(() => this.safely(() => { engine.tick(); this.takeTest(engine); }), this.o.tickMs ?? 1000);
    this.timer.unref?.();

    this.safely(() => this.publish());
    log.info(
      `Motion rules: ${rules.length} light(s): ${this.describe(rules)}. ` +
        (rules.some((r) => r.preview !== true) ? "Brilliant's own motion lighting should be off for the lights that aren't in test mode, or both will switch them." : 'Test mode only: nothing is switched.'),
    );
  }

  /** The rules' lights for the log, with "(test mode)" after those that only say what they would do. */
  private describe(rules: Array<{ name: string; preview?: boolean }>): string {
    return rules.map((r) => (r.preview === true ? `${r.name} (test mode)` : r.name)).join(', ');
  }

  /** Once per light that has a rule: the panels say Brilliant's own motion lighting is on for it too. */
  private warnAboutBrilliant(now: ReadonlyMap<number, BrilliantMotion>): void {
    if (!this.engine) return;
    for (const rule of this.status()) {
      const b = now.get(rule.light);
      if (!b) continue;
      if (!b.active) this.warnedBrilliant.delete(rule.light);
      if (rule.preview) continue; // a preview rule switches nothing: both can run side by side
      if (!b.active) continue;
      if (!this.warnedBrilliant.has(rule.light)) {
        this.warnedBrilliant.add(rule.light);
        this.o.log.warn(
          `Motion rules: Brilliant's own motion lighting is still on for "${rule.name}" (motion turns it ${b.on && b.off ? 'on and off' : b.on ? 'on' : 'off'}${b.seconds ? `, off after ${Math.round(b.seconds / 6) / 10} min` : ''}). Turn it off in the Brilliant app, or Brilliant and these rules will both switch this light.`,
        );
      }
    }
  }

  /** Writes what the Rules tab shows: when it changed, and now and then to show the plugin is alive. A failure to write is never the rules' problem. */
  private publish(): void {
    const dir = this.o.stateDir;
    if (!dir || this.stopped) return;
    const { link } = this.o;
    const settings = this.settings;
    const nowMs = (this.o.now ?? Date.now)();
    // Every name the settings may use (the rules accept all of these), so the page can tell what a rule means.
    const lightNames = new Map<number, string[]>();
    const sensorNames = new Map<number, string[]>();
    const add = (m: Map<number, string[]>, address: number, name: string | null | undefined) => {
      if (!name) return;
      const list = m.get(address) ?? [];
      if (!list.some((n) => n.toLowerCase() === name.toLowerCase())) list.push(name);
      m.set(address, list);
    };
    for (const l of link.resolved.lights) add(lightNames, l.address, l.name);
    for (const s of link.sensors) {
      add(lightNames, s.address, s.brilliant);
      add(sensorNames, s.address, s.name);
      add(sensorNames, s.address, s.brilliant);
    }
    for (const l of link.resolved.lights) add(sensorNames, l.address, l.name);
    for (const m of link.resolved.motionSensors) add(sensorNames, m.address, m.name);
    const entry = (map: Map<number, string[]>, address: number, name: string) => ({ address, name, names: [name, ...(map.get(address) ?? []).filter((n) => n !== name)] });
    const lights = [...link.resolved.lights, ...this.panelLightEntries()].map((l) => entry(lightNames, l.address, l.name));
    const panels = this.panelEntries();
    for (const x of panels) add(sensorNames, x.address, x.name);
    const sensors = [...link.sensors.map((x) => ({ address: x.address, name: x.name })), ...link.resolved.motionSensors.map((x) => ({ address: x.address, name: x.name })), ...panels.map((x) => ({ address: x.address, name: x.name }))]
      .filter((x, i, all) => all.findIndex((o) => o.address === x.address) === i)
      .map((x) => entry(sensorNames, x.address, x.name));
    let brilliantNow: ReadonlyMap<number, BrilliantMotion> = new Map();
    try {
      brilliantNow = this.o.brilliantMotion?.() ?? brilliantNow;
    } catch {
      // unknown
    }
    this.warnAboutBrilliant(brilliantNow);
    let records: readonly LightMotionEntry[] = [];
    try {
      records = this.o.brilliantRecords?.() ?? [];
    } catch {
      // unknown
    }
    const state: RulesState = {
      updated: new Date(nowMs).toISOString(),
      enabled: settings.enabled,
      lights,
      sensors,
      rules: this.status().map((r) => ({ light: r.light, name: r.name, on: r.on, waiting: r.waitingForQuiet, lastDecision: r.lastDecision, preview: r.preview, activity: r.activity, warning: r.warning })),
      motion: this.engine?.recentMotion() ?? [],
      records: [...records],
      brilliant: [...brilliantNow].map(([light, b]) => ({ light, ...b })),
      problems: this.problems,
      sun: this.sun,
    };
    // The motion list without its times and counts: a sensor that reports again and again must not make a write every few seconds.
    const content = JSON.stringify({ ...state, updated: '', motion: state.motion.map((m) => [m.source, m.light, m.outcome].join('|')).sort() });
    const motionAt = this.engine?.motionChangedAt() ?? 0;
    const motionMoved = motionAt !== this.lastPublishedMotionAt && nowMs - this.lastPublishedAt >= 30 * 1000;
    if (content === this.lastPublished && !motionMoved && nowMs - this.lastPublishedAt < 10 * 60 * 1000) return; // nothing new: don't wear the SD card
    try {
      writePrivate(join(dir, RULES_FILE), JSON.stringify(state, null, 2) + '\n');
      this.lastPublished = content;
      this.lastPublishedAt = nowMs;
      this.lastPublishedMotionAt = motionAt;
    } catch (err) {
      this.o.log.debug(`Motion rules: couldn't write the page's state file: ${(err as Error).message}`);
    }
  }

  status(): LightStatus[] {
    return this.engine?.status() ?? [];
  }

  /** The page's "Test this rule" button: switch each named light as if motion was seen. */
  private takeTest(engine: MotionRules): void {
    const dir = this.o.stateDir;
    if (!dir || this.stopped) return;
    const text = takeRequestText(join(dir, RULES_TEST_FILE));
    if (text === null) return;
    const req = parseRulesTestRequest(text, (this.o.now ?? Date.now)());
    if (!req) return;
    for (const light of req.lights) {
      const name = this.ruleLights.get(light) ?? String(light);
      this.o.log.info(`Motion rules: "Test this rule" pressed for "${name}": ${engine.test(light)}.`);
    }
    this.safely(() => this.publish());
  }

  stop(): void {
    this.stopped = true;
    this.engine?.stop();
    if (this.publishTimer) clearInterval(this.publishTimer);
    this.publishTimer = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const off of this.listeners.splice(0)) {
      try {
        off();
      } catch {
        // nothing left to do
      }
    }
  }

  /** The commands wait for the radio: a light can't be told anything while it's down. */
  private ready(): void {
    if (this.stopped) throw new Error('the plugin is stopping');
    if (!this.o.link.isUp) throw new Error('the radio is not connected');
  }

  /** A mistake in the rules must never end Homebridge's process. */
  private safely(work: () => void): void {
    try {
      work();
    } catch (err) {
      this.o.log.error(`Motion rules: ${(err as Error).message}`);
    }
  }
}
