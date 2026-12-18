// The HomeKit side: a dimmable light per switch that drives a light, and a motion sensor per
// switch whose motion should show in Home. Values come from what the switches report on the mesh
// (to the plugin or to the panels); reads in Home never wait for the radio.
import type { API, CharacteristicValue, Logging, PlatformAccessory, Service } from 'homebridge';

import { answerSoon } from './answerSoon.js';
import type { NamedAddress } from './config.js';
import { SupersededError } from './mesh/client.js';
import { nameService } from './names.js';
import { levelToPercent, percentToLevel } from './mesh/messages.js';
import type { MeshLink } from './meshLink.js';
import { ToHome } from './toHome.js';

export interface MeshAccessoryContext {
  kind: 'light' | 'motion';
  address: number;
  name: string;
}

function information(api: API, accessory: PlatformAccessory, model: string, address: number): void {
  const { Service, Characteristic } = api.hap;
  (accessory.getService(Service.AccessoryInformation) ?? accessory.addService(Service.AccessoryInformation))
    .setCharacteristic(Characteristic.Manufacturer, 'Brilliant')
    .setCharacteristic(Characteristic.Model, model)
    .setCharacteristic(Characteristic.SerialNumber, `mesh-${address}`);
}

export class MeshLight {
  private readonly service: Service;
  private on: boolean | null = null;
  private brightness = 100;
  private brightnessTimer: NodeJS.Timeout | null = null;
  private pendingBrightness: { value: number; done: Array<(err?: Error) => void>; asked: number } | null = null;
  private readonly homeOn: ToHome<boolean>;
  private readonly homeBrightness: ToHome<number>;

  constructor(
    private readonly api: API,
    private readonly log: Logging,
    private readonly link: MeshLink,
    readonly accessory: PlatformAccessory,
    private readonly light: NamedAddress,
    /** How long a brightness slider must rest before the value is sent. */
    private readonly brightnessDelayMs = 250,
  ) {
    const { Service, Characteristic } = api.hap;
    information(api, accessory, 'Smart Switch (light)', light.address);
    this.service = accessory.getService(Service.Lightbulb) ?? accessory.addService(Service.Lightbulb, light.name);
    nameService(api, accessory, this.service, light.name);
    this.service.getCharacteristic(Characteristic.On).onGet(() => this.getOn()).onSet((v) => this.setOn(v));
    this.service.getCharacteristic(Characteristic.Brightness).onGet(() => this.getBrightness()).onSet((v) => this.setBrightness(v));

    // What the switch reports goes to Home: only changes, and dimming at most 4 times a second.
    this.homeOn = new ToHome<boolean>((on) => {
      this.service.updateCharacteristic(Characteristic.On, on);
      this.log.debug(`[${light.name}] Told Home: ${on ? 'on' : 'off'}.`);
    }, 0);
    this.homeBrightness = new ToHome<number>((percent) => {
      this.service.updateCharacteristic(Characteristic.Brightness, percent);
      this.log.debug(`[${light.name}] Told Home: ${percent} %.`);
    });
    link.client.on('onoff', (address, on) => {
      if (address !== light.address) return;
      this.on = on;
      this.homeOn.set(on);
    });
    link.client.on('level', (address, level) => {
      if (address !== light.address || level === 0) return;
      this.brightness = Math.max(1, levelToPercent(level));
      this.homeBrightness.set(this.brightness);
    });
  }

