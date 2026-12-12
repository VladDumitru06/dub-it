"""Voice pitch: each speaker's median fundamental frequency, a hint for the AI naming the characters (a high
voice is usually a woman or a child). Plain numpy autocorrelation on the separated dialogue track; tested with
synthetic voices in factory/tests/test_pitch.py.
"""
import numpy as np

SR = 16000
FMIN, FMAX = 70.0, 400.0
FRAME, HOP = 0.04, 0.02       # seconds
VOICED = 0.5                  # autocorrelation peak needed to call a frame voiced
MAX_SECONDS = 40.0            # per speaker, plenty for a median
MIN_FRAMES = 15


def frame_f0(frame, sr=SR):
    """The pitch of one frame in Hz, or None when it isn't clearly voiced."""
    f = frame - frame.mean()
    n = len(f)
    if n < 4 or not np.any(f):
        return None
    spec = np.fft.rfft(f, 2 * n)
    ac = np.fft.irfft(spec * np.conj(spec))[:n]
    if ac[0] <= 0:
        return None
    ac = ac / ac[0]
    lo, hi = int(sr / FMAX), min(n - 2, int(sr / FMIN))
    seg = ac[lo:hi + 1]
    if len(seg) < 3:
        return None
    peak = seg.max()
    if peak < VOICED:
        return None
    # the shortest lag that is a local peak close to the best one (avoids picking twice the period)
    for i in range(1, len(seg) - 1):
        if seg[i] >= 0.9 * peak and seg[i] >= seg[i - 1] and seg[i] >= seg[i + 1]:
            a, b, c = seg[i - 1], seg[i], seg[i + 1]
            d = a - 2 * b + c
            shift = 0.5 * (a - c) / d if d != 0 else 0.0  # parabolic interpolation
            return sr / (lo + i + shift)
    return None


def median_f0(audio, spans, sr=SR):
    """Median pitch over the voiced frames of the given (t0, t1) spans of a mono float array, or None."""
    n, h = int(FRAME * sr), int(HOP * sr)
    loud = float(np.sqrt(np.mean(np.square(audio)))) if len(audio) else 0.0
    if loud <= 0:
        return None
    f0s, used = [], 0.0
    for t0, t1 in spans:
        if used >= MAX_SECONDS:
            break
        a, b = max(0, int(t0 * sr)), min(len(audio), int(t1 * sr))
        used += max(0, b - a) / sr
        for k in range(a, b - n, h):
            fr = audio[k:k + n]
            if np.sqrt(np.mean(np.square(fr))) < 0.3 * loud:  # too quiet to trust
                continue
            f = frame_f0(fr, sr)
            if f is not None:
                f0s.append(f)
    if len(f0s) < MIN_FRAMES:
        return None
    return float(np.median(f0s))


def speaker_pitches(audio, lines, sr=SR):
    """{speaker: median Hz or None} from the lines' times."""
    out = {}
    for spk in {l['spk'] for l in lines if l.get('spk') is not None}:
        spans = sorted(((l['t0'], l['t1']) for l in lines if l['spk'] == spk), key=lambda s: -(s[1] - s[0]))
        out[spk] = median_f0(audio, spans, sr)
    return out
