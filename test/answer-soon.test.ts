// Home's answer within 2.5 s, whatever the radio is doing (HomeKit warns at 3 s).
import test from 'node:test';
import assert from 'node:assert/strict';

import { answerSoon } from '../src/answerSoon.js';

const later = (ms: number, error?: Error) => new Promise<void>((resolve, reject) => setTimeout(() => (error ? reject(error) : resolve()), ms));

test('answer soon: a quick result is the answer, success or failure', async () => {
  const late: unknown[] = [];
  await answerSoon(later(5), (e) => late.push(e), 100);
  await assert.rejects(answerSoon(later(5, new Error('no answer')), (e) => late.push(e), 100), /no answer/);
  assert.deepEqual(late, []);
});

test('answer soon: a slow command answers "done" in time, and a later failure is reported, not thrown', async () => {
  const late: unknown[] = [];
  const started = Date.now();
  await answerSoon(later(80, new Error('switch 31 didn\'t answer')), (e) => late.push(e), 20);
  assert.ok(Date.now() - started < 70, 'answered before the command finished');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(late.length, 1);
  assert.match((late[0] as Error).message, /didn't answer/);
});
