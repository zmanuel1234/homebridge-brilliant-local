// A motion input: a switch in Home that something else turns on to say "motion here". A Home automation ("when this other
// sensor sees motion, turn this switch on") is how any HomeKit sensor, a Ring one included, reaches the motion rules. The
// switch turns itself off again a moment later, so the next motion is an "on" again.
import type { API, Logging, PlatformAccessory, Service } from 'homebridge';

export interface InputAccessoryContext {
  kind: 'motion-input';
  name: string;
}

/** How long the switch stays on before it falls back to off (ms). */
export const INPUT_RESET_MS = 1500;

export class MotionInput {
  private readonly service: Service;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly api: API,
    private readonly log: Logging,
    readonly accessory: PlatformAccessory,
    private readonly name: string,
    private readonly onMotion: () => void,
    private readonly resetMs = INPUT_RESET_MS,
  ) {
    const { Service, Characteristic } = api.hap;
    (accessory.getService(Service.AccessoryInformation) ?? accessory.addService(Service.AccessoryInformation))
      .setCharacteristic(Characteristic.Manufacturer, 'Brilliant Local')
      .setCharacteristic(Characteristic.Model, 'Motion input')
      .setCharacteristic(Characteristic.SerialNumber, `input-${name.toLowerCase()}`);
    this.service = accessory.getService(Service.Switch) ?? accessory.addService(Service.Switch, name);
    this.service.setCharacteristic(Characteristic.Name, name);
    this.service
      .getCharacteristic(Characteristic.On)
      .onGet(() => this.timer !== null)
      .onSet((value) => this.set(value === true || value === 1));
  }

  private set(on: boolean): void {
    if (!on) return; // nothing to do: it goes off by itself
    this.log.debug(`[${this.name}] Motion input: on.`);
    try {
      this.onMotion();
    } catch (err) {
      this.log.debug(`[${this.name}] Motion input: ${(err as Error).message}`);
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.service.updateCharacteristic(this.api.hap.Characteristic.On, false);
    }, this.resetMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
