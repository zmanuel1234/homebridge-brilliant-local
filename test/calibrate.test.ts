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
  // A panel's level comes only when it changes: at rest it is weighed by how long each level held (35 for 15 s before
  // the lead-in to the first motion, 9 for 13 s between the two events), not counted per row.
  assert.match(run.stdout, /at rest \(over 28 s, each level weighed by how long it held\): at 0 for 0%, typical 35, above its threshold for no motion \(20\) for 54%, highest 35 \(25 below the threshold for motion\)/);
  assert.match(run.stdout, /near misses \(rose above 20 at rest, no motion\): 1, highest first: 11-30 15:20:00 35/);
  assert.match(run.stdout, /level when it reported motion: lowest 60, typical 60, highest 60; when it cleared: lowest 25, typical 25, highest 25/);
  assert.match(run.stdout, /levels \[89, 57, 9\] {2}at motion 60, at cleared 25/);
  assert.doesNotMatch(run.stdout, /resting level \(/, 'not the switches\' per-row resting level');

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
  assert.match(goneRun.stdout, /at rest \(over 15 min, each level weighed by how long it held\): at 0 for 0%, typical 12, above its threshold for no motion \(20\) for 0%, highest 30 \(30 below the threshold for motion\)/,
    'the 80 from the event that never ended does not hold on into rest');
  assert.match(goneRun.stdout, /near misses \(rose above 20 at rest, no motion\): 1, highest first: 11-30 16:45:00 30/);
});

test('calibrate: a threshold line only when they change, for a switch (its limits rows) and a panel (its rows)', { skip: have ? false : `${PYTHON} isn't available` }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'calibrate-'));
  const file = join(dir, 'sensor-levels.csv');
  const rows = [HEADER];
  for (let h = 10; h < 16; h++) rows.push(`${T(`${h}:00:00.000`)},Hall,52,limits,,20,${h < 13 ? 71 : 95},-80,${h === 10 ? 'start' : 'hourly'}`);
  rows.push(`${T('16:00:00.000')},Hall,52,limits,,20,71,-80,changed`);
  for (const [t, lo, hi] of [['10:00:00', 20, 60], ['11:00:00', 20, 60], ['12:00:00', 25, 65], ['13:00:00', 25, 65]]) rows.push(`${T(`${t}.000`)},Panel Motion,panel,level,0,${lo},${hi},,pushed`);
  writeFileSync(file, rows.join('\n') + '\n');
  const out = spawnSync(PYTHON, ['-I', script, 'report', '--file', file, '--last', '48'], { encoding: 'utf8' }).stdout;
  assert.equal(out.match(/thresholds [^\n]*/g)?.join('|'),
    'thresholds 20 / 71 (no motion / motion) from 11-30 10:00|thresholds 20 / 95 (no motion / motion) from 11-30 13:00|thresholds 20 / 71 (no motion / motion) from 11-30 16:00|' +
    'thresholds 20 / 60 (no motion / motion)|thresholds 25 / 65 (no motion / motion) from 11-30 12:00');
});

