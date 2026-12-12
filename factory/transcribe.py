"""Who says what: WhisperX (large-v3-turbo, int8 on CPU) for words and their times, pyannote community-1 for
speakers, both on the clean dialogue track. Plus the voice-leak test on background tracks. PLAN.md section 8."""
import gc
import os

import numpy as np

from lines import fill_times

WHISPER = os.environ.get('WHISPER_MODEL', 'large-v3-turbo')
DIARIZER = 'pyannote/speaker-diarization-community-1'
THREADS = os.cpu_count() or 2
# Seconds between pyannote's 10 s windows. Its default is 1 s; the embedding step runs once per window and speaker,
# so 2 s halves the slowest part of a run (4-7 min a clip on 2 cores). DIAR_STEP overrides it.
DIAR_STEP = float(os.environ.get('DIAR_STEP') or 2.0)
SR = 16000


def check_access():
    """Fails at once, with a clear message, when HF_TOKEN can't open the gated diarization model."""
    from huggingface_hub import hf_hub_download
    from huggingface_hub.errors import GatedRepoError, RepositoryNotFoundError

    try:
        hf_hub_download(DIARIZER, 'config.yaml', token=os.environ.get('HF_TOKEN'))
    except GatedRepoError as e:
        raise SystemExit(f'HF_TOKEN has no access to {DIARIZER}: open https://huggingface.co/{DIARIZER} '
                         f'with the account that made the token and accept the terms. ({str(e).splitlines()[0]})')
    except RepositoryNotFoundError as e:
        raise SystemExit(f'HF_TOKEN was refused (wrong or expired token?): {str(e).splitlines()[0]}')


def load16k(path):
    import whisperx
    return whisperx.load_audio(str(path))  # mono float32 at 16 kHz, through ffmpeg


def words(audio):
    """Timed words and the language. Each word: {w, t0, t1, p} (p = alignment score)."""
    import whisperx

    model = whisperx.load_model(WHISPER, 'cpu', compute_type='int8', threads=THREADS)
    result = model.transcribe(audio, batch_size=8)
    lang = result.get('language') or 'en'
    del model
    gc.collect()
    out = []
    try:
        align_model, meta = whisperx.load_align_model(language_code=lang, device='cpu')
        aligned = whisperx.align(result['segments'], align_model, meta, audio, 'cpu', return_char_alignments=False)
        del align_model
        gc.collect()
        for seg in aligned['segments']:
            for w in seg.get('words') or []:
                out.append({'w': w.get('word', ''), 't0': w.get('start'), 't1': w.get('end'), 'p': w.get('score')})
    except Exception as e:  # no alignment model for this language: fall back to whole segments
        print(f'  alignment failed ({e}); using segment times')
        for seg in result['segments']:
            toks = seg['text'].split()
            if not toks:
                continue
            step = (seg['end'] - seg['start']) / len(toks)
            for k, t in enumerate(toks):
                out.append({'w': t, 't0': seg['start'] + k * step, 't1': seg['start'] + (k + 1) * step, 'p': None})
    return lang, fill_times(out)


def speakers(audio, step=None):
    """Speaker turns: (normal, exclusive). Normal turns can overlap (used to measure crosstalk); exclusive turns
    have one speaker at a time (used to label words). Each turn: (t0, t1, label)."""
    import torch
    from pyannote.audio import Pipeline

    torch.set_num_threads(THREADS)
    pipe = Pipeline.from_pretrained(DIARIZER, token=os.environ.get('HF_TOKEN'))
    seg = getattr(pipe, '_segmentation', None)
    if seg is not None and hasattr(seg, 'step'):
        seg.step = min(step or DIAR_STEP, seg.duration / 2)  # in seconds (pyannote: segmentation_step x duration)
    out = pipe({'waveform': torch.from_numpy(np.ascontiguousarray(audio))[None], 'sample_rate': SR}, min_speakers=2, max_speakers=10)

    def turns(annotation):
        return [(float(t.start), float(t.end), str(label)) for t, _, label in annotation.itertracks(yield_label=True)]

    normal = turns(out.speaker_diarization)
    exclusive = turns(getattr(out, 'exclusive_speaker_diarization', None) or out.speaker_diarization)
    global _diar
    _diar = pipe  # kept for voiceprints()
    gc.collect()
    return normal, exclusive


_diar = None
EMBEDDER = 'pyannote/wespeaker-voxceleb-resnet34-LM'
MIN_EMBED = 0.5  # seconds; shorter audio gives no usable voiceprint


def _pipeline_embedder():
    emb = getattr(_diar, '_embedding', None)
    if emb is None:
        raise RuntimeError('the diarization pipeline has no _embedding')
    return lambda wav: emb(wav[None])  # (1, 1, samples) -> (1, dim)


def _model_embedder():
    from pyannote.audio import Inference, Model
    try:
        model = Model.from_pretrained(EMBEDDER, token=os.environ.get('HF_TOKEN'))
    except TypeError:
        model = Model.from_pretrained(EMBEDDER, use_auth_token=os.environ.get('HF_TOKEN'))
    inf = Inference(model, window='whole')
    return lambda wav: inf({'waveform': wav, 'sample_rate': SR})


def voiceprints(audio, spans):
    """A speaker embedding for each (t0, t1) span of the 16 kHz dialogue audio (a list of floats), or None when the
    span is too short or the model gives nothing usable. Uses the diarization pipeline's own embedding model, or the
    same model loaded on its own if that doesn't work."""
    import torch

    makers = [_pipeline_embedder, _model_embedder]
    embed, errors = None, []
    out = []
    for t0, t1 in spans:
        a, b = max(0, int(t0 * SR)), min(len(audio), int(t1 * SR))
        if b - a < int(MIN_EMBED * SR):
            out.append(None)
            continue
        wav = torch.from_numpy(np.ascontiguousarray(audio[a:b], dtype=np.float32))[None]  # (1 channel, samples)
        while True:
            if embed is None:
                if not makers:
                    raise RuntimeError('no speaker-embedding model worked: ' + ' | '.join(errors))
                try:
                    embed = makers.pop(0)()
                except Exception as err:  # noqa: BLE001
                    errors.append(f'{type(err).__name__}: {err}'[:200])
                    continue
            try:
                with torch.no_grad():
                    e = np.asarray(embed(wav), dtype=np.float64).reshape(-1)
                break
            except Exception as err:  # noqa: BLE001 — try the next way of making voiceprints
                errors.append(f'{type(err).__name__}: {err}'[:200])
                embed = None
        out.append(e.tolist() if e.size and np.all(np.isfinite(e)) and np.any(e) else None)
    return out


_fw = None


def leak_words(wav_path, a, b, lang=None):
    """How many words Whisper hears, with confidence over 0.5, in [a, b] s of a background track. A few
    hallucinated words on music are normal; more than 2 means voices leaked."""
    from faster_whisper import WhisperModel

    global _fw
    if _fw is None:
        _fw = WhisperModel(WHISPER, device='cpu', compute_type='int8', cpu_threads=THREADS)
    audio = load16k(wav_path)[int(a * SR):int(b * SR)]
    segments, _ = _fw.transcribe(audio, language=lang, word_timestamps=True, vad_filter=False,
                                 condition_on_previous_text=False, beam_size=1)
    heard = []
    for s in segments:
        if s.no_speech_prob > 0.6:
            continue
        heard += [w.word.strip() for w in (s.words or []) if w.probability > 0.5]
    return len(heard), ' '.join(heard)[:200]
