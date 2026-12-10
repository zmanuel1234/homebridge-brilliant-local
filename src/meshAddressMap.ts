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
  /** Decoded messages by sender (mesh address), then by the time-to-live they carried. */
  bySource: Map<number, Map<number, number>>;
}

export interface AddressRow {
  addr: string;
  packets: number;
  /** Average signal, dBm. */
  avgRssi: number;
  /** Messages that decrypted with the keys; 0 means the address isn't on this mesh. */
  decoded: number;
  /** The switch (mesh address) whose own, not repeated, messages this address mostly sends; null if none is clear. */
  source: number | null;
  /** How much of this address's direct messages from listed switches are that switch's (0..1). */
  share: number;
  /** Direct (not repeated) messages from listed switches behind that share. */
  direct: number;
  /** The switch name for that source, if the keys file lists it. */
  name: string | null;
  /** The busiest sender heard from this address when no listed switch is clear (the controller's own commands, say). */
  other: number | null;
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
      let ttls = t.bySource.get(n.src);
      if (!ttls) {
        if (t.bySource.size >= 64) return;
        ttls = new Map();
        t.bySource.set(n.src, ttls);
      }
      ttls.set(n.ttl, (ttls.get(n.ttl) ?? 0) + 1);
    }
  }

  /**
   * A repeater advertises other switches' messages from its own address, but every repeat has one
   * less time-to-live than the original. So the messages a sender sent itself are the ones that
   * carry the highest TTL ever heard from it; an address is named after the listed switch whose
   * own messages it mostly sends.
   */
  rows(devices: readonly DiscoveredSwitch[]): AddressRow[] {
    const names = new Map(devices.map((d) => [d.address, d.switchName ?? d.name] as const));
    const listed = (src: number) => names.size === 0 || names.has(src);
    const originalTtl = new Map<number, number>();
    for (const t of this.tallies.values()) {
      for (const [src, ttls] of t.bySource) {
        for (const ttl of ttls.keys()) if (ttl > (originalTtl.get(src) ?? -1)) originalTtl.set(src, ttl);
      }
    }
    const rows: AddressRow[] = [];
    for (const [addr, t] of this.tallies) {
      const direct = new Map<number, number>();
      let directTotal = 0;
      let other: number | null = null;
      let otherCount = 0;
      for (const [src, ttls] of t.bySource) {
        let all = 0;
        for (const n of ttls.values()) all += n;
        if (all > otherCount) {
          otherCount = all;
          other = src;
        }
        if (!listed(src)) continue;
        const own = ttls.get(originalTtl.get(src) ?? -1) ?? 0;
        if (own > 0) {
          direct.set(src, own);
          directTotal += own;
        }
      }
      let source: number | null = null;
      let top = 0;
      for (const [src, n] of direct) {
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
        share: directTotal ? top / directTotal : 0,
        direct: directTotal,
        name: source === null ? null : (names.get(source) ?? null),
        other,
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
    if (r.decoded === 0) {
      out.push(`  ${r.addr}  ${signal}  not on your mesh (nothing decoded with your keys)`);
    } else if (r.source === null) {
      const o = r.other === null ? '' : ` (mostly ${hex4(r.other)}, a sender that isn't a listed switch)`;
      out.push(`  ${r.addr}  ${signal}  no switch's own messages heard${o}: use the lights more, or it's a repeater only`);
    } else {
      const who = r.name ? `${r.name} [${hex4(r.source)}]` : `${hex4(r.source)} (not in the keys file's list)`;
      const note = r.direct < 3 ? '  FEW: too few of its own messages to be sure' : r.share < 0.6 ? '  MIXED: not clearly one switch' : '';
      out.push(`  ${r.addr}  ${signal}  ${who}, ${Math.round(r.share * 100)}% of ${r.direct} own messages${note}`);
    }
  }
  if (withoutAddress > 0 && rows.length === 0) {
    out.push('The radio helper sent no addresses. Update the plugin and re-run the radio service install command, then try again.');
  }
  out.push('');
  out.push("A switch also repeats other switches' messages from its own address, so only a switch's own messages (the highest hop count) are used to name it.");
  return out.join('\n');
}