test('calibrate: --group finds the events no other sensor in the same place saw, and the ones a sensor missed', { skip: have ? false : `${PYTHON} isn't available` }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'calibrate-'));
  const file = join(dir, 'sensor-levels.csv');
  const rows = [HEADER];
  const at = (s: number) => T(new Date(Date.UTC(2026, 0, 1, 10, 0, 0) + s * 1000).toISOString().slice(11, 23));
  const ev = (s: number, name: string, addr: string, len: number, peak: number) => {
    rows.push(`${at(s)},${name},${addr},motion,,20,95,-70,`, `${at(s + 1)},${name},${addr},level,${peak},20,95,-70,motion`, `${at(s + len)},${name},${addr},cleared,,20,95,-70,`);
  };
  // Downstairs: three switches and a panel. Five walks seen by all; in two of them C saw nothing; A alone once (a false trigger).
  for (let k = 0; k < 5; k++) {
    const s = 600 + k * 300;
    ev(s, 'Stair A', '31', 20, 200);
    ev(s + 0.5, 'Stair B', '32', 20, 180);
    if (k !== 1 && k !== 3) ev(s + 1, 'Corridor C', '33', 20, 150);
    rows.push(`${at(s + 2)},Living Room Panel Motion,panel,motion,70,20,60,,`, `${at(s + 14)},Living Room Panel Motion,panel,cleared,15,20,60,,`);
  }
  ev(100, 'Stair A', '31', 8, 60);
  // Upstairs: two switches. U1 is still in motion when U2 fires again 40 s later: not alone. U1 alone once at night.
  ev(3000, 'Up One', '41', 110, 255);
  ev(3000.8, 'Up Two', '42', 15, 180);
  ev(3040, 'Up Two', '42', 15, 150);
  ev(4000, 'Up One', '41', 98, 80);
  rows.sort();
  writeFileSync(file, [HEADER, ...rows.filter((r) => r !== HEADER)].join('\n') + '\n');
  const run = spawnSync(PYTHON, ['-I', script, 'report', '--file', file, '--last', '48', '--switch', 'Stair A',
    '--group', 'stair a, stair b,Corridor,Living Room Panel', '--group', 'Up One,Up Two'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const out = run.stdout;
  assert.match(out, /Group: Stair A, Stair B, Corridor C, Living Room Panel Motion\n {2}moments with motion: 6 \(events overlapping in time, or within 10 s, are one moment\)\n {2}sensors that saw each: 4 in 3, 3 in 2, 1 in 1/);
  assert.match(out, /Stair A: 6 event\(s\), 1 alone, missed 0 the others saw\n {4}alone at \S+ 10:01:40 {2}lasted 8 s {2}peak 60/);
  assert.match(out, /Corridor C: 3 event\(s\), 0 alone, missed 2 the others saw/); // in the log from 10:10, but it skipped no moment
  assert.match(out, /Living Room Panel Motion: 5 event\(s\), 0 alone, missed 0 the others saw/);
  assert.match(out, /Group: Up One, Up Two\n {2}moments with motion: 2 \(events overlapping in time, or within 10 s, are one moment\)/);
  assert.match(out, /Up One: 2 event\(s\), 1 alone\n {4}alone at \S+ 11:06:40 {2}lasted 98 s {2}peak 80\n {2}Up Two: 2 event\(s\), 0 alone\n/);
  assert.match(out, /With two sensors, an event on one alone is either a false trigger on it or one the other missed/);
  assert.doesNotMatch(out, /\nUp One\n/, '--switch still limits the per-sensor sections; groups are reported whatever it says');
  // A name that matches nothing, or more than one sensor, stops before anything is printed.
  for (const [g, why] of [['Stair A,Nowhere', /no sensor in the log has "Nowhere" in its name/], ['Stair,Corridor', /"Stair" matches more than one sensor: Stair A, Stair B/]] as const) {
    const bad = spawnSync(PYTHON, ['-I', script, 'report', '--file', file, '--group', g], { encoding: 'utf8' });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, why);
    assert.equal(bad.stdout, '');
  }
  assert.notEqual(spawnSync(PYTHON, ['-I', script, 'report', '--file', file, '--group', 'Stair A,Stair B', '--within', '0'], { encoding: 'utf8' }).status, 0);
  // --events 0 lists no events, alone ones included (the counts stay).
  const quiet = spawnSync(PYTHON, ['-I', script, 'report', '--file', file, '--events', '0', '--group', 'Up One,Up Two'], { encoding: 'utf8' }).stdout;
  assert.match(quiet, /Up One: 2 event\(s\), 1 alone\n/);
  assert.doesNotMatch(quiet, /alone at/);
});

