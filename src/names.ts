// A tile's name in Home. The plugin gives it a name (from the Brilliant app or the panel); a name
// the person then chose in the Home app wins over it, and only a name the plugin gave itself
// earlier follows a rename in the Brilliant app. Same rule as the author's other plugins.
import type { API, PlatformAccessory, Service } from 'homebridge';

import { REQUEST_MAX_AGE_MS } from './limits.js';

/** The settings page's "Use the plugin's names for everything" button leaves this file in the plugin's folder. */
export const RESET_NAMES_FILE = 'reset-names-request.json';

/** Whether the text is a fresh, plain request (it carries nothing but when it was made). */
export function parseResetNamesRequest(text: string, now: number): boolean {
  try {
    const r = JSON.parse(text) as { id?: unknown; at?: unknown };
    return typeof r === 'object' && r !== null && typeof r.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(r.id) && typeof r.at === 'number' && Number.isFinite(r.at) && now - r.at <= REQUEST_MAX_AGE_MS && r.at - now <= 5000;
  } catch {
    return false;
  }
}

/**
 * The name to show now, given the one the Home app has: ours on first use; then the Home app's,
 * unless it's only an earlier default of ours (one of `previous`), which is brought up to date.
 */
export function keepOrUpdate(current: unknown, name: string, previous: string[] = []): string | undefined {
  if (typeof current !== 'string' || !current) return name;
  if (current === name) return undefined;
  const was = current.toLowerCase();
  if (was === name.toLowerCase() || previous.some((p) => p.toLowerCase() === was)) return name;
  return undefined;
}

/** What the plugin last named an accessory's service, kept with the accessory. */
interface NamedContext {
  givenName?: string;
  /** Every name the plugin gave it before (newest last), so a name of ours from several renames ago still follows a rename. */
  givenNames?: string[];
}

/** How many earlier names are kept per accessory. */
const NAMES_KEPT = 20;

/** Every name the plugin is known to have given this accessory. */
export function givenBefore(ctx: NamedContext): string[] {
  return [...(ctx.givenNames ?? []), ...(ctx.givenName ? [ctx.givenName] : [])];
}

/** Names `service` `name`, keeping a name chosen in the Home app. */
export function nameService(api: API, accessory: PlatformAccessory, service: Service, name: string): void {
  const { Characteristic: C } = api.hap;
  service.setCharacteristic(C.Name, name);
  if (!service.testCharacteristic(C.ConfiguredName)) service.addOptionalCharacteristic(C.ConfiguredName);
  const configured = service.getCharacteristic(C.ConfiguredName);
  accessory.context ??= {};
  const ctx = accessory.context as NamedContext;
  const before = givenBefore(ctx);
  const shown = keepOrUpdate(configured.value, name, before);
  if (shown) configured.updateValue(shown);
  ctx.givenName = name;
  ctx.givenNames = [...new Set([...before, name])].slice(-NAMES_KEPT);
}

/**
 * "Use the plugin's names for everything": every named service of the accessory takes the name the plugin
 * gave it last, even one chosen in the Home app. Returns how many tiles changed.
 */
export function resetNames(api: API, accessory: PlatformAccessory): number {
  const { Characteristic: C } = api.hap;
  const name = (accessory.context as NamedContext | undefined)?.givenName;
  if (!name) return 0;
  let changed = 0;
  for (const service of accessory.services) {
    if (service.UUID === api.hap.Service.AccessoryInformation.UUID) continue;
    if (!service.testCharacteristic(C.ConfiguredName)) continue;
    const configured = service.getCharacteristic(C.ConfiguredName);
    if (configured.value !== name) {
      configured.updateValue(name);
      changed++;
    }
  }
  return changed;
}
