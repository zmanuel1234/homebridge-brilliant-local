import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';

import { parseSettings, type BrilliantLocalSettings } from './config.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

/**
 * One platform with two independent parts, each turned on in its own settings section:
 *
 * - mesh: the Brilliant switches, over Bluetooth mesh from this computer's radio (no panel or cloud);
 * - panels: each panel's own wired loads, through a small agent on the panel (experimental).
 *
 * 0.1.0 is the skeleton: it reads and checks the settings and reports what it would control.
 * The parts that talk to the hardware come in the next versions.
 */
export class BrilliantLocalPlatform implements DynamicPlatformPlugin {
  /** Accessories Homebridge restored from its cache, by UUID. */
  public readonly accessories = new Map<string, PlatformAccessory>();
  public readonly settings: BrilliantLocalSettings;

  constructor(
    public readonly log: Logging,
    config: PlatformConfig,
    public readonly api: API,
  ) {
    const { settings, errors } = parseSettings(config as Record<string, unknown>);
    this.settings = settings;
    for (const error of errors) this.log.error(`Settings: ${error}`);

    this.api.on('didFinishLaunching', () => this.start());
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.set(accessory.UUID, accessory);
  }

  private start(): void {
    const { mesh, panels } = this.settings;

    if (mesh.enabled) {
      this.log.info(
        `Mesh: ${mesh.lights.length} light(s) and ${mesh.motionSensors.length} motion sensor(s) configured; ` +
          'control over Bluetooth mesh is not in this version yet.',
      );
    } else {
      this.log.info('Mesh: off.');
    }

    if (panels.enabled) {
      // Never log the tokens.
      const names = panels.devices.map((p) => p.name).join(', ') || 'none';
      this.log.info(`Panels (experimental): ${panels.devices.length} configured (${names}); panel control is not in this version yet.`);
    } else {
      this.log.info('Panels: off.');
    }

    // This version registers no accessories, so anything cached is left over and is removed.
    const stale = [...this.accessories.values()];
    if (stale.length) {
      for (const accessory of stale) this.log.info('Removing accessory no longer provided:', accessory.displayName);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      this.accessories.clear();
    }
  }
}
