// The script that releases after a merge to main: only a stable or "-beta.N" version without a release
// yet gets one, and only with a CHANGELOG section; the stand-in gh records what it was asked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const script = resolve('.github/scripts/auto-release.sh');

function run(version: string, changelog: string, releaseExists = false, workflowFails = false, onNpm = true) {
  const dir = mkdtempSync(join(tmpdir(), 'autorelease-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version }));
  writeFileSync(join(dir, 'CHANGELOG.md'), changelog);
  const log = join(dir, 'gh.log');
  const bin = join(dir, 'bin');
  spawnSync('mkdir', ['-p', bin]);
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash\necho "$@" >> "${log}"\nif [ "$1 $2" = "release view" ]; then exit ${releaseExists ? 0 : 1}; fi\nif [ "$1 $2" = "workflow run" ]; then exit ${workflowFails ? 1 : 0}; fi\nexit 0\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  writeFileSync(join(bin, 'npm'), `#!/usr/bin/env bash\n${onNpm ? 'echo "$2"' : 'exit 0'}\n`);
  chmodSync(join(bin, 'npm'), 0o755);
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

test('auto release: a stable version gets a normal release (not a pre-release), then the publish is started', () => {
  const r = run('1.2.3', '# Changelog\n\n## 1.2.3 - 2026-12-01\n\n- a thing\n\n## 1.2.2 - d\n\n- older\n');
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.calls, [
    'release view v1.2.3 --repo o/r',
    'release create v1.2.3 --repo o/r --target abc123 --title v1.2.3 --notes ',
    'workflow run publish.yml --repo o/r -f tag=v1.2.3',
  ]);
});

test('auto release: another pre-release name, or a dev version, is left to the maintainer', () => {
  for (const v of ['1.0.0-rc.1', '1.2.3-dev-1', '0.2.0-beta', '1.0', '1.0.0+build']) {
    const r = run(v, `## ${v} - d\n`);
    assert.equal(r.status, 0, `${v}: ${r.out}`);
    assert.deepEqual(r.calls, [], v);
    assert.match(r.out, /neither a stable version nor a beta/);
  }
});

test('auto release: a stable version without a CHANGELOG section is not released, and the run fails', () => {
  const r = run('1.2.3', '## 1.2.2 - d\n\n- older\n');
  assert.equal(r.status, 1);
  assert.deepEqual(r.calls, ['release view v1.2.3 --repo o/r']);
});

test('auto release: a release that already exists is not made again', () => {
  const r = run('1.2.3-beta.4', '## 1.2.3-beta.4 - d\n', true);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.calls, ['release view v1.2.3-beta.4 --repo o/r']);
});

test('auto release: an existing release that npm does not have yet fails the run, so an unstarted publish is not mistaken for done', () => {
  const r = run('1.2.3', '## 1.2.3 - d\n\n- x\n', true, false, false);
  assert.equal(r.status, 1);
  assert.match(r.out, /npm has no x@1\.2\.3/);
});

test('auto release: no CHANGELOG section means no release and a failed run', () => {
  const r = run('1.2.3-beta.4', '## 1.2.3-beta.3 - d\n\n## 1.2.3-beta.40 - d\n');
  assert.equal(r.status, 1);
  assert.match(r.out, /no "## 1.2.3-beta.4" section/);
  assert.deepEqual(r.calls, ['release view v1.2.3-beta.4 --repo o/r'], 'beta.40 is not beta.4');
});

test('auto release: an empty CHANGELOG section, or a version that only matches with other characters for the dots, is not enough', () => {
  const empty = run('1.2.3-beta.4', '## 1.2.3-beta.4 - d\n\n## 1.2.3-beta.3 - d\n\n- earlier\n');
  assert.equal(empty.status, 1);
  assert.match(empty.out, /with text under it/);
  assert.deepEqual(empty.calls, ['release view v1.2.3-beta.4 --repo o/r']);
  const dots = run('1.2.3-beta.4', '## 1x2x3-beta.4 - d\n\n- other\n');
  assert.equal(dots.status, 1);
});

test('auto release: when the release was made but the publish could not be started, the run fails and says how to start it', () => {
  const r = run('1.2.3-beta.4', '## 1.2.3-beta.4 - d\n\n- a thing\n', false, true);
  assert.equal(r.status, 1);
  assert.match(r.out, /run publish.yml with tag=v1.2.3-beta.4/);
  const again = run('1.2.3-beta.4', '## 1.2.3-beta.4 - d\n\n- a thing\n', true, false, false);
  assert.match(again.out, /run publish.yml with tag=v1.2.3-beta.4/);
});

test('auto release: the workflow checks out the script it runs, and releases only from main', () => {
  const yml = readFileSync(resolve('.github/workflows/auto-release.yml'), 'utf8');
  // Non-cone sparse checkout: only the listed patterns exist in the work tree.
  for (const path of ['/package.json', '/CHANGELOG.md', '/.github/scripts/auto-release.sh']) assert.ok(yml.includes(`            ${path}\n`), path);
  assert.match(yml, /sparse-checkout-cone-mode: false/);
  assert.match(yml, /run: bash \.github\/scripts\/auto-release\.sh/);
  assert.match(yml, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(yml, /group: auto-release-\$\{\{ github\.sha \}\}/);
});
