#!/usr/bin/env node
// The backup tool: `backup`, `check` and `restore` on the Pi, next to Homebridge's storage folder.
//   node dist/backupCli.js backup <file> [--storage DIR]
//   node dist/backupCli.js check <file>
//   node dist/backupCli.js restore <file> [--storage DIR] [--settings]
// The passphrase is asked for (hidden), or read from BRILLIANT_BACKUP_PASSPHRASE; never from an argument.
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

import { BackupError, collectBackup, describe, open, restore, seal } from './backup.js';

const DEFAULT_STORAGE = '/var/lib/homebridge';

const say = (text: string): void => void process.stdout.write(`${text}\n`);
const complain = (text: string): void => void process.stderr.write(`${text}\n`);

function pluginVersion(): string {
  try {
    return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string }).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

function ask(question: string): Promise<string> {
  let muted = false;
  const out = new Writable({
    write(chunk: Buffer, _enc, done) {
      if (!muted) process.stderr.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output: out, terminal: Boolean(process.stdin.isTTY) });
  return new Promise((resolve) => {
    process.stderr.write(question);
    muted = true;
    rl.question('', (answer) => {
      rl.close();
      process.stderr.write('\n');
      resolve(answer);
    });
  });
}

async function passphrase(confirm: boolean): Promise<string> {
  const env = process.env.BRILLIANT_BACKUP_PASSPHRASE;
  if (env) return env;
  const first = await ask('Passphrase: ');
  if (confirm && (await ask('Again: ')) !== first) throw new BackupError("the two passphrases don't match");
  return first;
}

export async function main(argv: string[]): Promise<number> {
  const [command, file, ...rest] = argv;
  const flag = (name: string): boolean => rest.includes(name);
  const at = rest.indexOf('--storage');
  const storage = at >= 0 && rest[at + 1] ? rest[at + 1] : DEFAULT_STORAGE;
  try {
    if (!file || !['backup', 'check', 'restore'].includes(command ?? '')) {
      complain('Usage: backupCli.js backup <file> | check <file> | restore <file> [--settings]   (--storage DIR to use another Homebridge folder)');
      return 2;
    }
    if (command === 'backup') {
      if (existsSync(file)) throw new BackupError(`${file} already exists; choose another name`);
      const pass = await passphrase(true);
      const text = seal(collectBackup(storage, pluginVersion()), pass);
      writeFileSync(file, text, { mode: 0o600 });
      chmodSync(file, 0o600);
      const payload = open(text, pass); // checked right away: the file opens with this passphrase
      say(`Saved ${file}.`);
      for (const line of describe(payload)) say(line);
      say('Keep the passphrase safe: without it the backup cannot be opened.');
      return 0;
    }
    const payload = open(readFileSync(file, 'utf8'), await passphrase(false));
    if (command === 'check') {
      say('The backup opens.');
      for (const line of describe(payload)) say(line);
      return 0;
    }
    for (const line of restore(payload, storage, { settings: flag('--settings') })) say(line);
    return 0;
  } catch (err) {
    if (err instanceof BackupError) complain(`Error: ${err.message}.`);
    else if ((err as NodeJS.ErrnoException).code === 'ENOENT') complain(`Error: ${(err as NodeJS.ErrnoException).path ?? 'a file'} was not found.`);
    else complain(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  void main(process.argv.slice(2)).then((code) => process.exit(code));
}