  private unavailable(): Error {
    return new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  private getOn(): CharacteristicValue {
    if (!this.link.isUp) throw this.unavailable();
    return this.on ?? false;
  }

  private getBrightness(): CharacteristicValue {
    if (!this.link.isUp) throw this.unavailable();
    return this.brightness;
  }

  /** A command that fails after Home got its answer: No Response until the switch reports again. */
  private late(characteristic: 'On' | 'Brightness'): (err: unknown) => void {
    return (err) => {
      // Home now shows No Response: the next report must reach it, even an unchanged value.
      (characteristic === 'On' ? this.homeOn : this.homeBrightness).forget();
      this.service.updateCharacteristic(this.api.hap.Characteristic[characteristic], err as Error);
    };
  }

  private setOn(value: CharacteristicValue): Promise<void> {
    const want = value === true || value === 1;
    if (!this.link.isUp) return Promise.reject(this.unavailable());
    const asked = Date.now();
    this.log.debug(`[${this.light.name}] Home asked: ${want ? 'on' : 'off'}.`);
    const work = this.link.client.setOnOff(this.light.address, want).then(
      (on) => {
        this.on = on;
        this.log.debug(`[${this.light.name}] ${on ? 'On' : 'Off'}, ${Date.now() - asked} ms after Home asked.`);
        this.link.onHomeChange?.(this.light.name, { on }, this.light.address);
      },
      (err: Error) => {
        if (err instanceof SupersededError) {
          this.log.debug(`[${this.light.name}] ${want ? 'On' : 'Off'}: a newer request took over (${Date.now() - asked} ms after Home asked).`);
          return;
        }
        this.log.warn(`[${this.light.name}] Couldn't turn ${want ? 'on' : 'off'} (after ${Date.now() - asked} ms): ${err.message}.`);
        this.homeOn.forget();
        throw this.unavailable();
      },
    );
    return answerSoon(work, this.late('On'));
  }

  /** Home sends many values while a slider moves: only the last one, once it rests, is sent. */
  private setBrightness(value: CharacteristicValue): Promise<void> {
    const percent = Math.max(0, Math.min(100, Number(value)));
    if (!this.link.isUp) return Promise.reject(this.unavailable());
    const work = new Promise<void>((resolve, reject) => {
      const done = (err?: Error) => (err ? reject(err) : resolve());
      if (this.pendingBrightness) {
        this.pendingBrightness.value = percent;
        this.pendingBrightness.done.push(done);
      } else {
        this.pendingBrightness = { value: percent, done: [done], asked: Date.now() };
      }
      this.log.debug(`[${this.light.name}] Home asked: ${percent} %.`);
      for (const tell of this.link.homeLevelListeners ?? []) tell(this.light.address);
      if (this.brightnessTimer) clearTimeout(this.brightnessTimer);
      this.brightnessTimer = setTimeout(() => void this.sendBrightness(), this.brightnessDelayMs);
    });
    return answerSoon(work, this.late('Brightness'));
  }

  private async sendBrightness(): Promise<void> {
    const pending = this.pendingBrightness;
    this.pendingBrightness = null;
    this.brightnessTimer = null;
    if (!pending) return;
    let error: Error | undefined;
    this.log.debug(`[${this.light.name}] Sending ${pending.value} % (the last of ${pending.done.length} value(s) Home sent), ${Date.now() - pending.asked} ms after Home first asked.`);
    try {
      if (pending.value === 0) {
        this.on = await this.link.client.setOnOff(this.light.address, false);
        this.link.onHomeChange?.(this.light.name, { on: false }, this.light.address);
      } else {
        const level = await this.link.client.setLevel(this.light.address, percentToLevel(pending.value));
        this.brightness = Math.max(1, levelToPercent(level));
        this.link.onHomeChange?.(this.light.name, { on: true, level }, this.light.address);
      }
      this.log.debug(`[${this.light.name}] ${pending.value} % confirmed, ${Date.now() - pending.asked} ms after Home first asked.`);
    } catch (err) {
      if (err instanceof SupersededError) {
        this.log.debug(`[${this.light.name}] ${pending.value} %: a newer request took over (${Date.now() - pending.asked} ms after Home first asked).`);
        for (const done of pending.done) done();
        return;
      }
      this.log.warn(`[${this.light.name}] Couldn't set the brightness to ${pending.value} % (after ${Date.now() - pending.asked} ms): ${(err as Error).message}.`);
      this.homeBrightness.forget();
      error = this.unavailable();
    }
    for (const done of pending.done) done(error);
  }
}

export class MeshMotionSensor {
  private readonly service: Service;
  private detected = false;
  private safetyTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly api: API,
    private readonly link: MeshLink,
    readonly accessory: PlatformAccessory,
    sensor: NamedAddress,
    /** Motion is cleared after this long if the switch's "motion ended" is never heard. */
    private readonly safetyClearMs = 15 * 60_000,
  ) {
    const { Service, Characteristic } = api.hap;
    information(api, accessory, 'Smart Switch (motion)', sensor.address);
    this.service = accessory.getService(Service.MotionSensor) ?? accessory.addService(Service.MotionSensor, sensor.name);
    nameService(api, accessory, this.service, sensor.name);
    this.service.getCharacteristic(Characteristic.MotionDetected).onGet(() => this.getDetected());
    this.service.getCharacteristic(Characteristic.StatusActive).onGet(() => this.link.isUp);
    link.radio.on('up', () => this.service.updateCharacteristic(Characteristic.StatusActive, true));
    link.radio.on('down', () => this.service.updateCharacteristic(Characteristic.StatusActive, false));

    link.client.on('motion', (address, detected) => {
      if (address !== sensor.address) return;
      this.set(detected);
    });
  }

  private getDetected(): CharacteristicValue {
    if (!this.link.isUp) throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    return this.detected;
  }

  private set(detected: boolean): void {
    if (this.safetyTimer) clearTimeout(this.safetyTimer);
    this.safetyTimer = detected
      ? setTimeout(() => {
          try {
            this.set(false);
          } catch {
            // Home couldn't be told: the next report will
          }
        }, this.safetyClearMs)
      : null;
    this.detected = detected;
    this.service.updateCharacteristic(this.api.hap.Characteristic.MotionDetected, detected);
  }

  stop(): void {
    if (this.safetyTimer) clearTimeout(this.safetyTimer);
  }
}
