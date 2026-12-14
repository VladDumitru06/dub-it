// The sync engine's pure helpers (public/scene-player.js). Run by test/api-test.mjs.
import assert from 'node:assert/strict';
import { median, DriftMeter, activeLines, voiceGates, castRoles, RESYNC_MS, RESYNC_GAP_MS } from '../public/scene-player.js';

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
  // Two players share character 2: only line 2 is yours, so the original voice still says line 3
  const mine = new Set([0, 1, 2]);
  assert.deepEqual(voiceGates(lines, (l, i) => mine.has(i)).map((g) => g.map((x) => +x.toFixed(2))), [[9.88, 11.25]], 'per-line test');
}


// Casting: 5 characters (4 roles + an extra). 2 players dub 2 roles; the other 3 characters keep their voices.
{
  const chars = [{ role: true }, { role: true }, { role: false }, { role: true }, { role: true }];
  let seq = 0;
  const rand = () => [0.9, 0.1, 0.5, 0.3][seq++ % 4];
  for (const players of [1, 2, 3, 4]) {
    const v = castRoles(chars, players, rand);
    assert.equal(v.size, players);
    assert.ok(![...v].includes(2), 'an extra is never handed to a player');
    const originals = chars.map((_, i) => i).filter((i) => !v.has(i));
    assert.equal(originals.length, chars.length - players, players + ' players: the rest keep their original voice');
  }
  assert.equal(castRoles(chars, 5), null, 'more players than roles: no');
  assert.deepEqual([...castRoles(chars, 0)], []);
  const seen = new Set();
  for (let k = 0; k < 200; k++) seen.add([...castRoles(chars, 2)].sort().join());
  assert.equal(seen.size, 6, 'every pair of the 4 roles comes up');
  const lines = [{ c: 0, t0: 1, t1: 2 }, { c: 1, t0: 3, t1: 4 }, { c: 2, t0: 6, t1: 7 }, { c: 3, t0: 9, t1: 10 }];
  assert.deepEqual(voiceGates(lines, new Set([0, 3])).map(([a]) => a), [2.88, 5.88], 'the original voice opens for characters 1 and 2 only');
}

console.log('All player tests passed.');
