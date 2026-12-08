import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SequenceStore } from '../src/mesh/sequence.js';

test('a failed save does not hand out numbers a restart could reuse', () => {
  const dir = mkdtempSync(join(tmpdir(), 'seq-'));
  try {
    const file = join(dir, 'seq.json');
    const store = new SequenceStore(file, 4);
    assert.equal(store.take(), 1);
    // Make the save fail: the .tmp path becomes a directory.
    mkdirSync(`${file}.tmp`);
    let last = 1;
    assert.throws(() => { for (let i = 0; i < 10; i++) last = store.take(); });
    rmSync(`${file}.tmp`, { recursive: true });
    const again = new SequenceStore(file, 4);
    assert.ok(again.take() > last, 'a restart starts after every number that was handed out');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
