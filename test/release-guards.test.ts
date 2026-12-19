// The two release guards: check-version-bump.sh (pull requests) runs against real throwaway git
// repositories; verify-published.sh (after publishing) against stand-in npm, gh and openssl-made packages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const bump = resolve('.github/scripts/check-version-bump.sh');
const verify = resolve('.github/scripts/verify-published.sh');

function git(dir: string, ...args: string[]) {
  const r = spawnSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}

function repo(files: Record<string, string>, tagged = false) {
  const dir = mkdtempSync(join(tmpdir(), 'bump-'));
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
  writeFileSync(join(dir, 'CHANGELOG.md'), '## 1.0.0 - d\n\n- first\n');
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'a.ts'), 'a');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  git(dir, 'branch', 'base');
  git(dir, 'checkout', '-q', '-b', 'pr');
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), c);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'pr');
  if (tagged) git(dir, 'tag', 'v1.1.0');
  return dir;
}
const pkg = (v: string) => JSON.stringify({ name: 'x', version: v });
const log = (v: string, body = '- change') => `## ${v} - d\n\n${body}\n\n## 1.0.0 - d\n\n- first\n`;

function runBump(dir: string) {
  const r = spawnSync('bash', [bump, 'base'], { cwd: dir, encoding: 'utf8' });
  return { status: r.status, out: r.stdout + r.stderr };
}

test('version guard: a code change with a newer version and a CHANGELOG section passes', () => {
  const r = runBump(repo({ 'src/a.ts': 'b', 'package.json': pkg('1.1.0'), 'CHANGELOG.md': log('1.1.0') }));
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /1\.0\.0 -> 1\.1\.0/);
});

test('version guard: only tests, docs, markdown and .github changed needs no bump', () => {
  const r = runBump(repo({ 'test/a.test.ts': 'x', 'docs/a.txt': 'x', 'README.md': 'x', '.github/workflows/w.yml': 'x' }));
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /no version bump needed/);
});

test('version guard: a code change with the same version fails', () => {
  const r = runBump(repo({ 'src/a.ts': 'b' }));
  assert.equal(r.status, 1);
  assert.match(r.out, /still 1\.0\.0/);
});

test('version guard: a version that is not newer fails (also a lower beta number)', () => {
  assert.equal(runBump(repo({ 'src/a.ts': 'b', 'package.json': pkg('0.9.0'), 'CHANGELOG.md': log('0.9.0') })).status, 1);
  assert.equal(runBump(repo({ 'src/a.ts': 'b', 'package.json': pkg('1.0.0-beta.1'), 'CHANGELOG.md': log('1.0.0-beta.1') })).status, 1, 'a beta of 1.0.0 is older than 1.0.0');
});

test('version guard: a newer version without CHANGELOG text fails', () => {
  const none = runBump(repo({ 'src/a.ts': 'b', 'package.json': pkg('1.1.0') }));
  assert.equal(none.status, 1);
  assert.match(none.out, /no "## 1\.1\.0" section/);
  const empty = runBump(repo({ 'src/a.ts': 'b', 'package.json': pkg('1.1.0'), 'CHANGELOG.md': '## 1.1.0 - d\n\n## 1.0.0 - d\n\n- first\n' }));
  assert.equal(empty.status, 1);
});

test('version guard: a version whose release tag already exists fails', () => {
  const r = runBump(repo({ 'src/a.ts': 'b', 'package.json': pkg('1.1.0'), 'CHANGELOG.md': log('1.1.0') }, true));
  assert.equal(r.status, 1);
  assert.match(r.out, /already has a release tag/);
});

