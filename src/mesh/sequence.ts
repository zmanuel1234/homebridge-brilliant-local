// The plugin's mesh sequence number. Switches drop any message whose sequence number isn't
// higher than the last one they saw from the same source address (replay protection), so a
// number must never be reused, even after a crash or a power cut.
//
// Numbers are reserved in blocks: the end of the block is written to disk *before* any number
// in it is used, and a restart continues from the saved end. A crash wastes the rest of a block
// (harmless: 2^24 numbers last about 9 years at the default poll rate, longer with fewer reads) but never reuses one.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

export const MAX_SEQ = 0xffffff;

export class SequenceExhaustedError extends Error {
  constructor() {
    super('the mesh sequence number is used up; the mesh needs an IV index update (not supported)');
  }
}

export interface SequenceSource {
  /** Reserves `count` consecutive numbers and returns the first. */
  take(count?: number): number;
}

export class SequenceStore implements SequenceSource {
  private next: number;
  private reservedUpTo: number;

  constructor(
    private readonly file: string,
    private readonly blockSize = 256,
  ) {
    let saved = 0;
    try {
      const data = JSON.parse(readFileSync(file, 'utf8')) as { reservedUpTo?: unknown };
      if (Number.isInteger(data.reservedUpTo) && (data.reservedUpTo as number) >= 0) saved = data.reservedUpTo as number;
      else throw new Error(`${file} has no valid reservedUpTo`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    // Start after everything that might have been used before.
    this.next = saved + 1;
    this.reservedUpTo = saved;
  }

  take(count = 1): number {
    if (this.next + count - 1 > MAX_SEQ) throw new SequenceExhaustedError();
    if (this.next + count - 1 > this.reservedUpTo) {
      // Only count the block as reserved once it is on disk: a failed save must not let
      // numbers go out that a restart would reuse (the panels reject replays).
      const wanted = Math.min(MAX_SEQ, this.next + count - 1 + this.blockSize);
      this.save(wanted);
      this.reservedUpTo = wanted;
    }
    const first = this.next;
    this.next += count;
    return first;
  }

  private save(reservedUpTo: number): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeSync(fd, `${JSON.stringify({ reservedUpTo })}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.file);
  }
}
