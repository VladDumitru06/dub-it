"""Talking to the site: /api/factory/* with the FACTORY_KEY (PLAN.md section 7)."""
import json
import os
import time

import requests

SITE = os.environ.get('SITE_URL', 'https://dub-it.pages.dev').rstrip('/')


def _headers():
    key = os.environ.get('FACTORY_KEY', '')
    if not key:
        raise RuntimeError('FACTORY_KEY is not set (GitHub secret)')
    return {'authorization': 'Bearer ' + key, 'user-agent': 'dub-it-factory/1.0'}


def _call(method, path, tries=3, timeout=60, **kw):
    last = None
    for attempt in range(tries):
        try:
            r = requests.request(method, SITE + path, headers=_headers(), timeout=timeout, **kw)
            if r.status_code < 500:
                if not r.ok:
                    raise RuntimeError(f'{method} {path}: HTTP {r.status_code}: {r.text[:300]}')
                return r.json()
            last = f'HTTP {r.status_code}: {r.text[:200]}'
        except requests.RequestException as e:
            last = str(e)
        time.sleep(5 * (attempt + 1))
    raise RuntimeError(f'{method} {path} failed: {last}')


def status():
    """The download chain's rest times: {name: {'until': ms, ...}}."""
    return _call('GET', '/api/factory/status').get('chain', {})


def save_status(rows):
    if rows:
        _call('POST', '/api/factory/status', json={'rows': rows})


def known(ids):
    return _call('POST', '/api/factory/known', json={'ids': ids})


def rate(titles):
    """(scores, cast): the AI's 0-10 per title for 'very famous and funny dialogue scene' and its guess of how many
    people talk (a list with None where it didn't say), or (None, None) when it is busy."""
    r = _call('POST', '/api/factory/rate', json={'titles': titles}, timeout=90)
    return r.get('scores'), r.get('cast')


def redo_ai(limit=2):
    """Scenes saved while the AI was busy get their names: {fixed, still, left}."""
    return _call('POST', '/api/factory/redo-ai', json={'limit': limit}, timeout=150, tries=1)


def redo_all_ai(log=print, rounds=8, patience=0, wait=65, minutes=None):
    """Calls redo_ai until nothing is left or a round fixes nothing. With `patience`, a round that fixes nothing
    (the free AI services allow only so many words a minute) is followed by a `wait`-second pause and another
    try, up to `patience` times in a row; `minutes` caps the whole thing. Never raises."""
    fixed, idle, left = 0, 0, None
    end_by = time.time() + minutes * 60 if minutes else None
    for _ in range(rounds):
        try:
            r = redo_ai()
            got, left = len(r.get('fixed', [])), r.get('left')
        except Exception as e:  # noqa: BLE001
            log(f'  redo-ai: {e}')
            got = 0
        fixed += got
        if left == 0:
            break
        if got:
            idle = 0
            continue
        if idle >= patience or (end_by and time.time() + wait > end_by):
            break
        idle += 1
        log(f'  redo-ai: nothing named this round ({fixed} so far, {left if left is not None else "?"} waiting); trying again in {wait} s')
        time.sleep(wait)
    log(f"  redo-ai: {fixed} fixed, {left if left is not None else '?'} still waiting for the AI")
    return fixed, left


def reject(video_id, reason):
    return _call('POST', '/api/factory/reject', json={'videoId': video_id, 'reason': reason[:300]})


def reject_many(items):
    """items: [(video_id, reason)]. Sent 500 at a time."""
    for k in range(0, len(items), 500):
        _call('POST', '/api/factory/reject', json={'videos': [{'videoId': v, 'reason': r[:300]} for v, r in items[k:k + 500]]})


def scene(data, bg_path, voice_path):
    """Uploads one scene. The server names the characters (that can take a minute).
    Re-sending the same scene is safe: the server answers with the one it already has."""
    with open(bg_path, 'rb') as bg, open(voice_path, 'rb') as voice:
        files = {
            'scene': ('scene.json', json.dumps(data).encode(), 'application/json'),
            'bg': ('bg.m4a', bg.read(), 'audio/mp4'),
            'voice': ('voice.m4a', voice.read(), 'audio/mp4'),
        }
    return _call('POST', '/api/factory/scene', files=files, timeout=150)
