// Everything the mesh accessories share: the radio helper connection, the mesh client, the
// keys, the sequence number and the regular state reads.
import type { Logging } from 'homebridge';
import { join } from 'node:path';

import type { MeshSettings } from './config.js';
import { MeshClient } from './mesh/client.js';
import { resolveMesh, type DiscoveredSwitch, type ResolvedMesh } from './mesh/devices.js';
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
  /** For tests: shorter reply timeouts. */
  replyTimeoutMs?: number;
  attempts?: number;
}

export class MeshLink {
  readonly client: MeshClient;
  readonly radio: Radio;
  /** The lights, motion sensors and companions to use: the keys file's switches with the settings applied. */
  readonly resolved: ResolvedMesh;
  private pollTimer: NodeJS.Timeout | null = null;
  private polling = false;
  private stopped = false;
  private readonly pollGapMs: number;

  /** Throws (with a message fit for the log) when the keys file can't be used. */
  constructor(private readonly o: MeshLinkOptions) {
    const s = o.settings;
    let credentials = o.credentials;
    let devices = o.devices ?? [];
    if (!credentials) {
      if (!s.keysFile) throw new Error('no keys file is set: set up a panel on the settings page (Setup card), or enter the keys file');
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
    });
    this.pollGapMs = o.pollGapMs ?? 300;

    this.radio.on('up', () => {
      o.log.info('Mesh: connected to the radio helper.');
      void this.poll();
    });
    this.radio.on('down', (reason) => {
      if (this.stopped) return;
      o.log.warn(`Mesh: radio helper unavailable (${reason}); the switches show as not responding until it's back. Is the brilliant-mesh-radio service running?`);
    });
    this.radio.on('problem', (message) => o.log.warn(`Mesh: ${message}`));
    this.client.on('message', (m) => o.log.debug(`Mesh: ${m.src} → ${m.dst}: ${m.access.toString('hex')}`));
    this.client.on('replay', (address, ignored) => {
      const name = devices.find((d) => d.address === address)?.name;
      o.log.warn(
        `Mesh: ignoring old messages from ${name ? `"${name}" (${address})` : address} (${ignored} so far): a replay, or that switch was reset. ` +
          "Its state in Home won't update until the plugin's child bridge (or Homebridge) restarts.",
      );
    });
  }

  get isUp(): boolean {
    return this.radio.isUp;
  }

  start(): void {
    if (this.radio instanceof HelperRadio) this.radio.start();
    else if (this.radio.isUp) void this.poll();
    if (this.o.settings.pollSeconds > 0) {
      this.pollTimer = setInterval(() => void this.poll(), this.o.settings.pollSeconds * 1000);
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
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
