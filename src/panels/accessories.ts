// HomeKit accessories for a panel's own wired lights and its motion sensor, kept up to date from
// the panel agent's state. Reads in Home never wait for the network.
import type { API, CharacteristicValue, Logging, PlatformAccessory, Service } from 'homebridge';

import { answerSoon } from '../answerSoon.js';
import { nameService } from '../names.js';
import { ToHome } from '../toHome.js';
import type { PanelClient, PanelLoad } from './client.js';

export interface PanelAccessoryContext {
  kind: 'panel-light' | 'panel-motion';
  /** The panel's id in the settings: the name it first had, kept when it is renamed (the same as its name when there is no id). */
  panel: string;
  /** The load's id on the panel (gangbox_peripheral_N); empty for the motion sensor. */
  load: string;
  name: string;
}

function information(api: API, accessory: PlatformAccessory, model: string, serial: string): void {
  const { Service, Characteristic } = api.hap;
  (accessory.getService(Service.AccessoryInformation) ?? accessory.addService(Service.AccessoryInformation))
    .setCharacteristic(Characteristic.Manufacturer, 'Brilliant')
    .setCharacteristic(Characteristic.Model, model)
    .setCharacteristic(Characteristic.SerialNumber, serial);
}

export class PanelLight {
  private readonly service: Service;
  private load: PanelLoad;
  /** Told the moment Home's brightness slider asks for a level (the motion rules leave a level chosen on purpose alone). */
  onHomeLevel: (() => void) | null = null;
  private brightnessTimer: NodeJS.Timeout | null = null;
  private pending: { value: number; done: Array<(err?: Error) => void>; asked: number } | null = null;
  /** What the panel reports goes to Home: only changes, and dimming at most 4 times a second. */
  private readonly homeOn: ToHome<boolean>;
  private readonly homeBrightness: ToHome<number>;

  constructor(
    private readonly api: API,
    private readonly log: Logging,
    private readonly client: PanelClient,
    readonly accessory: PlatformAccessory,
    load: PanelLoad,
    private readonly brightnessDelayMs = 250,
  ) {
    const { Service, Characteristic } = api.hap;
    this.load = load;
    this.homeOn = new ToHome<boolean>((on) => {
      this.service.updateCharacteristic(Characteristic.On, on);
      this.log.debug(`[${this.load.name}] Told Home: ${on ? 'on' : 'off'}.`);
    }, 0);
    this.homeBrightness = new ToHome<number>((percent) => {
      this.service.updateCharacteristic(Characteristic.Brightness, percent);
      this.log.debug(`[${this.load.name}] Told Home: ${percent} %.`);
    });
    information(api, accessory, 'Control panel light', `${accessory.context.panel}-${load.id}`);
    this.service = accessory.getService(Service.Lightbulb) ?? accessory.addService(Service.Lightbulb, load.name);
    nameService(api, accessory, this.service, load.name);
    this.service.getCharacteristic(Characteristic.On).onGet(() => this.get(() => this.load.on === true)).onSet((v) => this.setOn(v));
    if (load.dimmable) {
      this.service
        .getCharacteristic(Characteristic.Brightness)
        .onGet(() => this.get(() => this.percent()))
        .onSet((v) => this.setBrightness(v));
    } else {
      const b = this.service.characteristics.find((c) => c.UUID === Characteristic.Brightness.UUID);
      if (b) this.service.removeCharacteristic(b);
    }
  }

  get id(): string {
    return this.load.id;
  }

  /** What the motion rules need to know of this light (its key is the panel's id and the light's). */
  get ruleInfo(): { key: string; name: string; dimmable: boolean; max: number; level: number | null; on: boolean | null } {
    const l = this.load;
    return { key: `${String(this.accessory.context.panel)}/${l.id}`, name: l.name, dimmable: l.dimmable, max: l.max || 1000, level: l.level, on: l.on };
  }

  /** The motion rules switch or dim this light (the same command Home's on/off and slider send). */
  command(change: { on?: boolean; level?: number }): Promise<void> {
    return this.client.set(this.load.id, change);
  }

  /** The panel's latest state doesn't have this light: "No Response" until it's back. */
  markMissing(): void {
    this.load = { ...this.load, online: false };
  }

  /** New state from the panel. */
  update(load: PanelLoad): void {
    if (load.on !== this.load.on || load.level !== this.load.level) {
      const level = load.dimmable && load.level !== null ? `, level ${load.level} of ${load.max}` : '';
      this.log.debug(`[${load.name}] The panel reports ${load.on ? 'on' : 'off'}${level}.`);
    }
    if (load.name !== this.load.name) nameService(this.api, this.accessory, this.service, load.name);
    this.load = load;
    if (load.on !== null) this.homeOn.set(load.on);
    if (load.dimmable && load.level !== null && load.level > 0) this.homeBrightness.set(this.percent());
  }

