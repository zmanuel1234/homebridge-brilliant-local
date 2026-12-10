// Naming the survey stick's report from the saved address map.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { formatNamed, parseNames, parseSurvey, reliableNames, saveNames } from '../src/meshSurveyNames.js';
import type { AddressRow } from '../src/meshAddressMap.js';

const A = 'C1:23:45:67:89:01';
const B = 'C1:23:45:67:89:02';
const C = 'C1:23:45:67:89:03';

// What the stick logs (ESPHome adds a timestamp prefix; the dashboard may add colour codes).
const LOG = [
  '[18:12:28.081][I][mesh:278]: Brilliant mesh at Hallway shelf, last 5.0 min: 952 packets from 3 senders, strongest first:',
  `[18:12:28.085][I][mesh:283]:   ${A}  avg -81 dBm  best -77 dBm  240 packets (47.7/min)`,
  `\u001b[0;32m[18:12:28.090][I][mesh:283]:   ${C}  avg -90 dBm  best -86 dBm  50 packets (10.0/min)\u001b[0m`,
  '[18:12:28.149][W][component:446]: interval took a long time for an operation (60 ms), max is 50 ms',
  `[18:12:28.168][I][mesh:283]:   ${B}  avg -84 dBm  best -76 dBm  100 packets (20.0/min)`,
].join('\n');
const names = new Map([[A, 'Hall'], [B, 'Kitchen'], ['C1:23:45:67:89:04', 'Cellar']]);

test('the stick\'s lines are found among other log lines, with timestamps and colour codes', () => {
  const [b, ...rest] = parseSurvey(LOG);
  assert.equal(rest.length, 0);
  assert.equal(b?.spot, 'Hallway shelf');
  assert.equal(b?.minutes, 5);
  assert.deepEqual(b?.rows.map((r) => [r.addr, r.avg, r.best, r.packets]), [[A, -81, -77, 240], [C, -90, -86, 50], [B, -84, -76, 100]]);
});

test('two surveys in one paste stay apart; lines without a header make one survey', () => {
  const two = `${LOG}\n${LOG.replace('Hallway shelf', 'Cellar door')}`;
  assert.deepEqual(parseSurvey(two).map((b) => b.spot), ['Hallway shelf', 'Cellar door']);
  assert.equal(parseSurvey(`${A}  avg -81 dBm  best -77 dBm  240 packets`)[0]?.spot, null);
  assert.deepEqual(parseSurvey('nothing useful here\nat all'), []);
});

test('the report is printed with names, strongest first, with the switches that were not heard', () => {
  const text = formatNamed(parseSurvey(LOG), names);
  const lines = text.split('\n');
  assert.equal(lines[0], 'Hallway shelf, 5 min: 3 senders');
  assert.match(lines[1] ?? '', /-81 dBm .* 48\.0\/min .* Hall$/);
  assert.match(lines[2] ?? '', /-84 dBm .* Kitchen$/);
  assert.match(lines[3] ?? '', /-90 dBm .* not one of your switches \[C1:23:45:67:89:03\]$/);
  assert.match(lines[4] ?? '', /Heard 2 of 3 switches\. Not heard: Cellar\./);
});

test('only reliable names are kept, and later runs add to the file', () => {
  const row = (addr: string, name: string | null, share: number, direct: number): AddressRow => ({ addr, packets: 50, avgRssi: -70, decoded: direct, source: name ? 1 : null, share, direct, name, other: null });
  const found = reliableNames([row(A, 'Hall', 1, 20), row(B, 'Kitchen', 0.5, 20), row(C, 'Cellar', 1, 3), row('C1:23:45:67:89:05', null, 0, 0)]);
  assert.deepEqual([...found], [[A, 'Hall']]);
  const dir = mkdtempSync(join(tmpdir(), 'names-'));
  const file = join(dir, 'address-names.json');
  assert.deepEqual(saveNames(file, found), { total: 1, added: 1 });
  assert.deepEqual(saveNames(file, new Map([[B, 'Kitchen']])), { total: 2, added: 1 });
  assert.deepEqual(saveNames(file, new Map([[B, 'Kitchen']])), { total: 2, added: 0 });
  assert.equal(statSync(file).mode & 0o077, 0, 'readable by its owner only');
  assert.equal(parseNames(readFileSync(file, 'utf8')).get(B), 'Kitchen');
});

test('the names file is checked: bad JSON, no list, bad addresses and odd characters', () => {
  assert.throws(() => parseNames('{'), /not valid JSON/);
  assert.throws(() => parseNames('{"names": [1]}'), /no "names"/);
  const m = parseNames(JSON.stringify({ names: { [A.toLowerCase()]: 'Hall\u001b[31m', 'not-an-address': 'x', [B]: 7 } }));
  assert.deepEqual([...m], [[A, 'Hall\u001b[31m']]);
  assert.equal(formatNamed(parseSurvey(LOG), m).includes(String.fromCharCode(27)), false);
});

test('a renamed address replaces the old one, an unreadable file is never overwritten, nothing is left behind', () => {
  const dir = mkdtempSync(join(tmpdir(), 'names-save-'));
  const file = join(dir, 'address-names.json');
  saveNames(file, new Map([[A, 'Hall'], [B, 'Kitchen']]));
  assert.deepEqual(saveNames(file, new Map([[C, 'Hall']])), { total: 2, added: 1 });
  assert.deepEqual([...parseNames(readFileSync(file, 'utf8'))], [[B, 'Kitchen'], [C, 'Hall']]);
  assert.equal(formatNamed(parseSurvey(LOG), parseNames(readFileSync(file, 'utf8'))).split('\n').at(-1), '  Heard 2 of 2 switches.');
  writeFileSync(file, '{ broken');
  assert.throws(() => saveNames(file, new Map([[A, 'Hall']])), /exists but can't be read as names/);
  assert.equal(readFileSync(file, 'utf8'), '{ broken');
  assert.deepEqual(readdirSync(dir), ['address-names.json']);
  assert.throws(() => saveNames(join(dir, 'missing-folder', 'x.json'), new Map([[A, 'Hall']])));
});

test('a survey pasted without its header line starts a new survey at a repeated address, and a long line is cheap', () => {
  const rows = `${A}  avg -81 dBm  best -77 dBm  240 packets\n${B}  avg -84 dBm  best -76 dBm  100 packets\n`;
  assert.deepEqual(parseSurvey(rows + rows).map((b) => b.rows.length), [2, 2]);
  const t0 = Date.now();
  parseSurvey('Brilliant mesh at '.repeat(100_000));
  assert.ok(Date.now() - t0 < 2000);
});

test('the command prints the named report from piped text (as over SSH) and fails clearly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'names-cli-'));
  const file = join(dir, 'names.json');
  writeFileSync(file, JSON.stringify({ names: Object.fromEntries(names) }));
  const cli = new URL('../dist/meshSurveyNamesCli.js', import.meta.url).pathname;
  const ok = spawnSync('node', [cli, '--names', file], { input: LOG, encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Hall$/m);
  const none = spawnSync('node', [cli, '--names', join(dir, 'missing.json')], { input: LOG, encoding: 'utf8' });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /meshAddressMapCli\.js --save/);
  const empty = spawnSync('node', [cli, '--names', file], { input: 'nothing', encoding: 'utf8' });
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /no report lines found/);
});
