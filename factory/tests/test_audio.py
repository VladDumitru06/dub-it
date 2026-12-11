"""audio.py with real ffmpeg: cutting and encoding a scene track. Skipped where ffmpeg, numpy or soundfile is
missing (the Factory tests workflow installs them)."""
import shutil
import tempfile
import unittest
from pathlib import Path

try:
    import numpy as np
    import soundfile as sf
    import audio
except ImportError:  # pragma: no cover
    audio = None

READY = audio is not None and shutil.which('ffmpeg') is not None


@unittest.skipUnless(READY, 'needs ffmpeg, numpy and soundfile')
class Encode(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        sr = 44100
        t = np.arange(int(100 * sr)) / sr
        tone = 0.3 * np.sin(2 * np.pi * 440 * t)
        tone[int(50 * sr):] = 0.0  # silent after 50 s
        self.src = self.dir / 'src.wav'
        sf.write(str(self.src), np.stack([tone, tone], axis=1).astype(np.float32), sr, subtype='FLOAT')

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_a_window_late_in_the_file_keeps_its_sound(self):
        # The bug this guards against: fades timed from the start of the file silenced everything after them.
        out = audio.encode_m4a(self.src, 20.5, 45.5, self.dir / 'bg.m4a')
        x = audio.decode(out)
        self.assertAlmostEqual(len(x) / 16000, 25.0, delta=0.1)
        self.assertGreater(float(np.sqrt(np.mean(x[16000:-16000] ** 2))), 0.15)

    def test_mono_voice_track(self):
        out = audio.encode_m4a(self.src, 10, 30, self.dir / 'voice.m4a', bitrate='64k', channels=1, fade=0.05)
        self.assertAlmostEqual(len(audio.decode(out)) / 16000, 20.0, delta=0.1)

    def test_a_silent_window_is_fine(self):
        audio.encode_m4a(self.src, 60, 85, self.dir / 'quiet.m4a')

    def test_the_check_catches_a_silent_encode(self):
        quiet = audio.encode_m4a(self.src, 60, 85, self.dir / 'quiet.m4a')
        with self.assertRaises(RuntimeError):
            audio.check_encoded(self.src, 20, 45, quiet)

    def test_the_check_catches_a_wrong_length(self):
        out = audio.encode_m4a(self.src, 10, 20, self.dir / 'short.m4a')
        with self.assertRaises(RuntimeError):
            audio.check_encoded(self.src, 10, 30, out)


if __name__ == '__main__':
    unittest.main()