// verify-published.sh
function runVerify(o: { integrityOk?: boolean; listed?: boolean; tags?: Record<string, string>; release?: string | null; tagSha?: string; compare?: string; assets?: string[]; version?: string }) {
  const version = o.version ?? '1.1.0';
  const dir = mkdtempSync(join(tmpdir(), 'verify-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(dir, 'p.tgz'), 'package-bytes');
  const sha = spawnSync('bash', ['-c', `echo -n "sha512-$(openssl dgst -sha512 -binary ${join(dir, 'p.tgz')} | base64 -w0)"`], { encoding: 'utf8' }).stdout;
  const integrity = o.integrityOk === false ? 'sha512-other' : sha;
  const tags = JSON.stringify(o.tags ?? { latest: version });
  writeFileSync(join(bin, 'npm'), `#!/usr/bin/env bash\nif [ "$2" = "x@${version}" ]; then ${o.listed === false ? 'exit 0' : `echo -n '${integrity}'`}; else echo '${tags}'; fi\n`);
  const rel = o.release === undefined ? JSON.stringify({ isDraft: false, isPrerelease: version.includes('-'), assets: (o.assets ?? ['p.tgz']).map((name) => ({ name })) }) : o.release;
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash\nif [ "$1" = release ]; then ${rel === null ? 'exit 1' : `echo '${rel}'`}; elif [ "$2" = repos/o/r ]; then echo main; elif [[ "$2" == */compare/* ]]; then echo ${o.compare ?? 'ahead'}; else ${o.tagSha === '' ? 'exit 1' : `echo ${o.tagSha ?? 'abc'}`}; fi\n`);
  chmodSync(join(bin, 'npm'), 0o755);
  chmodSync(join(bin, 'gh'), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, NAME: 'x', VERSION: version, TAG: `v${version}`, GITHUB_REPOSITORY: 'o/r', VERIFY_WAIT: '0' };
  const r = spawnSync('bash', [verify], { cwd: dir, encoding: 'utf8', env });
  return { status: r.status, out: r.stdout + r.stderr };
}

test('publish check: everything in line passes (stable, beta, and a stable published as previous)', () => {
  assert.equal(runVerify({}).status, 0);
  assert.equal(runVerify({ version: '1.2.0-beta.1', tags: { beta: '1.2.0-beta.1', latest: '1.0.0' } }).status, 0);
  assert.equal(runVerify({ tags: { previous: '1.1.0', latest: '2.0.0' } }).status, 0);
  assert.equal(runVerify({ compare: 'identical' }).status, 0);
});

test('publish check: each way of being out of line fails and says what', () => {
  const cases: [Parameters<typeof runVerify>[0], RegExp][] = [
    [{ listed: false }, /npm does not list x@1\.1\.0/],
    [{ integrityOk: false }, /integrity differs/],
    [{ tags: { latest: '1.0.0' } }, /stable but npm's "latest" and "previous"/],
    [{ version: '1.2.0-beta.1', tags: { latest: '1.0.0' } }, /"beta" tag does not point/],
    [{ release: null }, /no GitHub release/],
    [{ release: JSON.stringify({ isDraft: true, isPrerelease: false }) }, /still a draft/],
    [{ release: JSON.stringify({ isDraft: false, isPrerelease: true }) }, /pre-release box/],
    [{ tagSha: '' }, /git tag v1\.1\.0 does not exist/],
    [{ compare: 'diverged' }, /is not on main/],
    [{ assets: [] }, /no attached package p\.tgz/],
  ];
  for (const [o, re] of cases) {
    const r = runVerify(o);
    assert.equal(r.status, 1, JSON.stringify(o));
    assert.match(r.out, re, JSON.stringify(o));
  }
});

test('release guards: the workflows run them (version job on pull requests, verify after publish)', async () => {
  const { readFileSync } = await import('node:fs');
  const ci = readFileSync(resolve('.github/workflows/ci.yml'), 'utf8');
  assert.match(ci, /fetch-depth: 0/);
  assert.match(ci, /BASE: origin\/\$\{\{ github\.base_ref \}\}/);
  assert.match(ci, /check-version-bump\.sh "\$BASE"/);
  assert.match(ci, /github\.event_name == 'pull_request'/);
  const pub = readFileSync(resolve('.github/workflows/publish.yml'), 'utf8');
  assert.match(pub, /needs: \[build, publish\]/);
  assert.match(pub, /verify-published\.sh/);
});
