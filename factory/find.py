"""Finding clips automatically (PLAN.md section 8): no hand-picking.

Lists videos from the clip channels and searches in sources.json (YouTube allows listing and searching from
GitHub's servers without cookies), drops what isn't a dialogue clip, drops videos already made or rejected, and
picks a random, varied set. The pure helpers are tested in factory/tests/test_find.py.
"""
import json
import random
import re
import subprocess
from pathlib import Path

SOURCES = Path(__file__).resolve().parent / 'sources.json'
MIN_SECONDS = 75    # shorter clips rarely hold a 20 s+ conversation
MAX_SECONDS = 330   # longer ones take too long on a 2-core runner (about 3-4x their length)
MINUTES_PER_VIDEO = 7
MIN_VIEWS = 1_000_000  # "very famous": a clip seen by fewer people is dropped (when YouTube says how many)
MIN_SCORE = 7          # the AI's 0-10 for "very famous and funny dialogue scene" (POST /api/factory/rate)
BIG_CAST = 5           # the AI guesses this many people talk or more: such clips go first (rooms have up to 10
                       # players, and scenes for 5+ are rare)

# Not a scene from the film or show itself, or mostly music (music leaks into the voice track)
BAD_TITLE = re.compile(
    r"trailer|teaser|\breviews?\b|reaction|\breacts?\b|explained|compilation|supercut|\bedit\b|\bamv\b|"
    r"behind the scenes|featurette|(?<!job )\binterviews?\b|blooper|gag reel|\btop \d+|best of|every time|"
    r"analysis|breakdown|recap|#shorts?\b|\bshorts\b|podcast|soundtrack|music video|lyrics?\b|official video|"
    r"full movie|full episode|red carpet|\bpromo\b|first look|\bsongs?\b|\bsings?\b|singing|musical|\bdanc|"
    r"\bmusic\b|\branked\b|parody|opening credits|end credits|\bmontage\b|livestream|\bmoments\b|funniest scenes",
    re.I)
SCENE_WORD = re.compile(r"\bscenes?\b|\bclips?\b", re.I)


def load_sources(path=SOURCES):
    return json.loads(Path(path).read_text(encoding='utf-8'))


def title_ok(title, need_scene_word=False):
    title = title or ''
    if not title or BAD_TITLE.search(title):
        return False
    return bool(SCENE_WORD.search(title)) if need_scene_word else True


def usable_entry(e, skip):
    """A listed video worth downloading: an id, a good title, a fitting length (when known), not made or rejected."""
    vid = e.get('id') or ''
    if not re.fullmatch(r'[\w-]{11}', vid) or vid in skip:
        return False
    d = e.get('duration')
    if d is not None and not (MIN_SECONDS <= d <= MAX_SECONDS):
        return False
    v = e.get('views')
    if v is not None and v < MIN_VIEWS:
        return False
    return title_ok(e.get('title'), e.get('need_scene_word', False))


def candidates(entries, skip):
    """The usable entries, each video once."""
    out, seen = [], set()
    for e in entries:
        if e.get('id') in seen or not usable_entry(e, skip):
            continue
        seen.add(e['id'])
        out.append(e)
    return out


def apply_scores(entries, scores, cast=None):
    """Puts the AI's scores ({id: score}) and its guess of how many people talk ({id: n}) on the entries, and keeps
    those scoring MIN_SCORE or more. Entries the AI didn't rate stay (its answer may have failed for that batch)."""
    for e in entries:
        if e['id'] in scores:
            e['score'] = scores[e['id']]
        if cast and cast.get(e['id']):
            e['cast'] = cast[e['id']]
    return [e for e in entries if e.get('score', MIN_SCORE) >= MIN_SCORE]


def rank(e):
    """Sort key, best last: a big cast (BIG_CAST+ people, as the AI guessed), then the AI score, then views."""
    return (1 if (e.get('cast') or 0) >= BIG_CAST else 0, e.get('score', -1), e.get('views') or 0)


def pick(entries, skip, n, rng=random):
    """Up to n videos, taking from each source in turn so one channel or search doesn't fill the batch; within a
    source the best first (see rank; ties at random)."""
    groups = {}
    for e in candidates(entries, skip):
        groups.setdefault(e.get('src', '?'), []).append(e)
    for g in groups.values():
        rng.shuffle(g)
        g.sort(key=rank)  # best last: pop() takes it
    order = list(groups)
    rng.shuffle(order)
    out = []
    while len(out) < n and any(groups[s] for s in order):
        for s in order:
            if groups[s] and len(out) < n:
                out.append(groups[s].pop())
    return out


def best_first(entries):
    """Big casts first, then the highest AI score, then the most views."""
    return sorted(entries, key=rank, reverse=True)


def runners_for(videos, runners, minutes):
    """How many runners the videos keep busy: no more than asked, none started for a handful of spares."""
    if videos <= 0:
        return 0
    per = videos_per_runner(minutes) - 3  # without the spares
    return max(1, min(runners, -(-videos // max(1, per))))


def split(items, parts):
    """items dealt into `parts` lists of nearly equal size (empty lists dropped)."""
    out = [items[k::parts] for k in range(max(1, parts))]
    return [p for p in out if p]


def videos_per_runner(minutes):
    """Enough videos to keep a runner busy for `minutes`, plus a few spares for ones that fail early."""
    return max(3, round(minutes / MINUTES_PER_VIDEO) + 3)


def _flat(target, items=None, timeout=240):
    cmd = ['yt-dlp', '--flat-playlist', '-J', '--no-warnings', '--socket-timeout', '30']
    if items:
        cmd += ['--playlist-items', items]
    r = subprocess.run(cmd + [target], capture_output=True, text=True, timeout=timeout)
    if r.returncode != 0:
        raise RuntimeError((r.stderr.strip().splitlines() or ['no output'])[-1][:300])
    return json.loads(r.stdout).get('entries') or []


def _entries(raw, src, need_scene_word):
    return [{'id': e.get('id'), 'title': e.get('title'), 'duration': e.get('duration'), 'views': e.get('view_count'),
             'src': src, 'need_scene_word': need_scene_word} for e in raw if e]


def gather(sources, rng=random, searches=None, log=print):
    """Lists candidates from every channel (a random stretch of its uploads) and from a random set of searches,
    plus a random set of the big-cast searches (scenes where many people talk)."""
    found, notes = [], []
    for ch in sources.get('channels', []):
        start = ch.get('start') or rng.randint(1, max(1, ch.get('depth', 1000)))  # 'start': a fixed list (popular)
        take = ch.get('take', 200)
        try:
            raw = _flat(ch['url'], f'{start}:{start + take - 1}')
            found += _entries(raw, ch['name'], False)
            notes.append(f"{ch['name']} ({start}–{start + take - 1}): {len(raw)}")
        except Exception as e:  # noqa: BLE001 — one source failing doesn't stop the others
            notes.append(f"{ch['name']}: failed: {e}")
    queries = list(sources.get('searches', []))
    rng.shuffle(queries)
    searches = searches or sources.get('searches_per_run', 14)
    big = list(sources.get('big_searches', []))
    rng.shuffle(big)
    per = sources.get('search_results', 30)
    for q in queries[:searches] + big[:sources.get('big_searches_per_run', 0)]:
        try:
            raw = _flat(f'ytsearch{per}:{q}')
            found += _entries(raw, 'search: ' + q, True)
            notes.append(f'"{q}": {len(raw)}')
        except Exception as e:  # noqa: BLE001
            notes.append(f'"{q}": failed: {e}')
    for n in notes:
        log('  ' + n)
    return found, notes
