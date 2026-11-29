// Finds the Brilliant panels on the local network: each one announces a "_brilliant._tcp" service
// (mDNS, no scanning) named with its device id, with the home it belongs to.
import { Bonjour } from 'bonjour-service';
import { isIPv4 } from 'node:net';

export interface FoundPanel {
  /** The panel's own id, as it announces itself. */
  id: string;
  /** Its IPv4 address. */
  host: string;
  /** The Brilliant home it belongs to (panels of another home on the same network are told apart by it). */
  homeId: string | null;
  /**
   * A name to suggest before logging in, from the panel's HomeKit announcement ("Brilliant Control
   * 4G (…bc8)"); the panel's real name from the app is read when it's set up.
   */
  label: string | null;
}

/** "Brilliant Control 4G (…bc8)" from a HomeKit announcement named "Brilliant 4G 1bca165bc8", model "Brilliant Control". */
export function labelFrom(service: AnnouncedService): string | null {
  const m = /^Brilliant\s+(\d+G)\s+([0-9a-f]+)$/i.exec(String(service.name ?? '').trim());
  if (!m) return null;
  const model = typeof service.txt?.md === 'string' && service.txt.md.trim() ? service.txt.md.trim() : 'Brilliant Control';
  return `${model} ${m[1].toUpperCase()} (…${m[2].slice(-3)})`;
}

/** What discoverPanels needs from bonjour-service (replaced in the tests). */
export interface ServiceBrowser {
  find(options: { type: string; protocol?: 'tcp' | 'udp' }, onUp: (service: AnnouncedService) => void): { stop(): void };
  destroy(): void;
}

export interface AnnouncedService {
  name?: string;
  addresses?: string[];
  referer?: { address?: string };
  txt?: Record<string, unknown>;
}

/** bonjour-service, with every network error (sending, and opening the mDNS port) reported, never thrown. */
function openBonjour(onError: (err: Error) => void): ServiceBrowser {
  const bonjour = new Bonjour({}, onError);
  // Opening port 5353 fails on the underlying multicast-dns socket, which the callback above doesn't cover.
  (bonjour as unknown as { server?: { mdns?: { on(event: 'error', cb: (err: Error) => void): void } } }).server?.mdns?.on('error', onError);
  return bonjour as unknown as ServiceBrowser;
}

/** Listens for the panels' announcements for `ms`, then returns each panel once, sorted by address. */
export async function discoverPanels(ms = 4000, injected?: ServiceBrowser): Promise<FoundPanel[]> {
  // A network error (the mDNS port in use, say) must not crash the settings server: it's reported.
  let failure: Error | null = null;
  const bonjour = injected ?? openBonjour((err) => (failure = err));
  const found = new Map<string, FoundPanel>();
  const labels = new Map<string, string>(); // address -> label, from the HomeKit announcements
  const usable = (a: string | undefined): a is string => !!a && isIPv4(a) && !a.startsWith('169.254.');
  const addressOf = (service: AnnouncedService) => (service.addresses ?? []).find(usable) ?? (usable(service.referer?.address) ? service.referer.address : undefined);
  const homekit = bonjour.find({ type: 'hap', protocol: 'tcp' }, (service) => {
    const host = addressOf(service);
    const label = labelFrom(service);
    if (host && label) labels.set(host, label);
  });
  const browser = bonjour.find({ type: 'brilliant', protocol: 'tcp' }, (service) => {
    const id = typeof service.name === 'string' ? service.name.trim() : '';
    const host = addressOf(service);
    if (!id || !host) return;
    const home = service.txt?.home_id;
    found.set(id, { id, host, homeId: typeof home === 'string' && home ? home : null, label: null });
  });
  try {
    await new Promise((r) => setTimeout(r, ms));
  } finally {
    browser.stop();
    homekit.stop();
    bonjour.destroy();
  }
  if (failure && !found.size) throw new Error(`couldn't listen for the panels' announcements (${(failure as Error).message})`);
  for (const p of found.values()) p.label = labels.get(p.host) ?? null;
  const ip = (h: string) => h.split('.').reduce((n, x) => n * 256 + Number(x), 0);
  return [...found.values()].sort((a, b) => ip(a.host) - ip(b.host));
}
