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

/** Listens for the panels' announcements for `ms`, then returns each panel once, sorted by address. */
export async function discoverPanels(ms = 4000, bonjour: ServiceBrowser = new Bonjour() as unknown as ServiceBrowser): Promise<FoundPanel[]> {
  const found = new Map<string, FoundPanel>();
  const browser = bonjour.find({ type: 'brilliant', protocol: 'tcp' }, (service) => {
    const id = typeof service.name === 'string' ? service.name.trim() : '';
    const host = (service.addresses ?? []).find((a) => isIPv4(a)) ?? (isIPv4(service.referer?.address ?? '') ? service.referer?.address : undefined);
    if (!id || !host) return;
    const home = service.txt?.home_id;
    found.set(id, { id, host, homeId: typeof home === 'string' && home ? home : null });
  });
  try {
    await new Promise((r) => setTimeout(r, ms));
  } finally {
    browser.stop();
    bonjour.destroy();
  }
  const ip = (h: string) => h.split('.').reduce((n, x) => n * 256 + Number(x), 0);
  return [...found.values()].sort((a, b) => ip(a.host) - ip(b.host));
}