  private percent(): number {
    const level = this.load.level ?? this.load.max;
    return Math.max(1, Math.min(100, Math.round((level / (this.load.max || 1000)) * 100)));
  }

  private unavailable(): Error {
    return new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  private get(value: () => CharacteristicValue): CharacteristicValue {
    if (!this.client.isUp || !this.load.online) throw this.unavailable();
    return value();
  }

  private late(characteristic: 'On' | 'Brightness'): (err: unknown) => void {
    return (err) => {
      // Home now shows No Response: the next report must reach it, even an unchanged value.
      (characteristic === 'On' ? this.homeOn : this.homeBrightness).forget();
      this.service.updateCharacteristic(this.api.hap.Characteristic[characteristic], err as Error);
    };
  }

  private setOn(value: CharacteristicValue): Promise<void> {
    const on = value === true || value === 1;
    const asked = Date.now();
    this.log.debug(`[${this.load.name}] Home asked: ${on ? 'on' : 'off'}.`);
    const work = this.client.set(this.load.id, { on }).then(
      () => this.log.debug(`[${this.load.name}] ${on ? 'On' : 'Off'}: the panel answered ${Date.now() - asked} ms after Home asked.`),
      (err: Error) => {
        this.log.warn(`[${this.load.name}] Couldn't turn ${on ? 'on' : 'off'} (after ${Date.now() - asked} ms): ${err.message}.`);
        this.homeOn.forget();
        throw this.unavailable();
      },
    );
    return answerSoon(work, this.late('On'));
  }

  /** Only the value a moving slider rests on is sent. */
  private setBrightness(value: CharacteristicValue): Promise<void> {
    const percent = Math.max(0, Math.min(100, Number(value)));
    const work = new Promise<void>((resolve, reject) => {
      const done = (err?: Error) => (err ? reject(err) : resolve());
      if (this.pending) {
        this.pending.value = percent;
        this.pending.done.push(done);
      } else {
        this.pending = { value: percent, done: [done], asked: Date.now() };
      }
      this.log.debug(`[${this.load.name}] Home asked: ${percent} %.`);
      this.onHomeLevel?.();
      if (this.brightnessTimer) clearTimeout(this.brightnessTimer);
      this.brightnessTimer = setTimeout(() => void this.sendBrightness(), this.brightnessDelayMs);
    });
    return answerSoon(work, this.late('Brightness'));
  }

  private async sendBrightness(): Promise<void> {
    const pending = this.pending;
    this.pending = null;
    this.brightnessTimer = null;
    if (!pending) return;
    let error: Error | undefined;
    const sent = Date.now();
    try {
      if (pending.value === 0) await this.client.set(this.load.id, { on: false });
      else await this.client.set(this.load.id, { level: Math.max(1, Math.round((pending.value / 100) * this.load.max)) });
      this.log.debug(
        `[${this.load.name}] ${pending.value} %: the panel answered ${Date.now() - sent} ms after sending, ${Date.now() - pending.asked} ms after Home first asked (${pending.done.length} value(s) from Home).`,
      );
    } catch (err) {
      this.log.warn(`[${this.load.name}] Couldn't set the brightness to ${pending.value} % (after ${Date.now() - pending.asked} ms): ${(err as Error).message}.`);
      this.homeBrightness.forget();
      error = this.unavailable();
    }
    for (const done of pending.done) done(error);
  }
}

export class PanelMotion {
  private readonly service: Service;
  private detected = false;
  private missing = false;

  constructor(
    private readonly api: API,
    private readonly client: PanelClient,
    readonly accessory: PlatformAccessory,
    private readonly name: string,
    private readonly log?: Logging,
  ) {
    const { Service, Characteristic } = api.hap;
    information(api, accessory, 'Control panel motion', `${accessory.context.panel}-motion`);
    this.service = accessory.getService(Service.MotionSensor) ?? accessory.addService(Service.MotionSensor, name);
    nameService(api, accessory, this.service, name);
    this.service.getCharacteristic(Characteristic.MotionDetected).onGet(() => {
      if (!this.client.isUp || this.missing) throw new api.hap.HapStatusError(api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      return this.detected;
    });
  }

  /** The panel's latest state doesn't have its motion sensor: "No Response" until it's back. */
  markMissing(): void {
    this.missing = true;
  }

  update(detected: boolean | null): void {
    if (detected === null) return;
    this.missing = false;
    if (detected !== this.detected) this.log?.debug(`[${this.name}] The panel reports ${detected ? 'motion' : 'motion cleared'}.`);
    this.detected = detected;
    this.service.updateCharacteristic(this.api.hap.Characteristic.MotionDetected, detected);
  }
}
