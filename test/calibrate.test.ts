// scripts/brilliant-calibrate.py: reads the plugin's sensor level log (the format src/sensorLog.ts writes).
// PYTHON picks the interpreter (python.yml runs these on Python 3.9, as on the Pi).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HEADER } from '../src/sensorLog.js';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const script = join(root, 'tools', 'brilliant-calibrate.py');
const PYTHON = process.env.PYTHON || 'python3';
const have = spawnSync(PYTHON, ['--version'], { encoding: 'utf8' }).status === 0;

const T = (s: string) => `2026-11-30T${s}-05:00`;
const LOG = [
  HEADER,
  `${T('10:00:00.000')},Hallway Bedroom,52,limits,,8,20,-80,start`,
  `${T('10:00:30.000')},Hallway Bedroom,52,level,2,8,20,-80,rest`,
  `${T('10:05:30.000')},Hallway Bedroom,52,level,4,8,20,-80,rest`,
  // a real walk-by: reads above the threshold for motion
  `${T('10:10:00.000')},Hallway Bedroom,52,motion,,8,20,-85,`,
  `${T('10:10:01.000')},Hallway Bedroom,52,level,12,8,20,-80,motion`,
  `${T('10:10:02.000')},Hallway Bedroom,52,level,25,8,20,-80,motion`,
  `${T('10:10:06.000')},Hallway Bedroom,52,cleared,,8,20,-85,`,
  `${T('10:10:07.000')},Hallway Bedroom,52,level,5,8,20,-80,motion`,
  // motion reported, no reading got above the threshold for motion
  `${T('10:20:00.000')},Hallway Bedroom,52,motion,,8,20,-85,`,
  `${T('10:20:01.000')},Hallway Bedroom,52,level,3,8,20,-80,motion`,
  `${T('10:20:02.000')},Hallway Bedroom,52,level,6,8,20,-80,motion`,
  `${T('10:20:04.000')},Hallway Bedroom,52,cleared,,8,20,-85,`,
  // the limits were changed in the app
  `${T('10:30:00.000')},Hallway Bedroom,52,limits,,10,25,-80,changed`,
  `${T('10:30:05.000')},"Hall, ""Entrance""",53,level,1,,,-80,rest`,
].join('\n');

test('calibrate: events, resting level, thresholds and the events never read above the threshold for motion', { skip: have ? false : `${PYTHON} isn't available` }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'calibrate-'));
  const file = join(dir, 'sensor-levels.csv');
  writeFileSync(file, `${LOG}\n`);
  const run = spawnSync(PYTHON, ['-I', script, 'report', '--file', file, '--last', '48'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const out = run.stdout;
  assert.match(out, /Hallway Bedroom\n/);
  assert.match(out, /thresholds 8 \/ 20 \(no motion \/ motion\) from 11-30 10:00/);
  assert.match(out, /thresholds 10 \/ 25 \(no motion \/ motion\) from 11-30 10:30/);
  assert.match(out, /resting level \(2 readings\): lowest 2, typical 3, highest 4; the highest came \d+ below the threshold for motion/);
  assert.match(out, /motion events: 2/);
  assert.match(out, /highest level read in each event: lowest 6, typical 15\.5, highest 25 \(2 of 2 events were read\)/);
  assert.match(out, /read above the threshold for motion in 1, never in 1/);
  assert.match(out, /10:20:00 {2}lasted 4 s {2}peak 6 {2}levels \[3, 6\] {2}<- never read above the threshold for motion/);
  assert.match(out, /10:10:00 {2}lasted 6 s {2}peak 25 {2}levels \[12, 25, 5\]/);
  assert.match(out, /Hall, "Entrance"\n/);
  // A lost "cleared" doesn't join events hours apart, and a line cut short is skipped.
  const lost = join(dir, 'lost.csv');
  writeFileSync(lost, [HEADER, `${T('10:00:00.000')},A,1,limits,,8,20,-80,start`, `${T('10:00:00.500')},A,1,motion,,8,20,-85,`, `${T('10:00:01.000')},A,1,level,9,8,20,-80,motion`, `${T('14:00:00.000')},A,1,motion,,8,20,-85,`, `${T('14:00:01.000')},A,1,level,30,8,20,-80,motion`, '2026-11-30,A,1,mot'].join('\n') + '\n');
  const lostRun = spawnSync(PYTHON, ['-I', script, 'report', '--file', lost, '--last', '48'], { encoding: 'utf8' });
  assert.equal(lostRun.status, 0, lostRun.stderr);
  assert.match(lostRun.stdout, /motion events: 2/);
  assert.match(lostRun.stdout, /no end heard/);
  // A filter, and a missing file.
  assert.doesNotMatch(spawnSync(PYTHON, ['-I', script, 'report', '--file', file, '--switch', 'bedroom'], { encoding: 'utf8' }).stdout, /Entrance/);
  const missing = spawnSync(PYTHON, ['-I', script, 'report', '--file', join(dir, 'none.csv')], { encoding: 'utf8' });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /No rows/);
});

