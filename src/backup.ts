// Backup and restore of everything this plugin can't re-create by itself: the mesh keys, the plugin's
// settings (with the panels' tokens), each panel's SSH identity, and a read-only snapshot of what the
// devices held. One file, encrypted with a passphrase (scrypt + AES-256-GCM), so it is safe to keep
// on a cloud drive. The mesh sequence files are left out on purpose: a restored old sequence number
// would make the switches ignore the plugin (replay protection), so a restore gives the plugin a
// new mesh address instead, which starts a fresh sequence.
import { createCipheriv, createDecipheriv, randomBytes, randomInt, scryptSync } from 'node:crypto';
import { chmodSync, chownSync, copyFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { isMeshAddress } from './config.js';
import { parseDevices } from './mesh/devices.js';
import { writePrivate } from './setup/files.js';
import { PLATFORM_NAME } from './settings.js';

export const BACKUP_FORMAT = 'brilliant-local-backup';
export const BACKUP_VERSION = 1;
export const MIN_PASSPHRASE = 8;
const FOLDER = 'brilliant-local';
const DEFAULT_ADDRESS = 32513; // 0x7F01
const KDF = { N: 32768, r: 8, p: 1 } as const;
const MAX_FILE_BYTES = 8 * 1024 * 1024;

/** The files in the plugin's folder that are kept. Anything else (sequence numbers, requests, states) is not. */
export const BACKED_UP_FILES = ['mesh.json', 'panel-host-keys.json', 'panel-volumes.json'] as const;
type KeptFile = (typeof BACKED_UP_FILES)[number];

/** A mistake the person can fix (wrong passphrase, not a backup file, ...): the message is fit to show. */
export class BackupError extends Error {}

export interface BackupPayload {
  created: string;
  plugin: string;
  /** File name to its text. */
  files: Partial<Record<KeptFile, string>>;
  /** The plugin's block of config.json (platform BrilliantLocal), with the panels' tokens. Null when there is none. */
  settings: Record<string, unknown> | null;
  /** What the devices held when the plugin last read them: for reading only, never written back by a restore. */
  snapshot: Record<string, unknown> | null;
}

/** The files Homebridge's UI backend has already read from the devices (kept by the plugin), used as the snapshot. */
const SNAPSHOT_FILES = { details: 'device-details.json', panels: 'panel-self.json', limits: 'sensor-limits.json', tuning: 'device-tuning.json' } as const;

function readText(path: string): string | null {
  try {
    if (statSync(path).size > MAX_FILE_BYTES) throw new BackupError(`${path} is too big to be one of the plugin's files`);
    return readFileSync(path, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    if (code === 'EACCES' || code === 'EPERM') throw new BackupError(`can't read ${path}: run this as the user Homebridge runs as (for example sudo -u homebridge ...)`);
    if (err instanceof BackupError) throw err;
    return null;
  }
}

function readJson(path: string): Record<string, unknown> | null {
  const text = readText(path);
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The plugin's block in config.json, or null. */
export function readSettings(storagePath: string): Record<string, unknown> | null {
  const config = readJson(join(storagePath, 'config.json'));
  const platforms: unknown = config?.platforms;
  if (!Array.isArray(platforms)) return null;
  const block = (platforms as unknown[]).find((p) => typeof p === 'object' && p !== null && (p as Record<string, unknown>).platform === PLATFORM_NAME);
  return block ? (JSON.parse(JSON.stringify(block)) as Record<string, unknown>) : null;
}

export function collectBackup(storagePath: string, plugin: string, now = new Date()): BackupPayload {
  const files: BackupPayload['files'] = {};
  for (const name of BACKED_UP_FILES) {
    const text = readText(join(storagePath, FOLDER, name));
    if (text !== null) files[name] = text;
  }
  const settings = readSettings(storagePath);
  // The keys file may live elsewhere (the settings can point to it): keep that one as mesh.json.
  const mesh = settings?.mesh;
  const keysFile = typeof mesh === 'object' && mesh !== null ? (mesh as Record<string, unknown>).keysFile : undefined;
  if (typeof keysFile === 'string' && keysFile.trim() && keysFile.trim() !== join(storagePath, FOLDER, 'mesh.json')) {
    const text = readText(keysFile.trim());
    if (text !== null) files['mesh.json'] = text;
  }
  const snapshot: Record<string, unknown> = {};
  for (const [key, name] of Object.entries(SNAPSHOT_FILES)) {
    const data = readJson(join(storagePath, FOLDER, name));
    if (data) snapshot[key] = data;
  }
  if (!files['mesh.json'] && !settings) throw new BackupError('there is nothing to back up here: no keys file and no settings for this plugin were found');
  return { created: now.toISOString(), plugin, files, settings, snapshot: Object.keys(snapshot).length ? snapshot : null };
}

// ------------------------------------------------------------------ the encrypted file

interface Envelope {
  format: string;
  version: number;
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string };
  cipher: 'aes-256-gcm';
  iv: string;
  tag: string;
  data: string;
}

function key(passphrase: string, salt: Buffer, kdf: { N: number; r: number; p: number }): Buffer {
  return scryptSync(passphrase.normalize('NFKC'), salt, 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * kdf.N * kdf.r });
}

/** What the cipher also authenticates: the file can't be altered, or its version or key settings swapped, unnoticed. */
function header(e: Pick<Envelope, 'format' | 'version' | 'kdf' | 'cipher' | 'iv'>): Buffer {
  return Buffer.from(JSON.stringify([e.format, e.version, e.kdf.name, e.kdf.N, e.kdf.r, e.kdf.p, e.kdf.salt, e.cipher, e.iv]));
}

export function checkPassphrase(passphrase: string): void {
  if (passphrase.length < MIN_PASSPHRASE) throw new BackupError(`the passphrase needs at least ${MIN_PASSPHRASE} characters`);
}

export function seal(payload: BackupPayload, passphrase: string): string {
  checkPassphrase(passphrase);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const base = { format: BACKUP_FORMAT, version: BACKUP_VERSION, kdf: { name: 'scrypt' as const, ...KDF, salt: salt.toString('base64') }, cipher: 'aes-256-gcm' as const, iv: iv.toString('base64') };
  const cipher = createCipheriv('aes-256-gcm', key(passphrase, salt, KDF), iv);
  cipher.setAAD(header(base));
  const data = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  const envelope: Envelope = { ...base, tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
  return `${JSON.stringify(envelope)}\n`;
}

const isB64 = (v: unknown, min: number, max: number): v is string => typeof v === 'string' && v.length <= max * 2 && /^[A-Za-z0-9+/]*={0,2}$/.test(v) && Buffer.from(v, 'base64').length >= min;

export function open(text: string, passphrase: string): BackupPayload {
  let e: Envelope;
  try {
    e = JSON.parse(text) as Envelope;
  } catch {
    throw new BackupError("this isn't a Brilliant Local backup file");
  }
  if (!e || e.format !== BACKUP_FORMAT) throw new BackupError("this isn't a Brilliant Local backup file");
  if (e.version !== BACKUP_VERSION) throw new BackupError(`this backup is version ${String(e.version)}; this plugin reads version ${BACKUP_VERSION} (update the plugin, or use the one that made it)`);
  const kdf = e.kdf;
  // The key settings come from the file: keep them within what the plugin itself writes, so a damaged file can't make the check run for ages or use all memory.
  if (!kdf || kdf.name !== 'scrypt' || kdf.N !== KDF.N || kdf.r !== KDF.r || kdf.p !== KDF.p || e.cipher !== 'aes-256-gcm' || !isB64(kdf.salt, 16, 64) || !isB64(e.iv, 12, 12) || !isB64(e.tag, 16, 16) || !isB64(e.data, 1, 64 * 1024 * 1024)) {
    throw new BackupError('this backup file is damaged or was not made by this plugin');
  }
  let plain: string;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key(passphrase, Buffer.from(kdf.salt, 'base64'), kdf), Buffer.from(e.iv, 'base64'));
    decipher.setAAD(header(e));
    decipher.setAuthTag(Buffer.from(e.tag, 'base64'));
    plain = Buffer.concat([decipher.update(Buffer.from(e.data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw new BackupError('the passphrase is wrong, or the file is damaged');
  }
  return parsePayload(plain);
}

function parsePayload(plain: string): BackupPayload {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(plain) as Record<string, unknown>;
  } catch {
    throw new BackupError('the backup opened but its content is damaged');
  }
  const obj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!obj(raw) || typeof raw.created !== 'string' || typeof raw.plugin !== 'string' || !obj(raw.files)) throw new BackupError('the backup opened but its content is damaged');
  const files: BackupPayload['files'] = {};
  for (const name of BACKED_UP_FILES) {
    const text = raw.files[name];
    if (text === undefined) continue;
    if (typeof text !== 'string') throw new BackupError(`the backup opened but ${name} in it is damaged`);
    try {
      if (!obj(JSON.parse(text))) throw new Error('not an object');
    } catch {
      throw new BackupError(`the backup opened but ${name} in it is not valid`);
    }
    files[name] = text;
  }
  return {
    created: raw.created,
    plugin: raw.plugin,
    files,
    settings: obj(raw.settings) ? { ...raw.settings, platform: PLATFORM_NAME } : null,
    snapshot: obj(raw.snapshot) ? raw.snapshot : null,
  };
}

// ------------------------------------------------------------------ looking at and restoring a backup

function meshOf(settings: Record<string, unknown> | null): Record<string, unknown> {
  const mesh = settings?.mesh;
  return typeof mesh === 'object' && mesh !== null && !Array.isArray(mesh) ? (mesh as Record<string, unknown>) : {};
}

function addressesIn(list: unknown): number[] {
  return Array.isArray(list) ? list.flatMap((x) => (typeof x === 'number' ? [x] : typeof x === 'object' && x !== null && isMeshAddress((x as Record<string, unknown>).address) ? [(x as { address: number }).address] : [])) : [];
}

/** Mesh addresses Brilliant hands out count up from 1; the plugin's own live far above them. */
const HIGH_ADDRESS_START = 0x7000;

/**
 * The address a restored plugin uses: a random free one in the high range (not its old one, and
 * not one listed in the settings or the keys file), so two restores of the same backup never share
 * an address and each starts a fresh sequence on the switches.
 */
export function nextMeshAddress(payload: BackupPayload): number {
  const mesh = meshOf(payload.settings);
  const used = new Set<number>([...addressesIn(mesh.lights), ...addressesIn(mesh.motionSensors), ...addressesIn(mesh.companions), ...addressesIn(mesh.hide)]);
  if (isMeshAddress(mesh.address)) used.add(mesh.address);
  used.add(DEFAULT_ADDRESS);
  const keys = payload.files['mesh.json'];
  if (keys) {
    try {
      for (const d of parseDevices(JSON.parse(keys) as Record<string, unknown>).devices) used.add(d.address);
    } catch {
      // a keys file that can't be read lists nothing
    }
  }
  for (let tries = 0; tries < 200; tries++) {
    const candidate = randomInt(HIGH_ADDRESS_START, 32768);
    if (!used.has(candidate)) return candidate;
  }
  throw new BackupError('no free mesh address was found');
}

export function describe(payload: BackupPayload): string[] {
  const lines = [`Made ${payload.created} by version ${payload.plugin}.`];
  const keys = payload.files['mesh.json'];
  if (keys) {
    let switches = 0;
    try {
      switches = parseDevices(JSON.parse(keys) as Record<string, unknown>).devices.length;
    } catch {
      // counted as none
    }
    lines.push(`Mesh keys: yes${switches ? ` (${switches} switches listed)` : ''}.`);
  } else lines.push('Mesh keys: none in this backup.');
  const panels = payload.settings && typeof payload.settings.panels === 'object' && payload.settings.panels !== null ? (payload.settings.panels as Record<string, unknown>).devices : undefined;
  lines.push(payload.settings ? `Plugin settings: yes${Array.isArray(panels) ? ` (${panels.length} panel${panels.length === 1 ? '' : 's'})` : ''}.` : 'Plugin settings: none in this backup.');
  lines.push(`Panel identities: ${payload.files['panel-host-keys.json'] ? 'yes' : 'none'}. Remembered volumes: ${payload.files['panel-volumes.json'] ? 'yes' : 'none'}.`);
  lines.push(payload.snapshot ? `Device snapshot: yes (${Object.keys(payload.snapshot).join(', ')}); it is kept for reading and is not written back.` : 'Device snapshot: none (the settings page had not read the devices yet).');
  return lines;
}

export interface RestoreOptions {
  /** Also put the plugin's settings back into config.json (Homebridge should be stopped first). */
  settings: boolean;
}

/** The name a replaced file is kept under: never one that exists, so a second restore can't lose the first's originals. */
function keptName(path: string): string {
  for (let n = 1; ; n++) {
    const name = n === 1 ? `${path}.before-restore` : `${path}.before-restore-${n}`;
    if (!existsSync(name)) return name;
  }
}

/** When run as root, files are handed to the owner of Homebridge's storage folder, as the plugin needs to read them. */
function handOver(path: string, storagePath: string): void {
  try {
    if (process.getuid?.() !== 0) return;
    const owner = statSync(storagePath);
    chownSync(path, owner.uid, owner.gid);
  } catch {
    // best effort
  }
}

/** Writes the new text beside the file, keeps a copy of the old one, then swaps: the live file is never missing, whatever fails. */
function replaceKeepingOld(path: string, text: string, mode: number, storagePath: string): string | null {
  const tmp = `${path}.new`;
  writeFileSync(tmp, text, { mode });
  chmodSync(tmp, mode);
  handOver(tmp, storagePath);
  let kept: string | null = null;
  if (existsSync(path)) {
    kept = keptName(path);
    copyFileSync(path, kept);
    handOver(kept, storagePath);
  }
  renameSync(tmp, path);
  return kept;
}

function currentAddress(storagePath: string): number {
  const mesh = meshOf(readSettings(storagePath));
  return isMeshAddress(mesh.address) ? mesh.address : DEFAULT_ADDRESS;
}

/** Writes the kept files back (the ones they replace are kept as <name>.before-restore) and says what it did. */
export function restore(payload: BackupPayload, storagePath: string, options: RestoreOptions): string[] {
  // Everything that can be refused is checked before anything is written.
  let configText: string | null = null;
  let mode = 0o600;
  const configPath = join(storagePath, 'config.json');
  if (options.settings) {
    if (!payload.settings) throw new BackupError('this backup has no plugin settings to put back');
    const config = readJson(configPath);
    if (!config) throw new BackupError(`can't read ${configPath}`);
    const platforms = Array.isArray(config.platforms) ? [...(config.platforms as unknown[])] : [];
    const at = platforms.findIndex((p) => typeof p === 'object' && p !== null && (p as Record<string, unknown>).platform === PLATFORM_NAME);
    const settings = JSON.parse(JSON.stringify(payload.settings)) as Record<string, unknown>;
    // This install's own child bridge (its identity and pairing) stays; the backup's never replaces it.
    delete settings._bridge;
    const current = at >= 0 ? (platforms[at] as Record<string, unknown>) : null;
    if (current && current._bridge !== undefined) settings._bridge = current._bridge;
    settings.platform = PLATFORM_NAME;
    const mesh: Record<string, unknown> = { ...meshOf(settings), address: nextMeshAddress(payload) };
    if (payload.files['mesh.json']) mesh.keysFile = join(storagePath, FOLDER, 'mesh.json');
    settings.mesh = mesh;
    if (at >= 0) platforms[at] = settings;
    else platforms.push(settings);
    configText = `${JSON.stringify({ ...config, platforms }, null, 4)}\n`;
    try {
      mode = statSync(configPath).mode & 0o777;
    } catch {
      // keep private
    }
  }
  const done: string[] = [];
  for (const name of BACKED_UP_FILES) {
    const text = payload.files[name];
    if (text === undefined) continue;
    const path = join(storagePath, FOLDER, name);
    writePrivate(storagePath, `${name}.restoring`, text); // a failed write leaves the live file alone
    const kept = existsSync(path) ? keptName(path) : null;
    if (kept) copyFileSync(path, kept);
    renameSync(`${path}.restoring`, path);
    handOver(path, storagePath);
    done.push(`Put back ${name}${kept ? ` (the one it replaced is kept as ${kept.split('/').pop() ?? kept})` : ''}.`);
  }
  if (configText !== null) {
    const kept = replaceKeepingOld(configPath, configText, mode, storagePath);
    const address = meshOf(readSettings(storagePath)).address as number;
    done.push(`Put the plugin's settings back into config.json${kept ? ` (the old file is kept as ${kept.split('/').pop() ?? kept})` : ''}. The plugin's mesh address is now ${address}, so the switches treat it as new; this install's own child bridge settings were kept. Restart Homebridge.`);
  } else {
    done.push("The plugin's settings were not touched.");
    if (payload.files['mesh.json'] && !existsSync(join(storagePath, FOLDER, `sequence-${currentAddress(storagePath)}.json`))) {
      done.push(`Warning: this install has no sequence file for its mesh address ${currentAddress(storagePath)}. If the switches have heard that address before, they will ignore the plugin. Run restore again with --settings (it gives the plugin a new address), or choose a new "Plugin's mesh address" in the settings.`);
    } else done.push('Add --settings to put them back too.');
  }
  return done;
}
