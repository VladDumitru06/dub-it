"""Finding scenes in a video's lines: windows of 20-75 s (up to 120 s with 5+ roles) with a good back-and-forth
(PLAN.md section 8).
Pure Python, tested in factory/tests.

A scene needs at least 2 "roles" (speakers with 2+ lines or 3+ s of speech), because a room gets scenes with at
least as many roles as players. Smaller speakers are allowed: nobody plays them and they keep their original voice.
"""
import re

from lines import cos, union_seconds, overlap_seconds

MIN_WIN = 20.0
MAX_WIN = 75.0
BIG_WIN = 120.0     # a window with BIG_ROLES+ roles may run this long: rooms have up to 10 players, and a big
BIG_ROLES = 5       # cast needs more time for everyone to speak
PAUSE = 0.5         # a scene starts and ends in a pause at least this long
PAD = 0.4           # silence kept before the first line and after the last
ROLE_LINES = 2
ROLE_SECONDS = 3.0
MIN_ROLES = 2
MAX_ROLES = 10      # rooms have up to 10 players (Vlad, 2026-12-14)
MAX_SPEAKERS = 14
FIRST_ROLES = 4     # pick() takes the window with the most roles first when it has at least this many
MAX_SHARE = 0.70    # nobody may have more than this share of the lines
MIN_SPEECH = 0.35   # share of the window with someone talking
MAX_OVERLAP = 0.10  # share of the speech time with two people talking at once
MIN_CONF = 0.6      # average word confidence
MAX_SCENES = 5      # per video
SPLIT_GAP = 0.25    # a new speaker this soon after a line that doesn't end a sentence = wrong speaker labels
CONTINUE_GAP = 4.0  # …or a new speaker whose line starts in lowercase this soon after (the sentence goes on;
                    # Friends: "What did you get her? A" | 2.5 s | "pen." — the "A" was timed too early)
MIXED_SIM = 0.25    # two sentences of one line whose voices are less alike than this = two people in one line
SAME_SIM = 0.55     # two roles whose voices are more alike than this = one person split in two (Shrek 2's Donkey
                    # came out as two speakers at 0.57)

# Why a window was turned down (the keys evaluate() returns), for the run summary.
REASONS = {
    'unlabelled': 'words without a speaker',
    'cut_off': 'starts or ends mid-sentence',
    'long': f'over {MAX_WIN:g} s with fewer than {BIG_ROLES} roles',
    'speakers': f'more than {MAX_SPEAKERS} speakers',
    'few_roles': f'fewer than {MIN_ROLES} roles (speakers with {ROLE_LINES}+ lines or {ROLE_SECONDS:g}+ s)',
    'many_roles': f'more than {MAX_ROLES} roles',
    'share': f'one speaker has over {MAX_SHARE:.0%} of the lines',
    'speech': f'under {MIN_SPEECH:.0%} speech',
    'overlap': f'over {MAX_OVERLAP:.0%} overlapping speech',
    'conf': f'word confidence under {MIN_CONF}',
    'split': 'the speaker changes mid-sentence (wrong speaker labels)',
    'mixed': 'two different voices in one line (speakers merged)',
    'same_voice': 'two roles with the same voice (one speaker split)',
}

SENTENCE_END = re.compile(r'[.?!…\-—–][\s"\'”’)\]]*$')


def _goes_on(text):
    """The line starts in lowercase: Whisper writes it as the rest of a sentence, not a new one."""
    first = text.strip().lstrip('"\'“‘(¿¡…-—– ')[:1]
    return first.isalpha() and first.islower()


def mid_sentence_changes(seg):
    """Speaker changes after a line that stops mid-sentence: straight after it, or a little later when the new
    line carries on the sentence in lowercase ("…We offer only happiness | and good greetings."). Real people
    hand over at the end of a sentence or after a pause; diarization that splits one voice in two doesn't."""
    n = 0
    for x, y in zip(seg, seg[1:]):
        if x['spk'] == y['spk'] or SENTENCE_END.search(x['text'].strip()):
            continue
        gap = y['t0'] - x['t1']
        if gap < SPLIT_GAP or (gap < CONTINUE_GAP and _goes_on(y['text'])):
            n += 1
    return n


