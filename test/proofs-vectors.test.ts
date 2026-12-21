// The TypeScript of the motion rules' time lines and gradual-change steps gives the same answers as the Lean models
// that are proved correct in proofs/rules/RulesProofs.lean, on the grid in test/vectors/rules-lean.txt (printed by
// proofs/rules/Vectors.lean; proofs/check.sh checks the file still comes from the proofs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { capStep, clampLevel } from '../src/rules/curve.js';
import { blockOver, dueStep, firstFit, mayTurnOff, offStep, onStep, type Mode, type Origin } from '../src/rules/decide.js';
import { clockActive, lineDay } from '../src/rules/windows.js';

const MODES: Mode[] = ['auto', 'vacancy', 'onOnly'];
const ORIGINS: Origin[] = ['rule', 'manual', null];
const ON = (n: number): boolean | null => (n === 2 ? null : n === 1);
const OFF_STEPS = ['none', 'undim', 'offAfterDim', 'due'];
const ON_STEPS = ['go', 'vacancy', 'alreadyOn', 'unknown', 'blocked', 'busy', 'retry'];

const lines = readFileSync(new URL('./vectors/rules-lean.txt', import.meta.url), 'utf8').trim().split('\n');

test('proofs: the TypeScript matches the proved Lean models on every vector', () => {
  const kinds = new Map<string, number>();
  const wrong: string[] = [];
  for (const line of lines) {
    const [kind, ...rest] = line.split(' ');
    const n = rest.map(Number);
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    let got: number;
    if (kind === 'clock') got = clockActive(n[0], n[1], n[2]) ? 1 : 0;
    else if (kind === 'clockday') got = lineDay({ kind: 'clock', from: n[0], to: n[1] }, n[2], n[3], null);
    else if (kind === 'sunday') got = lineDay({ kind: 'sun' }, n[1], n[2], n[0] === 1);
    else if (kind === 'cap') got = capStep(n[0], n[1], n[2]);
    else if (kind === 'clamp') got = clampLevel(n[0]);
    else if (kind === 'off')
      got = OFF_STEPS.indexOf(
        offStep({
          on: ON(n[0]),
          busy: n[1] === 1,
          now: 1000,
          retryAt: n[2],
          mode: MODES[n[3]],
          origin: ORIGINS[n[4]],
          offAfterManual: n[5] === 1,
          lastMotion: n[6],
          onSince: n[7],
          hold: 100,
          dimmedAt: n[8] < 0 ? null : n[8],
          dimMs: 50,
        }),
      );
    else if (kind === 'mayoff') got = mayTurnOff(MODES[n[0]], ORIGINS[n[1]], n[2] === 1) ? 1 : 0;
    else if (kind === 'due') got = dueStep(n[0] < 0 ? undefined : n[0], n[1] < 0 ? null : n[1]) === 'dim' ? 1 : 0;
    else if (kind === 'block') got = blockOver(n[0] < 0 ? null : n[0], n[1], n[2], 300, 1100) ? 1 : 0;
    else if (kind === 'on') got = ON_STEPS.indexOf(onStep({ mode: MODES[n[0]], on: ON(n[1]), blocked: n[2] === 1, busy: n[3] === 1, now: 1000, retryAt: n[4] }));
    else if (kind === 'first') {
      const ls = Array.from({ length: n[0] }, (_, i) => ({ i, fits: Math.floor(n[1] / 2 ** i) % 2 === 1 }));
      got = firstFit(ls, (l) => l.fits)?.i ?? -1;
    }
    else {
      wrong.push(`unknown line: ${line}`);
      continue;
    }
    if (got !== n.at(-1)) wrong.push(`${line} (TypeScript: ${got})`);
  }
  assert.deepEqual(wrong, []);
  for (const kind of ['clock', 'clockday', 'sunday', 'cap', 'off', 'on', 'first']) assert.ok((kinds.get(kind) ?? 0) > 20, `vectors for ${kind}`);
  for (const kind of ['clamp', 'mayoff', 'due', 'block']) assert.ok((kinds.get(kind) ?? 0) > 5, `vectors for ${kind}`);
});

test('proofs: without a largest step, a step goes straight to the wanted level', () => {
  for (const [have, want] of [[1, 100], [100, 1], [50, 50]]) assert.equal(capStep(have, want, undefined), want);
});
