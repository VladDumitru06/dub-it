"""Audio files with ffmpeg and soundfile: converting, cutting, encoding the scene tracks, measuring loudness."""
import subprocess
from pathlib import Path

import numpy as np
import soundfile as sf

SR = 44100


def ffmpeg(*args):
    r = subprocess.run(['ffmpeg', '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', *args], capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError('ffmpeg: ' + (r.stderr.strip().splitlines() or ['failed'])[-1][:300])


def to_wav(src, dst, sr=SR, channels=2):
    """Any audio file -> 16-bit WAV (stereo, 44.1 kHz by default)."""
    ffmpeg('-i', str(src), '-vn', '-ac', str(channels), '-ar', str(sr), '-c:a', 'pcm_s16le', str(dst))
    return Path(dst)


def cut_wav(src, a, b, dst):
    """Copies [a, b] seconds of a WAV, sample-exact."""
    info = sf.info(str(src))
    start = max(0, int(round(a * info.samplerate)))
    stop = min(info.frames, int(round(b * info.samplerate)))
    data, sr = sf.read(str(src), start=start, stop=stop, dtype='float32', always_2d=True)
    sf.write(str(dst), data, sr, subtype='FLOAT')
    return Path(dst)


def encode_m4a(src, a, b, dst, bitrate='96k', channels=2, fade=0.3):
    """[a, b] seconds of a WAV -> AAC .m4a with short fades, ready to stream (faststart). The cut is done by the
    filter (atrim), so the fades are timed from the scene start, and the result is checked against the source."""
    length = b - a
    af = (f'atrim=start={a:.4f}:end={b:.4f},asetpts=PTS-STARTPTS,'
          f'afade=t=in:st=0:d={fade},afade=t=out:st={max(0.0, length - fade):.4f}:d={fade}')
    ffmpeg('-i', str(src), '-af', af, '-ac', str(channels), '-c:a', 'aac', '-b:a', bitrate,
           '-movflags', '+faststart', str(dst))
    check_encoded(src, a, b, dst)
    return Path(dst)


def decode(path, sr=16000):
    """Any audio file -> mono float32 samples, through ffmpeg."""
    r = subprocess.run(['ffmpeg', '-nostdin', '-hide_banner', '-loglevel', 'error', '-i', str(path), '-ac', '1',
                        '-ar', str(sr), '-f', 'f32le', '-'], capture_output=True)
    if r.returncode != 0:
        raise RuntimeError('ffmpeg decode: ' + r.stderr.decode(errors='replace').strip()[-300:])
    return np.frombuffer(r.stdout, dtype=np.float32)


def check_encoded(src, a, b, dst, sr=16000):
    """An encoded scene track must be as long as its window and not much quieter than the source: a broken cut
    (silence, wrong part) must never reach the server."""
    x = decode(dst, sr)
    got = len(x) / sr
    if abs(got - (b - a)) > 0.15:
        raise RuntimeError(f'{Path(dst).name}: {got:.2f} s after encoding instead of {b - a:.2f} s')
    want = rms(src, a, b)
    have = float(np.sqrt(np.mean(x.astype(np.float64) ** 2))) if len(x) else 0.0
    if want > 1e-4 and have < want * 0.3:
        raise RuntimeError(f'{Path(dst).name}: too quiet after encoding (RMS {have:.5f}, source {want:.5f})')


def duration(path):
    info = sf.info(str(path))
    return info.frames / info.samplerate


def rms(path, a, b):
    """Loudness (RMS, mono mix) of [a, b] seconds."""
    info = sf.info(str(path))
    start = max(0, int(a * info.samplerate))
    stop = min(info.frames, int(b * info.samplerate))
    if stop <= start:
        return 0.0
    data, _ = sf.read(str(path), start=start, stop=stop, dtype='float32', always_2d=True)
    mono = data.mean(axis=1)
    return float(np.sqrt(np.mean(mono ** 2)))
