// Backup and restore: what is kept, what is not, the encryption, and the CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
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
  const fresh = nextMeshAddress(payload);
  assert.ok(fresh >= 0x7000 && fresh <= 32767 && fresh !== 32513 && fresh !== 32514, 'a free address in the high range');
  const to = storage();
  restore(payload, to, { settings: true });
  const config = JSON.parse(readFileSync(join(to, 'config.json'), 'utf8')) as Cfg;
  assert.equal(config.platforms.length, 2);
  assert.equal((config.platforms[0] as { platform: string }).platform, 'Other');
  assert.ok(config.platforms[1].mesh.address >= 0x7000 && config.platforms[1].mesh.address !== 32513);
  assert.equal(config.platforms[1].mesh.keysFile, join(to, 'brilliant-local', 'mesh.json'));
  assert.equal(config.platforms[1].panels.devices[0].token, 'secret-token');
  assert.ok(existsSync(join(to, 'config.json.before-restore')));
  assert.equal(statSync(join(to, 'config.json')).mode & 0o777, 0o640);
});

test('the new address is random, never a used one, and differs between restores of the same backup', () => {
  const p = collectBackup(storage(), '1');
  const seen = new Set<number>();
  for (let i = 0; i < 30; i++) {
    const a = nextMeshAddress(p);
    assert.ok(a >= 0x7000 && a <= 32767 && a !== 32513 && a !== 32514);
    seen.add(a);
  }
  assert.ok(seen.size > 5, 'not the same every time');
});

test('a backup whose settings name another plugin is put back as this plugin, never as the other one', () => {
  const p = collectBackup(storage(), '1');
  p.settings = { platform: 'cmdSwitch2', switches: [{ on_cmd: 'x' }] };
  const reopened = open(seal(p, PASS), PASS);
  assert.equal(reopened.settings?.platform, 'BrilliantLocal');
  const to = storage();
  restore(reopened, to, { settings: true });
  const text = readFileSync(join(to, 'config.json'), 'utf8');
  assert.ok(!text.includes('cmdSwitch2'));
  const config = JSON.parse(text) as { platforms: { platform: string }[] };
  assert.deepEqual(config.platforms.map((x) => x.platform), ['Other', 'BrilliantLocal']);
});

test("a restore keeps this install's own child bridge and never takes the backup's", () => {
  const from = storage();
  const cfg = JSON.parse(readFileSync(join(from, 'config.json'), 'utf8')) as { platforms: Record<string, unknown>[] };
  cfg.platforms[1]._bridge = { username: 'BB:BB:BB:BB:BB:BB', port: 1111 };
  writeFileSync(join(from, 'config.json'), JSON.stringify(cfg));
  const payload = open(seal(collectBackup(from, '1'), PASS), PASS);
  const to = storage();
  const mine = JSON.parse(readFileSync(join(to, 'config.json'), 'utf8')) as { platforms: Record<string, unknown>[] };
  mine.platforms[1]._bridge = { username: 'AA:AA:AA:AA:AA:AA', port: 2222 };
  writeFileSync(join(to, 'config.json'), JSON.stringify(mine));
  restore(payload, to, { settings: true });
  const after = JSON.parse(readFileSync(join(to, 'config.json'), 'utf8')) as { platforms: Record<string, unknown>[] };
  assert.equal((after.platforms[1]._bridge as { username: string }).username, 'AA:AA:AA:AA:AA:AA');
  const fresh = mkdtempSync(join(tmpdir(), 'bl-fresh-'));
  writeFileSync(join(fresh, 'config.json'), JSON.stringify({ platforms: [] }));
  restore(payload, fresh, { settings: true });
  const added = JSON.parse(readFileSync(join(fresh, 'config.json'), 'utf8')) as { platforms: Record<string, unknown>[] };
  assert.equal(added.platforms[0]._bridge, undefined);
});

test('a restore that cannot put the settings back changes nothing at all', () => {
  const payload = collectBackup(storage(), '1');
  payload.settings = null;
  const to = mkdtempSync(join(tmpdir(), 'bl-nothing-'));
  assert.throws(() => restore(payload, to, { settings: true }), /no plugin settings/);
  assert.ok(!existsSync(join(to, 'brilliant-local', 'mesh.json')));
  const noConfig = collectBackup(storage(), '1');
  assert.throws(() => restore(noConfig, to, { settings: true }), /can't read/);
  assert.ok(!existsSync(join(to, 'brilliant-local', 'mesh.json')));
});

test('a second restore keeps the first restore\'s originals as well', () => {
  const payload = collectBackup(storage(), '1');
  const to = storage();
  writeFileSync(join(to, 'brilliant-local', 'mesh.json'), '{"original":true}');
  restore(payload, to, { settings: false });
  restore(payload, to, { settings: false });
  assert.equal(readFileSync(join(to, 'brilliant-local', 'mesh.json.before-restore'), 'utf8'), '{"original":true}');
  assert.ok(existsSync(join(to, 'brilliant-local', 'mesh.json.before-restore-2')));
});

test('a keys-only restore onto an install with no sequence file for its address says so', () => {
  const payload = collectBackup(storage(), '1');
  const to = mkdtempSync(join(tmpdir(), 'bl-warn-'));
  const lines = restore(payload, to, { settings: false });
  assert.ok(lines.some((l) => /Warning: .*no sequence file/.test(l)));
});

test('an unreadable file is an error, not a silent gap in the backup', () => {
  const dir = storage();
  if (process.getuid?.() === 0) return; // root can read anything
  chmodSync(join(dir, 'brilliant-local', 'mesh.json'), 0);
  assert.throws(() => collectBackup(dir, '1'), /run this as the user Homebridge runs as/);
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

test('the tool reads the passphrase twice from piped input, and stops with an error on an empty input or a mismatch', () => {
  const dir = storage();
  const out = join(mkdtempSync(join(tmpdir(), 'bl-pipe-')), 'p.blb');
  const env = { ...process.env, BRILLIANT_BACKUP_PASSPHRASE: '' };
  const run = (input: string, ...args: string[]) => spawnSync('node', ['--import', 'tsx', 'src/backupCli.ts', ...args], { env, input, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });
  const good = run(`${PASS}\n${PASS}\n`, 'backup', out, '--storage', dir);
  assert.equal(good.status, 0, good.stderr);
  assert.ok(existsSync(out));
  const out2 = `${out}.2`;
  const eof = run('', 'backup', out2, '--storage', dir);
  assert.equal(eof.status, 1);
  assert.match(eof.stderr, /no passphrase was given/);
  assert.ok(!existsSync(out2));
  const half = run(`${PASS}\n`, 'backup', out2, '--storage', dir);
  assert.equal(half.status, 1);
  assert.ok(!existsSync(out2));
  const mismatch = run(`${PASS}\nsomething else\n`, 'backup', out2, '--storage', dir);
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /don't match/);
  assert.equal(run(`${PASS}\n${PASS}\n`, 'backup', out, '--storage', dir).status, 1, 'never over an existing file');
  assert.equal(run('', 'check', out, '--storage', '--settings').status, 2, 'a flag is not a folder');
});
