import unittest

try:
    import numpy as np
    import pitch
except ImportError:  # the light planning job has no numpy
    np = None

SR = 16000


def voice(f0, seconds, rng, noise=0.02):
    """A buzzy voice-like sound: harmonics of f0 with falling strength, a little vibrato and noise."""
    t = np.arange(int(seconds * SR)) / SR
    f = f0 * (1 + 0.02 * np.sin(2 * np.pi * 5 * t))
    phase = 2 * np.pi * np.cumsum(f) / SR
    x = sum(np.sin(k * phase) / k for k in range(1, 9))
    return (0.3 * x / np.abs(x).max() + noise * rng.standard_normal(len(t))).astype(np.float32)


@unittest.skipIf(np is None, 'numpy is not installed')
class Pitch(unittest.TestCase):
    def setUp(self):
        self.rng = np.random.default_rng(7)

    def test_low_and_high_voices(self):
        for f0 in (95, 120, 210, 260):
            got = pitch.median_f0(voice(f0, 2.0, self.rng), [(0, 2.0)])
            self.assertAlmostEqual(got, f0, delta=f0 * 0.04, msg=f'{f0} Hz')

    def test_two_speakers_from_their_lines(self):
        a = voice(110, 3.0, self.rng)
        b = voice(230, 3.0, self.rng)
        silence = np.zeros(SR, dtype=np.float32)
        audio = np.concatenate([a, silence, b])
        lines = [{'spk': 'A', 't0': 0.0, 't1': 3.0}, {'spk': 'B', 't0': 4.0, 't1': 7.0}, {'spk': None, 't0': 3.2, 't1': 3.5}]
        got = pitch.speaker_pitches(audio, lines)
        self.assertEqual(set(got), {'A', 'B'})
        self.assertLess(got['A'], 160)
        self.assertGreater(got['B'], 185)

    def test_silence_and_noise_give_nothing(self):
        self.assertIsNone(pitch.median_f0(np.zeros(SR, dtype=np.float32), [(0, 1)]))
        noise = (0.1 * self.rng.standard_normal(2 * SR)).astype(np.float32)
        self.assertIsNone(pitch.median_f0(noise, [(0, 2)]))

    def test_too_little_speech(self):
        self.assertIsNone(pitch.median_f0(voice(150, 0.1, self.rng), [(0, 0.1)]))


if __name__ == '__main__':
    unittest.main()