test('calibrate: --group is the same both ways round: a long event and one that starts during it saw each other', { skip: have ? false : `${PYTHON} isn't available` }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'calibrate-'));
  const file = join(dir, 'sensor-levels.csv');
  writeFileSync(file, [HEADER,
    `${T('10:00:00.000')},A,1,motion,,20,95,-70,`, `${T('10:01:00.000')},A,1,cleared,,20,95,-70,`,
    `${T('10:00:30.000')},B,2,motion,,20,95,-70,`, `${T('10:00:35.000')},B,2,cleared,,20,95,-70,`,
    // B twice within one moment of C's: both B events count, neither alone
    `${T('11:00:00.000')},C,3,motion,,20,95,-70,`, `${T('11:00:20.000')},C,3,cleared,,20,95,-70,`,
    `${T('11:00:02.000')},B,2,motion,,20,95,-70,`, `${T('11:00:04.000')},B,2,cleared,,20,95,-70,`,
    `${T('11:00:12.000')},B,2,motion,,20,95,-70,`, `${T('11:00:14.000')},B,2,cleared,,20,95,-70,`,
  ].join('\n') + '\n');
  const out = spawnSync(PYTHON, ['-I', script, 'report', '--file', file, '--group', 'A,B', '--group', 'B,C'], { encoding: 'utf8' }).stdout;
  assert.match(out, /Group: A, B\n {2}moments with motion: 2 [^\n]*\n {2}sensors that saw each: 2 in 1, 1 in 1\n {2}A: 1 event\(s\), 0 alone\n {2}B: 3 event\(s\), 2 alone/);
  assert.match(out, /Group: B, C\n {2}moments with motion: 2 [^\n]*\n[^\n]*\n {2}B: 3 event\(s\), 1 alone\n/);
});

test("calibrate: a panel's level past its threshold for motion at rest with no motion is flagged, and a gap in the log is not counted as rest", { skip: have ? false : `${PYTHON} isn't available` }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'calibrate-'));
  const file = join(dir, 'sensor-levels.csv');
  const P = 'Living Room Panel Motion';
  writeFileSync(file, [HEADER,
    `${T('10:00:00.000')},${P},panel,level,0,20,60,,pushed`,
    `${T('10:10:00.000')},${P},panel,level,70,20,60,,pushed`, // past 60, and no motion follows
    `${T('10:10:04.000')},${P},panel,level,0,20,60,,pushed`,
    `${T('10:20:00.000')},Hall,52,level,10,20,95,-70,rest`,
    // nothing at all logged from 10:20 to 14:00: the plugin was off
    `${T('14:00:00.000')},Hall,52,level,10,20,95,-70,rest`,
    `${T('14:10:00.000')},${P},panel,level,30,20,60,,pushed`,
    `${T('14:20:00.000')},Hall,52,level,10,20,95,-70,rest`,
  ].join('\n') + '\n');
  const out = spawnSync(PYTHON, ['-I', script, 'report', '--file', file, '--last', '48'], { encoding: 'utf8' }).stdout;
  assert.match(out, /near misses \(rose above 20 at rest, no motion\): 2, highest first: 11-30 10:10:00 70!, 11-30 14:10:00 30\n {4}! 1 went past the threshold for motion \(60\) without the panel reporting motion/);
  // 10:00-10:20 and 14:00-14:20 count (40 min), the 3 h 40 min with no log at all does not.
  assert.match(out, /at rest \(over 40 min, each level weighed by how long it held\): at 0 for 75%, typical 0, above its threshold for no motion \(20\) for 25%, highest 70 \(at or above the threshold for motion\)/);
});

