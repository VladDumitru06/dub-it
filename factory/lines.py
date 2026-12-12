"""Timed words -> lines: who says what, and when. Pure Python (no packages), tested in factory/tests.

A word is a dict: {"w": text, "t0": start s, "t1": end s, "p": confidence 0-1 or None, "spk": speaker label}.
A turn is a tuple (t0, t1, speaker) from the diarization.
"""

GAP_SAME_LINE = 0.6  # a pause shorter than this keeps the same speaker's words in one line
MAX_LINE = 6.0       # lines longer than this are split, at a sentence end if there is one
SENTENCE_END = ('.', '?', '!', '…')
SOFT_END = (',', ';', ':', '—', '-')
MIN_PART = 0.7       # sentences shorter than this join a neighbour before their voice is compared


def fill_times(words):
    """Gives words without times (WhisperX can't align some numbers and symbols) a time between their
    neighbours, and drops words that are left without one."""
    n = len(words)
    for i, w in enumerate(words):
        if w.get('t0') is not None and w.get('t1') is not None:
            continue
        prev_end = next((words[j]['t1'] for j in range(i - 1, -1, -1) if words[j].get('t1') is not None), None)
        next_start = next((words[j]['t0'] for j in range(i + 1, n) if words[j].get('t0') is not None), None)
        if prev_end is None and next_start is None:
            continue
        a = prev_end if prev_end is not None else max(0.0, next_start - 0.3)
        b = next_start if next_start is not None else a + 0.3
        if b <= a:
            b = a + 0.05
        w['t0'], w['t1'] = a, b
    return [w for w in words if w.get('t0') is not None and w.get('t1') is not None and w['t1'] >= w['t0']]


def assign_speakers(words, turns):
    """Labels each word with the speaker whose turn overlaps it most; a word between turns gets the nearest one.
    Use the exclusive diarization (one speaker at a time) for this."""
    for w in words:
        best, best_ov = None, 0.0
        for a, b, s in turns:
            ov = min(b, w['t1']) - max(a, w['t0'])
            if ov > best_ov:
                best, best_ov = s, ov
        if best is None and turns:
            mid = (w['t0'] + w['t1']) / 2
            best = min(turns, key=lambda t: min(abs(mid - t[0]), abs(mid - t[1])))[2]
        w['spk'] = best
    return words


def label_agreement(a, b):
    """Share of items labelled alike by two speaker labellings, after matching labels one to one (most shared
    items first). Used to check a faster diarization setting against the default one."""
    pairs = [(x, y) for x, y in zip(a, b) if x is not None and y is not None]
    if not pairs:
        return None
    counts = {}
    for p in pairs:
        counts[p] = counts.get(p, 0) + 1
    used_a, used_b, same = set(), set(), 0
    for (x, y), c in sorted(counts.items(), key=lambda kv: -kv[1]):
        if x not in used_a and y not in used_b:
            used_a.add(x)
            used_b.add(y)
            same += c
    return same / len(pairs)


def _split(ws, max_len):
    if len(ws) < 2 or ws[-1]['t1'] - ws[0]['t0'] <= max_len:
        return [ws]
    mid = (ws[0]['t0'] + ws[-1]['t1']) / 2
    ends = [i for i in range(len(ws) - 1) if ws[i]['w'].strip().rstrip('"\'”’)»').endswith(SENTENCE_END)]
    if ends:
        cut = min(ends, key=lambda i: abs(ws[i]['t1'] - mid))
    else:
        soft = [i for i in range(len(ws) - 1) if ws[i]['w'].strip().endswith(SOFT_END)]
        cands = soft or list(range(len(ws) - 1))
        # the biggest pause, and among equal pauses the one nearest the middle
        cut = max(cands, key=lambda i: (round(ws[i + 1]['t0'] - ws[i]['t1'], 2), -abs(ws[i]['t1'] - mid)))
    return _split(ws[:cut + 1], max_len) + _split(ws[cut + 1:], max_len)


def _ends_sentence(word):
    return word.strip().rstrip('"\'”’)»').endswith(SENTENCE_END)


