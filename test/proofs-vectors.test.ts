// The TypeScript of the motion rules' time lines and gradual-change steps gives the same answers as the Lean models
// that are proved correct in proofs/rules/RulesProofs.lean, on the grid in test/vectors/rules-lean.txt (printed by
// proofs/rules/Vectors.lean; proofs/check.sh checks the file still comes from the proofs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { capStep } from '../src/rules/curve.js';
import { clockActive, lineDay } from '../src/rules/windows.js';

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
    else {
      wrong.push(`unknown line: ${line}`);
      continue;
    }
    if (got !== n.at(-1)) wrong.push(`${line} (TypeScript: ${got})`);
  }
  assert.deepEqual(wrong, []);
  for (const kind of ['clock', 'clockday', 'sunday', 'cap']) assert.ok((kinds.get(kind) ?? 0) > 20, `vectors for ${kind}`);
});

test('proofs: without a largest step, a step goes straight to the wanted level', () => {
  for (const [have, want] of [[1, 100], [100, 1], [50, 50]]) assert.equal(capStep(have, want, undefined), want);
});
