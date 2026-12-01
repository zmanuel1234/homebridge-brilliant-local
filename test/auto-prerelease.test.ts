// The script that releases a beta after a merge to main: only a "-beta.N" version without a release
// yet gets one, and only with a CHANGELOG section; the stand-in gh records what it was asked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const script = resolve('.github/scripts/auto-prerelease.sh');

function run(version: string, changelog: string, releaseExists = false) {
  const dir = mkdtempSync(join(tmpdir(), 'autorelease-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version }));
  writeFileSync(join(dir, 'CHANGELOG.md'), changelog);
  const log = join(dir, 'gh.log');
  const bin = join(dir, 'bin');
  spawnSync('mkdir', ['-p', bin]);
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash\necho "$@" >> "${log}"\nif [ "$1 $2" = "release view" ]; then exit ${releaseExists ? 0 : 1}; fi\nexit 0\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  const r = spawnSync('bash', [script], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: 'o/r', GITHUB_SHA: 'abc123' } });
  let calls: string[] = [];
  try {
    calls = readFileSync(log, 'utf8').trim().split('\n');
  } catch {
    // gh was never called
  }
  return { status: r.status, out: r.stdout + r.stderr, calls };
}

test('auto release: a new beta with a CHANGELOG section gets a pre-release on the merged commit, then the publish is started', () => {
  const r = run('1.2.3-beta.4', '# Changelog\n\n## 1.2.3-beta.4 - 2026-12-01\n\n- a thing\n');
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.calls, [
    'release view v1.2.3-beta.4 --repo o/r',
    'release create v1.2.3-beta.4 --repo o/r --target abc123 --title v1.2.3-beta.4 --prerelease --notes ',
    'workflow run publish.yml --repo o/r -f tag=v1.2.3-beta.4',
  ]);
});

test('auto release: a stable version, another pre-release name, or a dev version is left to the maintainer', () => {
  for (const v of ['1.0.0', '1.0.0-rc.1', '1.2.3-dev-1', '0.2.0-beta']) {
    const r = run(v, `## ${v} - d\n`);
    assert.equal(r.status, 0, `${v}: ${r.out}`);
    assert.deepEqual(r.calls, [], v);
    assert.match(r.out, /not a beta/);
  }
});

test('auto release: a release that already exists is not made again', () => {
  const r = run('1.2.3-beta.4', '## 1.2.3-beta.4 - d\n', true);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.calls, ['release view v1.2.3-beta.4 --repo o/r']);
});

test('auto release: no CHANGELOG section means no release and a failed run', () => {
  const r = run('1.2.3-beta.4', '## 1.2.3-beta.3 - d\n\n## 1.2.3-beta.40 - d\n');
  assert.equal(r.status, 1);
  assert.match(r.out, /no "## 1.2.3-beta.4" section/);
  assert.deepEqual(r.calls, ['release view v1.2.3-beta.4 --repo o/r'], 'beta.40 is not beta.4');
});
