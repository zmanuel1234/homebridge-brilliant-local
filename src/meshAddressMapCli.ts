#!/usr/bin/env node
// Names the Bluetooth addresses the mesh radio hears, on the Pi, next to Homebridge's storage folder.
//   node dist/meshAddressMapCli.js [--minutes N] [--keys FILE] [--socket PATH] [--save] [--names FILE]
// --save keeps the names it is sure about in a private file (default: next to the keys file) for meshSurveyNamesCli.js.
// It only listens to the radio helper (read-only, like the plugin does); the keys are read from the
// keys file and never printed.
import { dirname, join } from 'node:path';
import { createConnection } from 'node:net';

import { AddressMap, formatReport } from './meshAddressMap.js';
import { reliableNames, saveNames } from './meshSurveyNames.js';
import { loadKeysFile } from './mesh/keys.js';
import { MeshCredentials } from './mesh/pdu.js';
import { RADIO_PROTOCOL_VERSION } from './mesh/radio.js';

const DEFAULT_KEYS = '/var/lib/homebridge/brilliant-local/mesh.json';
const ADDRESS = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/i;
const DEFAULT_SOCKET = '/run/brilliant-mesh/radio.sock';

const say = (text: string): void => void process.stdout.write(`${text}\n`);
const complain = (text: string): void => void process.stderr.write(`${text}\n`);

function parseArgs(argv: string[]): { minutes: number; keys: string; socket: string; save: boolean; names: string | null } {
  const opts = { minutes: 5, keys: DEFAULT_KEYS, socket: DEFAULT_SOCKET, save: false, names: null as string | null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = argv[i + 1];
    if (a === '--minutes' && value !== undefined) {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0.5 || n > 60) throw new Error('--minutes must be between 0.5 and 60');
      opts.minutes = n;
      i++;
    } else if (a === '--keys' && value !== undefined) {
      opts.keys = value;
      i++;
    } else if (a === '--save') {
      opts.save = true;
    } else if (a === '--names' && value !== undefined) {
      opts.names = value;
      i++;
    } else if (a === '--socket' && value !== undefined) {
      opts.socket = value;
      i++;
    } else {
      throw new Error(`unknown or incomplete option ${String(a)}\nusage: node dist/meshAddressMapCli.js [--minutes N] [--keys FILE] [--socket PATH] [--save] [--names FILE]`);
    }
  }
  return opts;
}

function main(): void {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    complain((err as Error).message);
    process.exit(2);
  }
  let loaded;
  try {
    loaded = loadKeysFile(opts.keys);
  } catch (err) {
    complain((err as Error).message);
    process.exit(1);
  }
  const map = new AddressMap(new MeshCredentials(loaded.keys));
  const started = Date.now();
  let finished = false;
  const finish = (exit: number): void => {
    let code = exit;
    if (finished) return;
    finished = true;
    const rows = map.rows(loaded.devices);
    say(formatReport(rows, (Date.now() - started) / 1000, map.withoutAddress));
    if (opts.save) {
      const path = opts.names ?? join(dirname(opts.keys), 'address-names.json');
      const found = reliableNames(rows);
      try {
        const { total, added } = saveNames(path, found);
        say(`\nSaved ${found.size} reliable names (${added} new or changed) to ${path}: ${total} in all. Not saved: addresses with a low share or under 5 own messages; run again while using those lights.`);
      } catch (err) {
        complain(`could not save the names to ${path}: ${(err as NodeJS.ErrnoException).code ?? 'error'}`);
        code = 1;
      }
    }
    process.exit(code);
  };

  const socket = createConnection(opts.socket);
  socket.setEncoding('utf8');
  let buffer = '';
  socket.on('error', (err: NodeJS.ErrnoException) => {
    complain(err.code === 'ENOENT' || err.code === 'ECONNREFUSED' ? `no radio helper at ${opts.socket}: is the brilliant-mesh-radio service running?` : `radio helper: ${err.message}`);
    process.exit(1);
  });
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 1_000_000) {
      complain('the radio helper sent too much without a line break');
      process.exit(1);
    }
    let at: number;
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof msg !== 'object' || msg === null) continue;
      if (msg.ev === 'hello' && msg.version !== RADIO_PROTOCOL_VERSION) {
        complain(`the radio helper speaks protocol ${String(msg.version)}, this tool ${RADIO_PROTOCOL_VERSION}: update both together`);
        process.exit(1);
      }
      if (msg.ev === 'rx' && typeof msg.pdu === 'string' && /^([0-9a-f]{2})+$/i.test(msg.pdu) && typeof msg.rssi === 'number') {
        map.add({ pdu: Buffer.from(msg.pdu, 'hex'), rssi: msg.rssi, addr: typeof msg.addr === 'string' && ADDRESS.test(msg.addr) ? msg.addr : undefined });
      }
    }
  });
  socket.on('close', () => {
    complain('the radio helper closed the connection; here is what was heard until then:');
    finish(1);
  });
  say(`Listening for ${opts.minutes} minute(s). Use the lights and walk past the sensors meanwhile: a switch is only named once it has sent something. Ctrl-C ends early.`);
  setTimeout(() => finish(0), opts.minutes * 60_000);
  process.on('SIGINT', () => finish(0));
}

main();