def roles_of(lines):
    count, secs = {}, {}
    for l in lines:
        count[l['spk']] = count.get(l['spk'], 0) + 1
        secs[l['spk']] = secs.get(l['spk'], 0.0) + l['t1'] - l['t0']
    return {s for s in count if count[s] >= ROLE_LINES or secs[s] >= ROLE_SECONDS - 1e-9}, count


def candidates(lines, duration):
    """Every window that starts just before a line after a pause and ends just after a line before a pause.
    `lines` must be sorted by start. Yields (i, j, a, b): lines i..j, from a to b seconds."""
    n = len(lines)
    end_so_far, m = [], 0.0
    for l in lines:
        m = max(m, l['t1'])
        end_so_far.append(m)
    gap_before = [lines[0]['t0'] if i == 0 else lines[i]['t0'] - end_so_far[i - 1] for i in range(n)]
    gap_after = [duration - end_so_far[j] if j == n - 1 else lines[j + 1]['t0'] - end_so_far[j] for j in range(n)]
    for i in range(n):
        if i > 0 and gap_before[i] < PAUSE:
            continue
        a = max(0.0, lines[i]['t0'] - min(PAD, gap_before[i] if i == 0 else gap_before[i] / 2))
        for j in range(i, n):
            if j < n - 1 and gap_after[j] < PAUSE:
                continue
            b = min(duration, end_so_far[j] + min(PAD, max(0.0, gap_after[j]) if j == n - 1 else gap_after[j] / 2))
            if b - a < MIN_WIN:
                continue
            if b - a > BIG_WIN:
                break
            yield i, j, a, b


def evaluate(seg, turns, a, b, voices=None):
    """Checks one window. `voices`: each speaker's average voiceprint, when there are any. Returns (reason key or
    None, details)."""
    length = b - a
    if any(l['spk'] is None for l in seg):
        return 'unlabelled', {}
    if _goes_on(seg[0]['text']) or not SENTENCE_END.search(seg[-1]['text'].strip()):
        return 'cut_off', {}  # "show did you have in mind?" … "Well,"
    roles, count = roles_of(seg)
    info = {'speakers': len(count), 'roles': len(roles), 'length': round(length, 2), 'lines': len(seg)}
    if len(count) > MAX_SPEAKERS:
        return 'speakers', info
    if len(roles) < MIN_ROLES:
        return 'few_roles', info
    if len(roles) > MAX_ROLES:
        return 'many_roles', info
    if length > MAX_WIN + 1e-9 and len(roles) < BIG_ROLES:
        return 'long', info
    info['share'] = round(max(count.values()) / len(seg), 3)
    if info['share'] > MAX_SHARE:
        return 'share', info
    info['split'] = mid_sentence_changes(seg)
    if info['split']:
        return 'split', info
    mixes = [l['mix'] for l in seg if l.get('mix') is not None]
    if mixes:
        info['mix'] = min(mixes)
        if info['mix'] < MIXED_SIM:
            return 'mixed', info
    if voices:
        rs = sorted((r for r in roles if r in voices), key=str)
        sims = [cos(voices[x], voices[y]) for i, x in enumerate(rs) for y in rs[i + 1:]]
        if sims:
            info['same'] = round(max(sims), 3)
            if info['same'] > SAME_SIM:
                return 'same_voice', info
    info['speech'] = round(union_seconds([(l['t0'], l['t1']) for l in seg], a, b) / length, 3)
    if info['speech'] < MIN_SPEECH:
        return 'speech', info
    talk = union_seconds([(t[0], t[1]) for t in turns], a, b)
    info['overlap'] = round(overlap_seconds(turns, a, b) / talk, 3) if talk > 0 else 0.0
    if info['overlap'] > MAX_OVERLAP:
        return 'overlap', info
    confs = [(l['conf'], l.get('words', 1)) for l in seg if l.get('conf') is not None]
    weight = sum(w for _, w in confs)
    info['conf'] = round(sum(c * w for c, w in confs) / weight, 3) if weight else 0.0
    if info['conf'] < MIN_CONF:
        return 'conf', info
    info['changes'] = sum(1 for x, y in zip(seg, seg[1:]) if x['spk'] != y['spk'])
    # Speaker changes per minute, plus a little for the most playable lengths and for more roles.
    info['score'] = round(info['changes'] / (length / 60) + (2 if 30 <= length <= 60 else 0) + 0.5 * len(roles), 3)
    return None, info