test("calibrate: a panel's 'stopped' row ends its level, and a sensor is not counted as missing moments from before it was logged", { skip: have ? false : `${PYTHON} isn't available` }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'calibrate-'));
  const file = join(dir, 'sensor-levels.csv');
  const P = 'Living Room Panel Motion';
  const rows = [HEADER];
  const sw = (t: string, name: string, addr: string, ev: string) => rows.push(`${T(t)},${name},${addr},${ev},,20,95,-70,`);
  // Three switches see five walks from 09:00; the panel is only logged from 11:00.
  for (const h of ['09', '10', '11', '12', '13']) for (const [n, a] of [['A', '1'], ['B', '2'], ['C', '3']]) { sw(`${h}:00:00.000`, n, a, 'motion'); sw(`${h}:00:10.000`, n, a, 'cleared'); }
  // Connected (and so logged) from 10:30, though its first motion is at 11:00: 10:00 is before, 12:00 after.
  rows.push(`${T('10:30:00.000')},${P},panel,level,,20,60,,connected`);
  rows.push(`${T('11:00:00.500')},${P},panel,motion,,20,60,,`, `${T('11:00:09.000')},${P},panel,cleared,,20,60,,`);
  rows.push(`${T('11:30:00.000')},${P},panel,level,30,20,60,,pushed`, `${T('11:35:00.000')},${P},panel,level,,20,60,,stopped`);
  rows.push(`${T('13:00:01.000')},${P},panel,motion,,20,60,,`, `${T('13:00:09.000')},${P},panel,cleared,,20,60,,`);
  rows.push(`${T('14:00:00.000')},A,1,level,10,20,95,-70,rest`);
  writeFileSync(file, [HEADER, ...rows.slice(1).sort()].join('\n') + '\n');
  const out = spawnSync(PYTHON, ['-I', script, 'report', '--file', file, '--last', '48', '--group', 'A,B,C,Living Room Panel'], { encoding: 'utf8' }).stdout;
  // 30 held from 11:30 until the stop at 11:35: five minutes, not until the end of the log at 14:00.
  assert.match(out, /at rest \(over 5 min, each level weighed by how long it held\): at 0 for 0%, typical 30/);
  // 12:00 is the only moment after it was logged that it missed; 09:00 and 10:00 are before (its "connected" row, not its first motion, says from when).
  assert.match(out, /Living Room Panel Motion: 2 event\(s\), 0 alone \(in the log only from 11-30 10:30: [0-9]+ earlier moment\(s\) not counted as missed\), missed 1 the others saw/);
  assert.match(out, /no levels came during these events \(its Motion level reporting was off then\)/);
});

test("calibrate: a panel connected before the report's window is counted from its start, so a quiet morning still shows its misses", { skip: have ? false : `${PYTHON} isn't available` }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'calibrate-'));
  const file = join(dir, 'sensor-levels.csv');
  const P = 'Living Room Panel Motion';
  const rows = [`2026-11-28T08:00:00.000-05:00,${P},panel,level,,20,60,,connected`]; // two days before: outside --last 24
  for (const h of ['09', '10', '13']) for (const [n, a] of [['A', '1'], ['B', '2'], ['C', '3']]) rows.push(`${T(`${h}:00:00.000`)},${n},${a},motion,,20,95,-70,`, `${T(`${h}:00:10.000`)},${n},${a},cleared,,20,95,-70,`);
  rows.push(`${T('13:00:01.000')},${P},panel,motion,,20,60,,`, `${T('13:00:09.000')},${P},panel,cleared,,20,60,,`);
  writeFileSync(file, [HEADER, ...rows.sort()].join('\n') + '\n');
  const out = spawnSync(PYTHON, ['-I', script, 'report', '--file', file, '--last', '24', '--group', 'A,B,C,Living Room Panel'], { encoding: 'utf8' }).stdout;
  assert.match(out, /Living Room Panel Motion: 1 event\(s\), 0 alone, missed 2 the others saw/, 'connected long before: 09:00 and 10:00 are its misses');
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

