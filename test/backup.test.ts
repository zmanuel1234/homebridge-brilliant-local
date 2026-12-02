// Backup and restore: what is kept, what is not, the encryption, and the CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SetupRoutes, type Deps } from '../src/homebridge-ui/routes.js';
import { BackupError, collectBackup, describe, nextMeshAddress, open, restore, seal } from '../src/backup.js';

const PASS = 'correct horse battery';
interface Env { kdf: { N: number; salt: string }; data: string; tag: string; iv: string; version: number }
interface Cfg { platforms: { platform: string; mesh: { address: number; keysFile: string }; panels: { devices: { token: string }[] } }[] }

function storage(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bl-backup-'));
  const own = join(dir, 'brilliant-local');
  mkdirSync(own);
  writeFileSync(join(own, 'mesh.json'), JSON.stringify({ netKey: 'aa', devices: [{ address: 5, name: 'A', role: 'light' }, { address: 32514, name: 'B', role: 'companion' }] }), { mode: 0o600 });
  writeFileSync(join(own, 'panel-host-keys.json'), JSON.stringify({ '192.0.2.10': `SHA256:${'A'.repeat(43)}` }));
  writeFileSync(join(own, 'panel-volumes.json'), JSON.stringify({ p: { mediaVolume: 40, alertVolume: null } }));
  writeFileSync(join(own, 'sequence-32513.json'), JSON.stringify({ reservedUpTo: 99999 }));
  writeFileSync(join(own, 'panel-self-request.json'), '{}');
  writeFileSync(join(own, 'device-details.json'), JSON.stringify({ panels: [{ name: 'Living' }] }));
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({ bridge: { name: 'Homebridge' }, platforms: [{ platform: 'Other' }, { platform: 'BrilliantLocal', name: 'Brilliant Local', mesh: { address: 32513, keysFile: join(own, 'mesh.json') }, panels: { devices: [{ host: '192.0.2.10', token: 'secret-token' }] } }] }),
    { mode: 0o640 },
  );
  return dir;
}

test('a backup keeps the keys, settings, identities and volumes, and leaves the sequence and request files out', () => {
  const p = collectBackup(storage(), '1.2.3');
  assert.deepEqual(Object.keys(p.files).sort(), ['mesh.json', 'panel-host-keys.json', 'panel-volumes.json']);
  assert.equal(p.settings?.platform, 'BrilliantLocal');
  assert.deepEqual(Object.keys(p.snapshot ?? {}), ['details']);
  assert.ok(!JSON.stringify(p).includes('99999'), 'no sequence number');
});

test('sealed text hides everything and opens only with the passphrase', () => {
  const p = collectBackup(storage(), '1.2.3');
  const text = seal(p, PASS);
  assert.ok(!text.includes('secret-token') && !text.includes('netKey') && !text.includes('192.0.2.10'));
  assert.deepEqual(open(text, PASS), p);
  assert.throws(() => open(text, 'wrong passphrase!'), /passphrase is wrong/);
  assert.throws(() => open(text, `${PASS} `), BackupError);
});

test('the same backup sealed twice is different text (fresh salt and nonce)', () => {
  const p = collectBackup(storage(), '1');
  assert.notEqual(seal(p, PASS), seal(p, PASS));
});

test('a changed file is refused, whatever part was changed', () => {
  const text = seal(collectBackup(storage(), '1'), PASS);
  const e = JSON.parse(text) as Env;
  const flip = (s: string) => `${s.slice(0, 4)}${s[4] === 'A' ? 'B' : 'A'}${s.slice(5)}`;
  for (const change of [
    (x: Env) => (x.data = flip(x.data)),
    (x: Env) => (x.tag = flip(x.tag)),
    (x: Env) => (x.iv = flip(x.iv)),
    (x: Env) => (x.kdf.salt = flip(x.kdf.salt)),
  ]) {
    const copy = JSON.parse(JSON.stringify(e)) as Env;
    change(copy);
    assert.throws(() => open(JSON.stringify(copy), PASS), BackupError);
  }
});

