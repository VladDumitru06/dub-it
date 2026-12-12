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

# Not a scene from the film or show itself, or mostly music (music leaks into the voice track)
BAD_TITLE = re.compile(
    r"trailer|teaser|\breviews?\b|reaction|\breacts?\b|explained|compilation|supercut|\bedit\b|\bamv\b|"
    r"behind the scenes|featurette|(?<!job )\binterviews?\b|blooper|gag reel|\btop \d+|best of|every time|"
    r"analysis|breakdown|recap|#shorts?\b|\bshorts\b|podcast|soundtrack|music video|lyrics?\b|official video|"
    r"full movie|full episode|red carpet|\bpromo\b|first look|\bsongs?\b|\bsings?\b|singing|musical|\bdanc|"
    r"\bmusic\b|\branked\b|parody|opening credits|end credits|\bmontage\b|livestream",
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
    return title_ok(e.get('title'), e.get('need_scene_word', False))


def pick(entries, skip, n, rng=random):
    """Up to n videos, taking from each source in turn so one channel or search doesn't fill the batch."""
    groups, seen = {}, set()
    for e in entries:
        if e.get('id') in seen or not usable_entry(e, skip):
            continue
        seen.add(e['id'])
        groups.setdefault(e.get('src', '?'), []).append(e)
    for g in groups.values():
        rng.shuffle(g)
    order = list(groups)
    rng.shuffle(order)
    out = []
    while len(out) < n and any(groups[s] for s in order):
        for s in order:
            if groups[s] and len(out) < n:
                out.append(groups[s].pop())
    return out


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
    return [{'id': e.get('id'), 'title': e.get('title'), 'duration': e.get('duration'), 'src': src,
             'need_scene_word': need_scene_word} for e in raw if e]


def gather(sources, rng=random, searches=14, log=print):
    """Lists candidates from every channel (a random stretch of its uploads) and from a random set of searches."""
    found, notes = [], []
    for ch in sources.get('channels', []):
        start = rng.randint(1, max(1, ch.get('depth', 1000)))
        take = ch.get('take', 200)
        try:
            raw = _flat(ch['url'], f'{start}:{start + take - 1}')
            found += _entries(raw, ch['name'], False)
            notes.append(f"{ch['name']} (uploads {start}–{start + take - 1}): {len(raw)}")
        except Exception as e:  # noqa: BLE001 — one source failing doesn't stop the others
            notes.append(f"{ch['name']}: failed: {e}")
    queries = list(sources.get('searches', []))
    rng.shuffle(queries)
    per = sources.get('search_results', 30)
    for q in queries[:searches]:
        try:
            raw = _flat(f'ytsearch{per}:{q}')
            found += _entries(raw, 'search: ' + q, True)
            notes.append(f'"{q}": {len(raw)}')
        except Exception as e:  # noqa: BLE001
            notes.append(f'"{q}": failed: {e}')
    for n in notes:
        log('  ' + n)
    return found, notes