def sentence_parts(ws, min_len=MIN_PART):
    """A line's sentences as (t0, t1) spans, for comparing their voices. A sentence shorter than min_len joins the
    next one (the last joins the one before), because very short audio gives an unreliable voiceprint."""
    spans, start = [], 0
    for i, w in enumerate(ws):
        if _ends_sentence(w['w']) or i == len(ws) - 1:
            spans.append([ws[start]['t0'], ws[i]['t1']])
            start = i + 1
    out = []
    for s in spans:
        if out and out[-1][1] - out[-1][0] < min_len:
            out[-1][1] = s[1]
        else:
            out.append(list(s))
    if len(out) > 1 and out[-1][1] - out[-1][0] < min_len:
        last = out.pop()
        out[-1][1] = last[1]
    return [(round(a, 3), round(b, 3)) for a, b in out]


def _line(ws):
    probs = [w['p'] for w in ws if w.get('p') is not None]
    text = ' '.join(w['w'].strip() for w in ws if w['w'].strip())
    return {
        'spk': ws[0]['spk'],
        't0': round(ws[0]['t0'], 3),
        't1': round(ws[-1]['t1'], 3),
        'text': text,
        'conf': sum(probs) / len(probs) if probs else None,
        'words': len(ws),
        'parts': sentence_parts(ws),
    }


def words_to_lines(words, gap=GAP_SAME_LINE, max_len=MAX_LINE):
    """Joins one speaker's words into a line while the pauses stay under `gap`; splits lines over `max_len` s."""
    groups = []
    for w in sorted(words, key=lambda x: x['t0']):
        if not w['w'].strip():
            continue
        last = groups[-1] if groups else None
        if last and w['spk'] == last[-1]['spk'] and w['t0'] - last[-1]['t1'] < gap:
            last.append(w)
        else:
            groups.append([w])
    out = []
    for g in groups:
        out.extend(_line(part) for part in _split(g, max_len))
    return [l for l in out if l['text']]


def unit(v):
    n = sum(x * x for x in v) ** 0.5
    return [x / n for x in v] if n > 0 else None


def cos(a, b):
    """Cosine similarity of two unit vectors."""
    return sum(x * y for x, y in zip(a, b))


def apply_voices(lines, embeddings):
    """`embeddings`: one voiceprint (or None) per sentence part, in the order of the lines' parts. Sets each line's
    'mix' (the lowest similarity between two of its sentences; low = two different people in one line, None when
    it has under two usable sentences) and returns each speaker's average voice {speaker: unit vector}."""
    k, sums = 0, {}
    for l in lines:
        vs = []
        for _ in l.get('parts', []):
            e = embeddings[k] if k < len(embeddings) else None
            k += 1
            e = unit(e) if e else None
            if e:
                vs.append(e)
                acc = sums.setdefault(l['spk'], [0.0] * len(e))
                for i, x in enumerate(e):
                    acc[i] += x
        l['mix'] = round(min(cos(a, b) for i, a in enumerate(vs) for b in vs[i + 1:]), 3) if len(vs) >= 2 else None
    return {s: u for s, u in ((s, unit(v)) for s, v in sums.items()) if u}


def _clip(spans, a, b):
    return [(max(s, a), min(e, b)) for s, e in spans if min(e, b) > max(s, a)]


def union_seconds(spans, a, b):
    """How long, within [a, b], at least one of the spans is going."""
    total, cur_s, cur_e = 0.0, None, None
    for s, e in sorted(_clip(spans, a, b)):
        if cur_e is None or s > cur_e:
            if cur_e is not None:
                total += cur_e - cur_s
            cur_s, cur_e = s, e
        else:
            cur_e = max(cur_e, e)
    if cur_e is not None:
        total += cur_e - cur_s
    return total


def overlap_seconds(turns, a, b):
    """How long, within [a, b], two or more speakers talk at once (use the normal, overlapping diarization)."""
    events = []
    for s, e in _clip([(t[0], t[1]) for t in turns], a, b):
        events.append((s, 1))
        events.append((e, -1))
    events.sort(key=lambda x: (x[0], x[1]))
    total, count, last = 0.0, 0, None
    for t, d in events:
        if count >= 2 and last is not None:
            total += t - last
        count += d
        last = t
    return total