test('calibrate: a motion input (a Ring sensor) in a group: matched with its wider slack, its delay after the switches, its lone event', { skip: have ? false : `${PYTHON} isn't available` }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'calibrate-'));
  const file = join(dir, 'sensor-levels.csv');
  const lines = [HEADER, `${T('09:59:00.000')},Ring,input,level,,,,,connected`];
  ['10:00', '10:20', '10:40'].forEach((m, i) => {
    lines.push(`${T(`${m}:00.000`)},A,1,motion,,20,95,-70,`, `${T(`${m}:05.000`)},A,1,cleared,,20,95,-70,`);
    lines.push(`${T(`${m}:01.000`)},B,2,motion,,20,95,-70,`, `${T(`${m}:06.000`)},B,2,cleared,,20,95,-70,`);
    // 20, 22 and 24 s after A: 14 to 18 s after the switches cleared, so joined only with the wider slack
    lines.push(`${T(`${m}:${20 + i * 2}.000`)},Ring,input,motion,,,,,socket`);
  });
  lines.push(`${T('10:20:50.000')},Ring,input,cleared,,,,,socket`);
  lines.push(`${T('11:00:00.000')},Ring,input,motion,,,,,socket`);
  writeFileSync(file, lines.join('\n') + '\n');
  const run = spawnSync(PYTHON, ['-I', script, 'report', '--file', file, '--group', 'A,B,Ring', '--input-within', '30'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const out = run.stdout;
  assert.match(spawnSync(PYTHON, ['-I', script, 'report', '--file', file, '--group', 'A,B,Ring'], { encoding: 'utf8' }).stdout, /15 s for a motion input/, 'the default slack for an input');
  assert.match(out, /\nRing\n {2}a motion input[^\n]*\n {2}motion events: 4 \(came by socket\)\n {2}lasted \(from motion to its end, 1 of 4 events\): shortest 28 s/);
  assert.match(out, /one motion message/);
  assert.match(out, /30 s for a motion input/);
  assert.match(out, /A: 3 event\(s\), 0 alone, missed 0 the others saw/);
  assert.match(out, /B: 3 event\(s\), 0 alone, missed 0/, 'no note about B being logged late: it missed nothing before');
  assert.match(out, /Ring: 4 event\(s\), 1 alone, missed 0/);
  assert.match(out, /Ring came 21 s after the nearest start of another sensor, typically \(from 19 to 23 s, 3 event\(s\)\)/);
  // with the switches' slack only, the Ring events fall apart from the switches
  const narrow = spawnSync(PYTHON, ['-I', script, 'report', '--file', file, '--group', 'A,B,Ring', '--input-within', '2'], { encoding: 'utf8' }).stdout;
  assert.match(narrow, /Ring: 4 event\(s\), 4 alone/);
});

test("calibrate: an event whose end was lost doesn't stretch to the next motion", { skip: have ? false : `${PYTHON} isn't available` }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'calibrate-'));
  const file = join(dir, 'sensor-levels.csv');
  writeFileSync(file, [HEADER,
    `${T('10:00:00.000')},A,1,motion,,20,95,-70,`,
    `${T('10:30:00.000')},A,1,motion,,20,95,-70,`, `${T('10:30:05.000')},A,1,cleared,,20,95,-70,`,
    `${T('10:10:00.000')},B,2,motion,,20,95,-70,`, `${T('10:10:04.000')},B,2,cleared,,20,95,-70,`,
  ].join('\n') + '\n');
  const out = spawnSync(PYTHON, ['-I', script, 'report', '--file', file, '--group', 'A,B'], { encoding: 'utf8' }).stdout;
  // before, A's first event ran to 10:30 and B's 10:10 event was counted as seen by A
  assert.match(out, /A: 2 event\(s\), 2 alone/);
  assert.match(out, /B: 1 event\(s\), 1 alone/);
});

test("calibrate: a motion input's wide slack is only in front of its events: a switch's false trigger after it is still alone; lingering is not a delay", { skip: have ? false : `${PYTHON} isn't available` }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'calibrate-'));
  const file = join(dir, 'sensor-levels.csv');
  writeFileSync(file, [HEADER,
    `${T('10:00:10.000')},Ring,input,motion,,,,,socket`,
    `${T('10:00:45.000')},A,1,motion,,20,95,-70,`, `${T('10:00:47.000')},A,1,cleared,,20,95,-70,`,
    // someone lingering: A in motion for two minutes, Ring a minute in
    `${T('11:00:00.000')},A,1,motion,,20,95,-70,`, `${T('11:02:00.000')},A,1,cleared,,20,95,-70,`,
    `${T('11:01:00.000')},Ring,input,motion,,,,,socket`,
  ].join('\n') + '\n');
  const out = spawnSync(PYTHON, ['-I', script, 'report', '--file', file, '--group', 'A,Ring'], { encoding: 'utf8' }).stdout;
  assert.match(out, /A: 2 event\(s\), 1 alone/);
  assert.match(out, /Ring: 2 event\(s\), 1 alone/);
  assert.doesNotMatch(out, /came \d+ s after/, 'a minute into a long event is not a path delay');
});

