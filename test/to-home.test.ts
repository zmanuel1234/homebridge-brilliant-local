// What the plugin tells Home: only changes, and dimming smoothed to a few updates a second.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ToHome } from '../src/toHome.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('to Home: only changes are sent; after a failure (Home shown an error) the next report always is', () => {
  const sent: boolean[] = [];
  const on = new ToHome<boolean>((v) => sent.push(v), 0);
  on.set(true);
  on.set(true);
  on.set(false);
  on.set(false);
  assert.deepEqual(sent, [true, false]);
  on.forget(); // a command failed: Home's value isn't the last one sent any more
  on.set(false);
  assert.deepEqual(sent, [true, false, false], 'the unchanged value goes to Home again');
});

test('to Home: a burst of dimming reports becomes a few updates, ending on the final value', async () => {
  const sent: number[] = [];
  const level = new ToHome<number>((v) => sent.push(v), 50);
  for (let v = 10; v <= 100; v += 1) {
    level.set(v);
    await sleep(2);
  }
  await sleep(80);
  assert.ok(sent.length >= 2 && sent.length < 20, `${sent.length} updates for 91 reports`);
  assert.equal(sent.at(-1), 100, 'the final value always arrives');
  assert.equal(sent[0], 10, 'the first change goes at once');
  level.stop();
});