test("calibrate: a panel's own motion sensor is reported like a switch, from the levels it pushed", { skip: have ? false : `${PYTHON} isn't available` }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'calibrate-'));
  const file = join(dir, 'sensor-levels.csv');
  const P = 'Living Room Panel Motion';
  writeFileSync(file, [HEADER,
    `${T('15:20:00.000')},${P},panel,level,35,20,60,,pushed`, // a level between events is not an event's
    `${T('15:20:21.000')},${P},panel,motion,60,20,60,,`,
    `${T('15:20:21.600')},${P},panel,level,89,20,60,,pushed`,
    `${T('15:20:26.000')},${P},panel,level,57,20,60,,pushed`,
    `${T('15:20:35.000')},${P},panel,cleared,25,20,60,,`,
    `${T('15:20:35.600')},${P},panel,level,9,20,60,,pushed`,
    `${T('15:21:00.000')},${P},panel,motion,,20,60,,`,
    `${T('15:21:01.000')},${P},panel,level,40,20,60,,pushed`,
    `${T('15:21:04.000')},${P},panel,cleared,,20,60,,`,
  ].join('\n') + '\n');
  const run = spawnSync(PYTHON, ['-I', script, 'report', '--file', file, '--last', '48'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Living Room Panel Motion\n {2}thresholds 20 \/ 60/);
  assert.match(run.stdout, /motion events: 2/);
  assert.match(run.stdout, /read above the threshold for motion in 1, never in 1/);
  assert.match(run.stdout, /15:20:21 {2}lasted 14 s {2}peak 89 {2}levels \[89, 57, 9\]/);
  // Its levels outside events are its resting level (35 came 25 below "motion above").
  assert.match(run.stdout, /resting level \(1 readings\): lowest 35, typical 35, highest 35; the highest came 25 below the threshold for motion/);

  // The panel went away during motion (no "cleared"): its later pushed levels at rest don't join that event for ever.
  const gone = join(dir, 'gone.csv');
  writeFileSync(gone, [HEADER,
    `${T('16:00:00.000')},${P},panel,motion,,20,60,,`,
    `${T('16:00:01.000')},${P},panel,level,80,20,60,,pushed`,
    `${T('16:30:00.000')},${P},panel,level,12,20,60,,pushed`,
    `${T('16:45:00.000')},${P},panel,level,30,20,60,,pushed`,
  ].join('\n') + '\n');
  const goneRun = spawnSync(PYTHON, ['-I', script, 'report', '--file', gone, '--last', '48'], { encoding: 'utf8' });
  assert.equal(goneRun.status, 0, goneRun.stderr);
  assert.match(goneRun.stdout, /16:00:00 {2}no end heard {2}peak 80 {2}levels \[80\]/);
  assert.match(goneRun.stdout, /resting level \(2 readings\): lowest 12, typical 21, highest 30/);
});

test('calibrate: a log with NUL bytes in it (a write cut short by a power loss) is still read, the damaged line skipped', { skip: have ? false : `${PYTHON} isn't available` }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'calibrate-nul-'));
  const file = join(dir, 'sensor-levels.csv');
  const good = [HEADER, `${T('10:00:00.000')},A,1,limits,,8,20,-80,start`, `${T('10:00:00.500')},A,1,motion,,8,20,-85,`, `${T('10:00:01.000')},A,1,level,30,8,20,-80,motion`, `${T('10:00:04.000')},A,1,cleared,,8,20,-85,`];
  // A run of NULs on a line of its own, NULs inside a row, and a row cut short after them.
  writeFileSync(file, Buffer.concat([Buffer.from(`${good.join('\n')}\n`), Buffer.alloc(64), Buffer.from('\n'), Buffer.from(`${T('10:05:0`), Buffer.alloc(8), Buffer.from(`0.000')},A,1,level,3,8,20,-80,rest\n${T('10:05:30.000')},A,1,level,4,8,20,-80,rest\n`)]));
  const run = spawnSync(PYTHON, ['-I', script, 'report', '--file', file, '--last', '48'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /motion events: 1/);
  assert.match(run.stdout, /peak 30/);
});

test('calibrate: rows cut short after their time, a trailing Z, --events 0 and a negative --last', { skip: have ? false : `${PYTHON} isn't available` }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'calibrate-cut-'));
  const file = join(dir, 'sensor-levels.csv');
  const rows = [HEADER, `${T('10:00:00.000')},A,1,limits,,8,20,-80,start`, `${T('10:00:00.500')},A,1,motion,,8,20,-85,`, `${T('10:00:01.000')},A,1,level,30,8,20,-80,motion`, `${T('10:00:04.000')},A,1,cleared,,8,20,-85,`,
    '2026-11-30T15:00:00.000Z,A,1,level,3,8,20,-80,rest', // a UTC time written with Z (Python 3.9's fromisoformat refuses it)
    `${T('20:00:00.000')}`]; // a write cut right after the time
  writeFileSync(file, `${rows.join('\n')}\n`);
  const run = spawnSync(PYTHON, ['-I', script, 'report', '--file', file, '--last', '48'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /motion events: 1/);
  assert.match(run.stdout, /resting level \(1 readings\)/);
  const none = spawnSync(PYTHON, ['-I', script, 'report', '--file', file, '--last', '48', '--events', '0'], { encoding: 'utf8' });
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /last 0 event\(s\):\n$/);
  const negative = spawnSync(PYTHON, ['-I', script, 'report', '--file', file, '--last', '-1'], { encoding: 'utf8' });
  assert.notEqual(negative.status, 0);
  assert.match(negative.stderr, /--last must be more than 0/);
});