def find(lines, turns, duration, voices=None):
    """All windows that pass, best first, and how many failed for each reason."""
    lines = sorted(lines, key=lambda l: l['t0'])
    good, why = [], {}
    for i, j, a, b in candidates(lines, duration):
        reason, info = evaluate(lines[i:j + 1], turns, a, b, voices)
        if reason:
            why[reason] = why.get(reason, 0) + 1
        else:
            good.append({'i': i, 'j': j, 'a': round(a, 3), 'b': round(b, 3), **info})
    good.sort(key=lambda w: -w['score'])
    return good, why


def overlaps(w, taken):
    return any(w['a'] < t['b'] and t['a'] < w['b'] for t in taken)


def big_first(good):
    """The window with the most roles first (the best scoring of them), when that is FIRST_ROLES or more: scenes
    for big groups are rare. Then the rest as they were."""
    most = max((w.get('roles', 0) for w in good), default=0)
    if most < FIRST_ROLES:
        return list(good)
    top = next(w for w in good if w.get('roles', 0) == most)
    return [top] + [w for w in good if w is not top]


def pick(good, accept=lambda w: True, limit=MAX_SCENES, max_tries=8):
    """Best windows first (the one with the most roles before all, see big_first), never overlapping. `accept(w)`
    can still turn one down (the voice-leak test); then the next best is tried, up to `max_tries` tests."""
    taken, tries = [], 0
    for w in big_first(good):
        if len(taken) >= limit or tries >= max_tries:
            break
        if overlaps(w, taken):
            continue
        tries += 1
        if accept(w):
            taken.append(w)
    return taken


def scene_order(lines, w):
    """The window's speaker labels in order of first appearance (scene speaker 0, 1, …)."""
    order = []
    for l in sorted(lines, key=lambda l: l['t0'])[w['i']:w['j'] + 1]:
        if l['spk'] not in order:
            order.append(l['spk'])
    return order


def clip_context(lines, w, max_chars=6000):
    """The whole clip's transcript for naming the characters: this scene's speakers as S1, S2, … (as in the scene),
    other voices as X1, X2, …, and the scene marked. Too long: the lines nearest the scene."""
    order = scene_order(lines, w)
    others = {}

    def label(s):
        if s in order:
            return f'S{order.index(s) + 1}'
        if s is None:
            return '?'
        if s not in others:
            others[s] = f'X{len(others) + 1}'
        return others[s]

    rows, lo, hi = [], 0, 0
    for k, l in enumerate(sorted(lines, key=lambda l: l['t0'])):
        if k == w['i']:
            lo = len(rows)
            rows.append('[scene starts]')
        rows.append(f"{label(l['spk'])}: {l['text']}")
        if k == w['j']:
            rows.append('[scene ends]')
            hi = len(rows)
    size = sum(len(r) + 1 for r in rows[lo:hi])
    while lo > 0 or hi < len(rows):  # grow around the scene, one line each side in turn
        grew = False
        for side in ('before', 'after'):
            if side == 'before' and lo > 0 and size + len(rows[lo - 1]) + 1 <= max_chars:
                lo -= 1
                size += len(rows[lo]) + 1
                grew = True
            if side == 'after' and hi < len(rows) and size + len(rows[hi]) + 1 <= max_chars:
                size += len(rows[hi]) + 1
                hi += 1
                grew = True
        if not grew:
            break
    return '\n'.join(rows[lo:hi])


def scene_lines(lines, w):
    """The window's lines, with times from the scene start and speakers numbered 0, 1, … by first appearance."""
    seg = sorted(lines, key=lambda l: l['t0'])[w['i']:w['j'] + 1]
    order = scene_order(lines, w)
    return [{'s': order.index(l['spk']), 't0': round(l['t0'] - w['a'], 3), 't1': round(l['t1'] - w['a'], 3), 'text': l['text']} for l in seg]
