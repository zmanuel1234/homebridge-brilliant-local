import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';

import { MeshLight, MeshMotionSensor, type MeshAccessoryContext } from './accessories.js';
import { parseSettings, type BrilliantLocalSettings } from './config.js';
import { MeshLink, type MeshLinkOptions } from './meshLink.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

/** For tests: replaces what MeshLink would otherwise open (radio helper, keys file, sequence file). */
export type MeshLinkOverrides = Pick<MeshLinkOptions, 'radio' | 'credentials' | 'sequence' | 'pollGapMs' | 'replyTimeoutMs' | 'attempts'>;

/**
 * One platform with two independent parts, each turned on in its own settings section:
 *
 * - mesh: the Brilliant switches, over Bluetooth mesh through the radio helper (no panel or cloud);
 * - panels: each panel's own wired loads, through a small agent on the panel (not in this version).
 */
export class BrilliantLocalPlatform implements DynamicPlatformPlugin {
  /** Accessories Homebridge restored from its cache, by UUID. */
  public readonly accessories = new Map<string, PlatformAccessory>();
  public readonly settings: BrilliantLocalSettings;
  public mesh: MeshLink | null = null;
  public readonly lights: MeshLight[] = [];
  public readonly motionSensors: MeshMotionSensor[] = [];

  constructor(
    public readonly log: Logging,
    config: PlatformConfig,
    public readonly api: API,
    private readonly overrides: MeshLinkOverrides = {},
  ) {
    const { settings, errors } = parseSettings(config as Record<string, unknown>);
    this.settings = settings;
    for (const error of errors) this.log.error(`Settings: ${error}`);

    this.api.on('didFinishLaunching', () => this.start());
    this.api.on('shutdown', () => this.stop());
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.set(accessory.UUID, accessory);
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
          }
        }
      }
    } else {
      this.log.info('Mesh: off.');
    }

    if (this.mesh) {
      const link = this.mesh;
      const added: PlatformAccessory[] = [];
      for (const light of mesh.lights) {
        const accessory = this.accessory(wanted, added, { kind: 'light', address: light.address, name: light.name });
        this.lights.push(new MeshLight(this.api, this.log, link, accessory, light));
      }
      for (const sensor of mesh.motionSensors) {
        const accessory = this.accessory(wanted, added, { kind: 'motion', address: sensor.address, name: sensor.name });
        this.motionSensors.push(new MeshMotionSensor(this.api, link, accessory, sensor));
      }
      // Registered once their services are set up, as Homebridge expects.
      if (added.length) this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, added);
      this.log.info(`Mesh: ${mesh.lights.length} light(s) and ${mesh.motionSensors.length} motion sensor(s), plugin address ${mesh.address}.`);
      link.start();
    }

    if (panels.enabled) {
      // Never log the tokens.
      const names = panels.devices.map((p) => p.name).join(', ') || 'none';
      this.log.info(`Panels (experimental): ${panels.devices.length} configured (${names}); panel control is not in this version yet.`);
    } else {
      this.log.info('Panels: off.');
    }

    // Accessories from earlier settings (or versions) that aren't wanted any more.
    const stale = [...this.accessories.values()].filter((a) => !wanted.has(a.UUID));
    if (stale.length) {
      for (const accessory of stale) {
        this.log.info('Removing accessory no longer configured:', accessory.displayName);
        this.accessories.delete(accessory.UUID);
      }
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    }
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
  }

  /** The cached accessory for this device, or a new one (added to `added`, to be registered). */
  private accessory(wanted: Set<string>, added: PlatformAccessory[], context: MeshAccessoryContext): PlatformAccessory<MeshAccessoryContext> {
    const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:mesh-${context.kind}:${context.address}`);
    wanted.add(uuid);
    const cached = this.accessories.get(uuid) as PlatformAccessory<MeshAccessoryContext> | undefined;
    if (cached) {
      cached.context = context;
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

  private stop(): void {
    for (const sensor of this.motionSensors) sensor.stop();
    this.mesh?.stop();
  }
}
