// The panels' root passwords, if the person chose to keep them: one small file in the plugin's folder in
// Homebridge's storage (mode 0600, like the keys file), so a reinstall of an agent needs no retyping.
// They never leave this file except to log in to that panel: the settings page is only told which panels
// have one saved, never the password itself.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { writePrivate } from '../limits.js';

export const PASSWORDS_FILE = 'panel-passwords.json';
const MAX_HOSTS = 16;
export const MAX_PASSWORD_LENGTH = 256;

export class SavedPasswords {
  private readonly file: string;

  constructor(dir: string) {
    this.file = join(dir, PASSWORDS_FILE);
  }

  private read(): Record<string, string> {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return Object.create(null) as Record<string, string>;
      const out: Record<string, string> = Object.create(null) as Record<string, string>; // no inherited names like "constructor"
      for (const [host, pw] of Object.entries(parsed as Record<string, unknown>)) if (typeof pw === 'string' && pw !== '' && pw.length <= MAX_PASSWORD_LENGTH) out[host] = pw;
      return out;
    } catch {
      return Object.create(null) as Record<string, string>;
    }
  }

  private write(all: Record<string, string>): void {
    writePrivate(this.file, JSON.stringify(all, null, 2) + '\n');
  }

  get(host: string): string | null {
    const pw = this.read()[host.toLowerCase()];
    return typeof pw === 'string' ? pw : null;
  }

  set(host: string, password: string): void {
    if (password === '' || password.length > MAX_PASSWORD_LENGTH) return;
    const all = this.read();
    const key = host.toLowerCase();
    delete all[key]; // (re)saved last: it is the newest
    all[key] = password;
    // Never more than a few panels: the least recently saved go first.
    for (const old of Object.keys(all)) if (Object.keys(all).length > MAX_HOSTS && old !== key) delete all[old];
    this.write(all);
  }

  forget(host: string): void {
    const all = this.read();
    if (!Object.prototype.hasOwnProperty.call(all, host.toLowerCase())) return;
    delete all[host.toLowerCase()];
    this.write(all);
  }

  hosts(): string[] {
    return Object.keys(this.read());
  }
}
