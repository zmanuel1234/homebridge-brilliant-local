// The files the setup writes: private to Homebridge's user, each replaced in one step.
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function writePrivate(storagePath: string, name: string, text: string): string {
  const dir = join(storagePath, 'brilliant-local');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, name);
  const tmp = `${path}.new`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return path;
}

/** Writes the keys file under Homebridge's storage folder and returns its path. */
export function writeKeysFile(storagePath: string, text: string): string {
  return writePrivate(storagePath, 'mesh.json', text);
}

const HOST_KEYS = 'panel-host-keys.json';
const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;

/** Each panel's SSH identity (fingerprint), as first seen by the settings page, by address. */
export function readHostKeys(storagePath: string): Record<string, string> {
  try {
    const all = JSON.parse(readFileSync(join(storagePath, 'brilliant-local', HOST_KEYS), 'utf8')) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(all).filter((e): e is [string, string] => typeof e[1] === 'string' && FINGERPRINT.test(e[1])));
  } catch {
    return {};
  }
}

export function rememberHostKey(storagePath: string, host: string, fingerprint: string): void {
  if (!FINGERPRINT.test(fingerprint)) return;
  const all = readHostKeys(storagePath);
  all[host] = fingerprint;
  writePrivate(storagePath, HOST_KEYS, `${JSON.stringify(all, null, 2)}\n`);
}

export function isFingerprint(value: unknown): value is string {
  return typeof value === 'string' && FINGERPRINT.test(value);
}