test('calibrate timeline: each motion and end in the window, repeats and levels only when asked, in the log\'s own time', { skip: have ? false : `${PYTHON} isn't available` }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'calibrate-'));
  const file = join(dir, 'sensor-levels.csv');
  const at = (t: string, day = '20') => `2026-12-${day}T${t}-05:00`;
  writeFileSync(file, [HEADER,
    `${at('20:34:04.400', '19')},Yesterday Motion,9,motion,,20,95,-70,`, // the same time of day, the day before: not shown
    `${at('20:33:00.000')},Hall Motion,1,motion,,20,95,-70,`, // in motion before the window: its next motion is a repeat
    `${at('20:34:04.400')},Hall Motion,1,motion,,20,95,-70,`,
    `${at('20:34:05.700')},Hall Motion,1,level,133,20,95,-70,motion`,
    `${at('20:34:10.600')},Ring Stairs Motion,input,motion,,,,,socket`,
    `${at('20:34:11.100')},Hall Motion,1,cleared,,20,95,-70,`,
    `${at('20:34:14.100')},Hall Motion,1,cleared,,20,95,-70,`,
    `${at('20:34:20.000')},Hall Motion,1,level,12,20,95,-70,rest`,
    `${at('20:35:19.800')},Living Room Panel Motion,panel,motion,52,20,60,,`,
    `${at('20:50:00.000')},Hall Motion,1,motion,,20,95,-70,`,
  ].join('\n') + '\n');
  const run = (...a: string[]) => spawnSync(PYTHON, ['-I', script, 'timeline', '--file', file, ...a], { encoding: 'utf8' });
  const plain = run('--from', '20:34', '--to', '20:36');
  assert.equal(plain.status, 0, plain.stderr);
  // Hall was already in motion: its motion at 20:34:04 is a repeat, so its first line is its end; the second end is a repeat too.
  assert.deepEqual(plain.stdout.trim().split('\n').map((l) => l.replace(/\s+/g, ' ')), [
    '2026-12-20 20:34:00 to 20:36:00',
    '20:34:10.6 Ring Stairs motion (socket)',
    '20:34:11.1 Hall cleared',
    '20:35:19.8 Living Room Panel motion, level 52',
  ]);
  const all = run('--from', '20:34', '--to', '20:36', '--repeats', '--levels', '--rest', '--switch', 'hall').stdout;
  assert.match(all, /20:34:04\.4 +Hall +motion \(repeat\)/);
  assert.match(all, /20:34:05\.7 +Hall +level 133/);
  assert.match(all, /20:34:14\.1 +Hall +cleared \(repeat\)/);
  assert.match(all, /20:34:20\.0 +Hall +level 12 \(at rest\)/);
  assert.doesNotMatch(all, /Ring|Panel/, '--switch picks the sensors with that in their name');
  assert.match(run('--from', '20:34').stdout, /to 20:49:00\n/, '15 minutes by default');
  assert.match(run('--from', '20:34', '--date', '2026-12-19').stdout, /Yesterday/);
  assert.match(run('--from', '10:00', '--to', '10:05').stdout, /nothing in the log in that time/);
  assert.notEqual(run('--from', '20:34', '--to', '20:34').status, 0, 'an empty window');
  assert.match(run('--from', '23:00').stdout, /2026-12-19 23:00:00 .*the day before the newest row/);
  // after a gap in the log (or a restart), a motion is a new one, not a repeat of one from before the gap
  writeFileSync(file, [HEADER, `${at('19:00:00.000')},Hall Motion,1,motion,,20,95,-70,`, `${at('20:34:04.400')},Hall Motion,1,motion,,20,95,-70,`].join('\n') + '\n');
  assert.match(run('--from', '20:34').stdout, /20:34:04\.4 +Hall +motion\n/);
  for (const bad of [['--from', '25:00'], ['--from', '20:34', '--to', 'x'], ['--from', '20:34', '--switch', 'Nowhere'], ['--from', '20:34', '--date', '12/20']]) {
    const r = run(...bad);
    assert.notEqual(r.status, 0, bad.join(' '));
  }
});
