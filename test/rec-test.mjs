// The recorder's pure helpers (public/rec.js) and the take timing in the player. Run by test/api-test.mjs.
import assert from 'node:assert/strict';
import { resample, encodeWav, parseWav, speechStart, alignShift, speechRms, takeGain, normalize, fakeTake, micError, OUT_RATE } from '../public/rec.js';
import { takeSpans, duckWindows, TAKE_LEAD } from '../public/scene-player.js';

const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg}: ${a} vs ${b}`);

// WAV round trip, 16-bit
{
  const x = new Float32Array([0, 0.5, -0.5, 1, -1, 0.25]);
  const { pcm, rate } = parseWav(encodeWav(x));
  assert.equal(rate, OUT_RATE);
  assert.equal(pcm.length, x.length);
  for (let i = 0; i < x.length; i++) near(pcm[i], x[i], 1 / 16000, 'sample ' + i);
  assert.equal(encodeWav(x).byteLength, 44 + 12);
  const { rate: r2 } = parseWav(encodeWav(x, 16000));
  assert.equal(r2, 16000);
}

// Resampling keeps the length in time and a tone's level
{
  const from = 48000;
  const x = new Float32Array(from);
  for (let i = 0; i < x.length; i++) x[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / from);
  const y = resample(x, from, OUT_RATE);
  assert.equal(y.length, OUT_RATE);
  let peak = 0;
  for (let i = 1000; i < y.length - 1000; i++) peak = Math.max(peak, Math.abs(y[i]));
  near(peak, 0.5, 0.02, 'a 440 Hz tone keeps its level');
  assert.equal(resample(x, from, from), x, 'same rate: unchanged');
}

// Speech start, the align shift and loudness, on a synthetic take: noise, then a burst 0.55 s in
{
  const x = fakeTake(3, 1.2);
  const at = speechStart(x, OUT_RATE);
  near(at, TAKE_LEAD + 0.15, 0.021, 'speech found where the burst starts');
  near(alignShift(x, OUT_RATE), -0.15, 0.021, 'moved 0.15 s earlier, onto the line');
  assert.equal(speechStart(new Float32Array(OUT_RATE), OUT_RATE), null, 'silence has no speech');
  assert.equal(alignShift(new Float32Array(OUT_RATE), OUT_RATE), 0);
  // Very late: kept within 0.6 s
  const late = new Float32Array(OUT_RATE * 3);
  late.fill(0.3, Math.round(1.8 * OUT_RATE), Math.round(2.4 * OUT_RATE));
  assert.equal(alignShift(late, OUT_RATE), -0.6);
  const rms = speechRms(x, OUT_RATE);
  near(rms, 0.5 / Math.sqrt(12), 0.02, 'the burst’s RMS, not the quiet parts');
  near(takeGain(x, OUT_RATE, rms * 2), 2, 0.01, 'twice as loud to match');
  assert.equal(takeGain(x, OUT_RATE, 100), 10, 'at most 10×');
  assert.equal(takeGain(new Float32Array(100), OUT_RATE, 0.2), 1, 'silence: unchanged');
  const n = normalize(new Float32Array([0.1, -0.3]));
  near(n[1], -0.9, 1e-6, 'the peak goes to 0.9');
}

assert.match(micError({ name: 'NotAllowedError' }), /blocat/);
assert.match(micError({ name: 'NotFoundError' }), /Nu am găsit/);

// Take timing: each take starts TAKE_LEAD before its line (plus its shift) and is cut at the same character's next take
{
  const lines = [{ c: 0, t0: 1, t1: 2 }, { c: 1, t0: 2.2, t1: 3 }, { c: 0, t0: 3.1, t1: 4 }, { c: 0, t0: 10, t1: 11 }];
  const tk = (duration, shift = 0, gain = 1) => ({ buffer: { duration }, shift, gain });
  const spans = takeSpans(lines, { 0: tk(2.4, 0.1), 1: tk(2.2), 2: tk(2.3, -0.2, 3), 3: tk(0.01) });
  assert.deepEqual(spans.map((s) => s.line), [0, 1, 2], 'a too-short take is dropped');
  near(spans[0].start, 0.7, 1e-9, 'line 0 starts at 1 − 0.4 + 0.1');
  near(spans[0].end, 2.5, 1e-9, "cut where the character's next take starts (3.1 − 0.4 − 0.2)");
  near(spans[1].end, 1.8 + 2.2, 1e-9, "another character's take is not cut");
  assert.equal(spans[2].gain, 3);
  assert.deepEqual(takeSpans(lines, null), []);
  assert.deepEqual(takeSpans(lines, { 7: tk(1) }), [], 'a take for a line that does not exist');
  assert.deepEqual(duckWindows([[5, 6, 0.25], [1, 2, 2], [3, 3, 0.5]]), [[1, 2, 1], [5, 6, 0.25]]);
}

console.log('All recorder tests passed.');
