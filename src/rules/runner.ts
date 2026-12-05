// Connects the motion rules to the mesh: what the switches report goes to the engine, and what the
// engine decides goes out as commands to the lights. Nothing here is on unless the settings turn the
// rules on and list at least one rule.
import { readFileSync } from 'node:fs';
import type { Logging } from 'homebridge';

import type { NamedAddress } from '../config.js';
import type { MeshClient } from '../mesh/client.js';
import { percentToLevel } from '../mesh/messages.js';
import type { MeshLink } from '../meshLink.js';
import { MotionRules, type LightStatus, type RulesEnv } from './engine.js';
import { resolveRules, type MotionRulesSettings } from './settings.js';
import { isDark, placeFor, sunEvents, systemZone, type Place } from './sun.js';

/** What the runner needs from the mesh link (a fake one does for the tests). */
export interface RulesLink {
  readonly client: Pick<MeshClient, 'on' | 'off' | 'setLevel' | 'setOnOff' | 'getOnOff'>;
  readonly isUp: boolean;
  onHomeChange: MeshLink['onHomeChange'];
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
}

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

  constructor(private readonly o: RunnerOptions) {}

  start(): void {
    const { link, settings, log } = this.o;
    if (!settings.enabled) return;
    const now = this.o.now ?? Date.now;
    const { rules, problems } = resolveRules(settings, {
      lights: link.resolved.lights,
      sensors: link.sensors,
      extraNames: link.resolved.motionSensors,
    });
    for (const problem of problems) log.warn(`Motion rules: ${problem}.`);
    if (!rules.length) {
      log.info('Motion rules: on, but there is no rule to run.');
      return;
    }

    const zone = this.o.zone === undefined ? systemZone() : this.o.zone;
    const override = settings.latitude !== null && settings.longitude !== null ? { lat: settings.latitude, lon: settings.longitude } : null;
    this.place = placeFor(zone, this.o.readTab ?? readTabFile, override);
    const usesSun = rules.some((r) => r.profiles.some((p) => p.when.kind === 'sun'));
    if (usesSun) {
      if (this.place) {
        const { sunrise, sunset } = sunEvents(now(), this.place);
        log.info(
          `Motion rules: sunset to sunrise follows ${override ? 'the latitude and longitude in the settings' : `the time zone ${zone}`}; ` +
            `next sunset ${sunset ? clock(sunset) : 'none'}, next sunrise ${sunrise ? clock(sunrise) : 'none'}.`,
        );
      } else {
        log.warn(`Motion rules: where this computer is isn't known (time zone ${zone ?? 'unknown'}), so "sunset to sunrise" counts as always. Set the latitude and longitude in the settings.`);
      }
    }

    const names = new Map<number, string>();
    for (const s of link.sensors) names.set(s.address, s.name);
    for (const a of [...link.resolved.motionSensors, ...link.resolved.lights]) names.set(a.address, a.name);
    const lightNames = new Map(link.resolved.lights.map((l) => [l.address, l.name]));

    const env: RulesEnv = {
      now,
      localMinutes: (ms) => {
        const d = new Date(ms);
        return d.getHours() * 60 + d.getMinutes();
      },
      isDark: (ms) => (this.place ? isDark(ms, this.place) : null),
      turnOn: async (light, brightness) => {
        this.ready();
        // The same command Home's brightness slider sends: a light set to a level comes on at it.
        const level = await link.client.setLevel(light, percentToLevel(brightness));
        link.onHomeChange?.(lightNames.get(light) ?? String(light), { on: true, level }, light);
        // Read the state back so Home and the engine both see it come on.
        await link.client.getOnOff(light).catch(() => undefined);
      },
      turnOff: async (light) => {
        this.ready();
        await link.client.setOnOff(light, false);
        link.onHomeChange?.(lightNames.get(light) ?? String(light), { on: false }, light);
      },
      sleep: (ms) =>
        new Promise((resolve) => {
          const t = setTimeout(resolve, ms);
          t.unref?.();
        }),
      sensorName: (address) => names.get(address) ?? null,
      log: { debug: (m) => log.debug(m), info: (m) => log.info(m), warn: (m) => log.warn(m) },
    };
    const engine = new MotionRules(env, rules, { retryPausesMs: this.o.retryPausesMs });
    this.engine = engine;

    const onMotion = (address: number, detected: boolean) => {
      if (detected) this.safely(() => engine.onMotion(address));
    };
    const onOnOff = (address: number, on: boolean) => this.safely(() => engine.onLightState(address, on));
    link.client.on('motion', onMotion);
    link.client.on('onoff', onOnOff);
    this.listeners.push(
      () => link.client.off('motion', onMotion),
      () => link.client.off('onoff', onOnOff),
    );
    this.timer = setInterval(() => this.safely(() => engine.tick()), this.o.tickMs ?? 1000);
    this.timer.unref?.();

    log.info(
      `Motion rules: ${rules.length} light(s): ${rules.map((r) => r.name).join(', ')}. ` +
        "Brilliant's own motion lighting should be off for these lights, or both will switch them.",
    );
  }

  status(): LightStatus[] {
    return this.engine?.status() ?? [];
  }

  stop(): void {
    this.stopped = true;
    this.engine?.stop();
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
