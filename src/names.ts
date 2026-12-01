// A tile's name in Home. The plugin gives it a name (from the Brilliant app or the panel); a name
// the person then chose in the Home app wins over it, and only a name the plugin gave itself
// earlier follows a rename in the Brilliant app. Same rule as the author's other plugins.
import type { API, PlatformAccessory, Service } from 'homebridge';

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
}

/** Names `service` `name`, keeping a name chosen in the Home app. */
export function nameService(api: API, accessory: PlatformAccessory, service: Service, name: string): void {
  const { Characteristic: C } = api.hap;
  service.setCharacteristic(C.Name, name);
  if (!service.testCharacteristic(C.ConfiguredName)) service.addOptionalCharacteristic(C.ConfiguredName);
  const configured = service.getCharacteristic(C.ConfiguredName);
  accessory.context ??= {};
  const ctx = accessory.context as NamedContext;
  const shown = keepOrUpdate(configured.value, name, ctx.givenName ? [ctx.givenName] : []);
  if (shown) configured.updateValue(shown);
  ctx.givenName = name;
}
