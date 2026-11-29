// The keys file the setup writes: private to Homebridge's user, replaced in one step.
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Writes the keys file under Homebridge's storage folder and returns its path. */
export function writeKeysFile(storagePath: string, text: string): string {
  const dir = join(storagePath, 'brilliant-local');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, 'mesh.json');
  const tmp = `${path}.new`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return path;
}
