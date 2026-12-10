// Which Bluetooth address belongs to which switch. Every mesh message is advertised from some
// device's Bluetooth address; the radio helper reports it, and the plugin (which has the keys) can
// read who sent the message. Counting, per address, which switch its messages come from names the
// address. Another listener (an ESP32 survey stick, a phone app) only sees addresses; this table
// gives them names. A repeater also advertises other switches' messages from its own address, so
// the share of the most frequent switch is reported next to each name. Counts are distinct
// messages (the helper drops a repeat heard within 2 seconds), not raw advertisements.
import type { DiscoveredSwitch } from './mesh/devices.js';
import { decodeNetworkPdu, type MeshCredentials } from './mesh/pdu.js';

export interface HeardPacket {
  pdu: Buffer;
  rssi: number;
  /** The Bluetooth address it was advertised from, AA:BB:CC:DD:EE:FF. */
  addr: string;
}

interface Tally {
  packets: number;
  rssiSum: number;
  decoded: number;
  bySource: Map<number, number>;
}

export interface AddressRow {
  addr: string;
  packets: number;
  /** Average signal, dBm. */
  avgRssi: number;
  /** Messages that decrypted with the keys; 0 means the address isn't on this mesh. */
  decoded: number;
  /** The mesh address that sent most of the decoded messages, and how many of them did (0..1). */
  source: number | null;
  share: number;
  /** The switch name for that source, if the keys file lists it. */
  name: string | null;
}

export class AddressMap {
  private readonly tallies = new Map<string, Tally>();
  /** Packets heard without an address (a radio helper that doesn't report them yet). */
  withoutAddress = 0;

  constructor(private readonly creds: MeshCredentials) {}

  add(p: { pdu: Buffer; rssi: number; addr?: string | undefined }): void {
    if (!p.addr) {
      this.withoutAddress += 1;
      return;
    }
    let t = this.tallies.get(p.addr);
    if (!t) {
      // The same cap the stick uses: a noisy neighbourhood must not grow this without limit.
      if (this.tallies.size >= 200) return;
      t = { packets: 0, rssiSum: 0, decoded: 0, bySource: new Map() };
      this.tallies.set(p.addr, t);
    }
    t.packets += 1;
    t.rssiSum += p.rssi;
    const n = decodeNetworkPdu(this.creds, p.pdu);
    if (n) {
      t.decoded += 1;
      t.bySource.set(n.src, (t.bySource.get(n.src) ?? 0) + 1);
    }
  }

  rows(devices: readonly DiscoveredSwitch[]): AddressRow[] {
    const names = new Map(devices.map((d) => [d.address, d.switchName ?? d.name] as const));
    const rows: AddressRow[] = [];
    for (const [addr, t] of this.tallies) {
      let source: number | null = null;
      let top = 0;
      for (const [src, n] of t.bySource) {
        if (n > top) {
          top = n;
          source = src;
        }
      }
      rows.push({
        addr,
        packets: t.packets,
        avgRssi: Math.round(t.rssiSum / t.packets),
        decoded: t.decoded,
        source,
        share: t.decoded ? top / t.decoded : 0,
        name: source === null ? null : (names.get(source) ?? null),
      });
    }
    // Strongest first, like the survey on the stick.
    return rows.sort((a, b) => b.avgRssi - a.avgRssi);
  }
}

const hex4 = (n: number) => `0x${n.toString(16).toUpperCase().padStart(4, '0')}`;

export function formatReport(rows: readonly AddressRow[], seconds: number, withoutAddress: number): string {
  const out: string[] = [];
  const total = rows.reduce((sum, r) => sum + r.packets, 0);
  out.push(`Heard ${total} messages from ${rows.length} Bluetooth addresses in ${Math.round(seconds)} seconds, strongest first:`);
  out.push('');
  for (const r of rows) {
    const signal = `avg ${String(r.avgRssi).padStart(4)} dBm  ${String(r.packets).padStart(4)} packets`;
    if (r.source === null) {
      out.push(`  ${r.addr}  ${signal}  not on your mesh (nothing decoded with your keys)`);
      continue;
    }
    const who = r.name ? `${r.name} [${hex4(r.source)}]` : `${hex4(r.source)} (not in the keys file's list)`;
    const share = `${Math.round(r.share * 100)}% of ${r.decoded}`;
    const note = r.share < 0.6 ? '  MIXED: a repeater, or too few messages to tell' : '';
    out.push(`  ${r.addr}  ${signal}  ${who}, ${share}${note}`);
  }
  if (withoutAddress > 0 && rows.length === 0) {
    out.push('The radio helper sent no addresses. Update the plugin and re-run the radio service install command, then try again.');
  }
  out.push('');
  out.push('A switch that repeats another one\'s messages also advertises them from its own address, so trust a name only when its share is high.');
  return out.join('\n');
}