test('files that are not backups, or that ask for unusual key settings, are refused with a plain message', () => {
  assert.throws(() => open('not json', PASS), /isn't a Brilliant Local backup/);
  assert.throws(() => open('{"format":"x"}', PASS), /isn't a Brilliant Local backup/);
  const e = JSON.parse(seal(collectBackup(storage(), '1'), PASS)) as Env;
  e.kdf.N = 2 ** 30;
  assert.throws(() => open(JSON.stringify(e), PASS), /damaged/);
  e.kdf.N = 32768;
  e.version = 9;
  assert.throws(() => open(JSON.stringify(e), PASS), /version 9/);
});

test('a short passphrase is refused', () => {
  assert.throws(() => seal(collectBackup(storage(), '1'), 'short'), /at least 8/);
});

test('nothing to back up is said plainly', () => {
  assert.throws(() => collectBackup(mkdtempSync(join(tmpdir(), 'bl-empty-')), '1'), /nothing to back up/);
});

test('a restore puts the files back privately, keeps the replaced ones, and leaves the settings alone without the flag', () => {
  const from = storage();
  const payload = open(seal(collectBackup(from, '1'), PASS), PASS);
  const to = mkdtempSync(join(tmpdir(), 'bl-new-'));
  const lines = restore(payload, to, { settings: false });
  assert.ok(lines.some((l) => /not touched/.test(l)));
  const own = join(to, 'brilliant-local');
  assert.equal(readFileSync(join(own, 'mesh.json'), 'utf8'), payload.files['mesh.json']);
  assert.equal(statSync(join(own, 'mesh.json')).mode & 0o777, 0o600);
  assert.ok(!existsSync(join(own, 'sequence-32513.json')));
  assert.ok(!existsSync(join(to, 'config.json')));
  writeFileSync(join(own, 'mesh.json'), '{"old":true}');
  restore(payload, to, { settings: false });
  assert.equal(readFileSync(join(own, 'mesh.json.before-restore'), 'utf8'), '{"old":true}');
});

test('restoring the settings gives the plugin a new mesh address that nothing else uses and keeps the other platforms', () => {
  const from = storage();
  const payload = open(seal(collectBackup(from, '1'), PASS), PASS);
  assert.equal(nextMeshAddress(payload), 32515, '32514 is a switch in the keys file');
  const to = storage();
  restore(payload, to, { settings: true });
  const config = JSON.parse(readFileSync(join(to, 'config.json'), 'utf8')) as Cfg;
  assert.equal(config.platforms.length, 2);
  assert.equal((config.platforms[0] as { platform: string }).platform, 'Other');
  assert.equal(config.platforms[1].mesh.address, 32515);
  assert.equal(config.platforms[1].mesh.keysFile, join(to, 'brilliant-local', 'mesh.json'));
  assert.equal(config.platforms[1].panels.devices[0].token, 'secret-token');
  assert.ok(existsSync(join(to, 'config.json.before-restore')));
  assert.equal(statSync(join(to, 'config.json')).mode & 0o777, 0o640);
});

test('the address wraps around the end and skips taken ones', () => {
  const p = collectBackup(storage(), '1');
  (p.settings!.mesh as Record<string, unknown>).address = 32767;
  assert.equal(nextMeshAddress(p), 1);
  (p.settings!.mesh as Record<string, unknown>).lights = [{ address: 1, name: 'x' }];
  assert.equal(nextMeshAddress(p), 2);
});

test('describe says what is inside without any secret', () => {
  const text = describe(collectBackup(storage(), '1.2.3')).join('\n');
  assert.match(text, /2 switches listed/);
  assert.match(text, /1 panel/);
  assert.ok(!/secret-token|netKey|192\.0\.2/.test(text));
});

// ------------------------------------------------------------------ the command-line tool

test('the tool backs up, checks and restores, taking the passphrase from the environment', () => {
  const from = storage();
  const out = join(mkdtempSync(join(tmpdir(), 'bl-out-')), 'b.blb');
  const run = (...args: string[]) => spawnSync('node', ['--import', 'tsx', 'src/backupCli.ts', ...args], { env: { ...process.env, BRILLIANT_BACKUP_PASSPHRASE: PASS }, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });
  const made = run('backup', out, '--storage', from);
  assert.equal(made.status, 0, made.stderr);
  assert.match(made.stdout, /Saved/);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  assert.ok(!made.stdout.includes('secret-token'));
  assert.equal(run('backup', out, '--storage', from).status, 1, 'never overwrites');
  const checked = run('check', out);
  assert.equal(checked.status, 0);
  assert.match(checked.stdout, /opens/);
  const to = mkdtempSync(join(tmpdir(), 'bl-to-'));
  assert.equal(run('restore', out, '--storage', to).status, 0);
  assert.ok(existsSync(join(to, 'brilliant-local', 'mesh.json')));
  const bad = spawnSync('node', ['--import', 'tsx', 'src/backupCli.ts', 'check', out], { env: { ...process.env, BRILLIANT_BACKUP_PASSPHRASE: 'not the passphrase' }, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /passphrase is wrong/);
});

// ------------------------------------------------------------------ the settings page's routes

test('the page route returns a file that opens with the passphrase, and refuses a short or missing one', () => {
  const dir = storage();
  const r = new SetupRoutes({ storagePath: dir, versions: () => ({ plugin: '9.9.9', ui: '5.0.0' }) } as unknown as Deps);
  const bad = r.backup({ passphrase: 'short' });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /at least 8/);
  assert.equal(r.backup({}).ok, false);
  const done = r.backup({ passphrase: PASS });
  assert.equal(done.ok, true);
  assert.match(String(done.name), /^brilliant-local-backup-\d{4}-\d{2}-\d{2}\.blb$/);
  assert.ok(!String(done.file).includes('secret-token'));
  assert.ok((done.lines as string[]).some((l) => /Mesh keys: yes/.test(l)));
  assert.equal(open(String(done.file), PASS).plugin, '9.9.9');
  const checked = r.backupCheck({ file: done.file, passphrase: PASS });
  assert.equal(checked.ok, true);
  const wrong = r.backupCheck({ file: done.file, passphrase: 'not the passphrase' });
  assert.equal(wrong.ok, false);
  assert.match(wrong.message, /^The passphrase is wrong/);
  assert.equal(r.backupCheck({ file: 'garbage', passphrase: PASS }).ok, false);
  assert.equal(r.backupCheck({}).ok, false);
});
