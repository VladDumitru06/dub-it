"""Removing the voices: dialogue.wav (the voices) + background.wav (music and effects). PLAN.md section 8.

The separators are pluggable:
- htdemucs (Demucs, two stems): fast on a CPU, used for the whole video.
- bs_roformer (audio-separator, BS-RoFormer): slower but cleaner, used only on a scene whose background still has
  voices in it (the leak test).
"""
import os
from pathlib import Path

import numpy as np
import soundfile as sf

MODEL_DIR = os.environ.get('SEPARATOR_MODELS') or str(Path.home() / '.cache' / 'audio-separator')
ROFORMER = 'model_bs_roformer_ep_317_sdr_12.9755.ckpt'

_demucs = None


def htdemucs(wav, out_dir):
    """Splits a 44.1 kHz WAV into voices and everything else. Returns (dialogue.wav, background.wav)."""
    import torch
    from demucs.apply import apply_model
    from demucs.pretrained import get_model

    global _demucs
    torch.set_num_threads(os.cpu_count() or 2)
    if _demucs is None:
        _demucs = get_model('htdemucs')
        _demucs.eval()
    model = _demucs
    data, sr = sf.read(str(wav), dtype='float32', always_2d=True)  # (frames, channels)
    if sr != model.samplerate:
        raise ValueError(f'expected {model.samplerate} Hz, got {sr}')
    if data.shape[1] == 1:
        data = np.repeat(data, 2, axis=1)
    x = torch.from_numpy(np.ascontiguousarray(data.T))  # (channels, frames)
    # Demucs works on normalised audio (as its own command line does).
    ref = x.mean(0)
    mean, std = ref.mean(), ref.std() + 1e-8
    with torch.no_grad():
        sources = apply_model(model, ((x - mean) / std)[None], device='cpu', shifts=1, split=True, overlap=0.25, progress=False)[0]
    sources = sources * std + mean
    vocals = sources[model.sources.index('vocals')]
    rest = sources.sum(0) - vocals
    out_dir = Path(out_dir)
    dialogue, background = out_dir / 'dialogue.wav', out_dir / 'background.wav'
    sf.write(str(dialogue), vocals.T.numpy(), sr, subtype='FLOAT')
    sf.write(str(background), rest.T.numpy(), sr, subtype='FLOAT')
    return dialogue, background


_roformer = None


def bs_roformer(wav, out_dir):
    """The cleaner, slower separator, for one scene. Returns the background (instrumental) WAV."""
    from audio_separator.separator import Separator

    global _roformer
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    if _roformer is None:
        _roformer = Separator(output_dir=str(out_dir), model_file_dir=MODEL_DIR, output_format='WAV')
        _roformer.load_model(model_filename=ROFORMER)
    _roformer.output_dir = str(out_dir)
    files = _roformer.separate(str(wav))
    paths = [Path(f) if Path(f).is_absolute() else out_dir / f for f in files]
    inst = [p for p in paths if 'instrumental' in p.name.lower()]
    if not inst:
        raise RuntimeError('BS-RoFormer gave no instrumental track: ' + ', '.join(p.name for p in paths))
    return inst[0]


SEPARATORS = {'htdemucs': htdemucs}
