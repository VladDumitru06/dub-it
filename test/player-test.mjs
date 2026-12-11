// The sync engine's pure helpers (public/scene-player.js). Run by test/api-test.mjs.
import assert from 'node:assert/strict';
import { median, DriftMeter, activeLines, voiceGates, RESYNC_MS, RESYNC_GAP_MS } from '../public/scene-player.js';

assert.equal(median([]), 0);
assert.equal(median([5]), 5);
assert.equal(median([30, -10, 20]), 20);
assert.equal(median([1, 2, 3, 10]), 2.5);

// Resync only on a steady gap: 3+ samples, median over 150 ms, and not again within 2 s.
{
  const d = new DriftMeter();
  d.add(400); d.add(400);
  assert.equal(d.due(10000), false, 'two samples are not enough');
  d.add(-20); d.add(10); d.add(5);
  assert.equal(d.median, 10);
  assert.equal(d.due(10000), false, 'one bad report among good ones is ignored');
  d.reset();
  for (const x of [170, 180, 200]) d.add(x);
  assert.equal(d.due(10000), true);
  assert.equal(d.due(10000, 10000 - RESYNC_GAP_MS + 1), false, 'not twice within 2 s');
  d.reset();
  for (const x of [-RESYNC_MS - 1, -RESYNC_MS - 5, -RESYNC_MS - 2]) d.add(x);
  assert.equal(d.due(10000), true, 'sound late counts too');
  d.add(0); d.add(0); d.add(0); d.add(0); d.add(0);
  assert.equal(d.samples.length, 5, 'keeps the last 5');
}

// Subtitles
{
  const lines = [{ c: 0, t0: 1, t1: 3 }, { c: 1, t0: 3.2, t1: 5 }, { c: 0, t0: 8, t1: 9 }];
  assert.deepEqual(activeLines(lines, 0.5), []);
  assert.deepEqual(activeLines(lines, 0.9), [0], 'shows just before the line');
  assert.deepEqual(activeLines(lines, 2), [0]);
  assert.deepEqual(activeLines(lines, 2.9), [0]);
  assert.deepEqual(activeLines(lines, 3.1), [1], 'a held line gives way as soon as the next one shows');
  assert.deepEqual(activeLines(lines, 5.5), [1], 'held after its end');
  assert.deepEqual(activeLines(lines, 6), []);
  const overlapping = [{ c: 0, t0: 1, t1: 4 }, { c: 1, t0: 2, t1: 3 }, { c: 2, t0: 2.5, t1: 3 }];
  assert.deepEqual(activeLines(overlapping, 2.7), [1, 2], 'at most two, the newest');
}

// The original-voice track opens only around the lines of characters nobody dubs.
{
  const lines = [{ c: 0, t0: 1, t1: 2 }, { c: 1, t0: 2.1, t1: 3 }, { c: 2, t0: 3.1, t1: 4 }, { c: 2, t0: 10, t1: 11 }];
  assert.deepEqual(voiceGates(lines, new Set([0, 1, 2])), [], 'everyone dubbed: closed');
  assert.deepEqual(voiceGates(lines, new Set([0, 1])).map((g) => g.map((x) => +x.toFixed(2))), [[2.98, 4.25], [9.88, 11.25]]);
  assert.deepEqual(voiceGates(lines, new Set([0])).map((g) => g.map((x) => +x.toFixed(2))), [[1.98, 4.25], [9.88, 11.25]], 'close gates merge');
  assert.deepEqual(voiceGates([{ c: 1, t0: 0.05, t1: 1 }], new Set([0]))[0][0], 0, 'never before 0');
}

console.log('All player tests passed.');
