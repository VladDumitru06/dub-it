"""Getting a YouTube video's details and audio: the download chain (PLAN.md section 8).

Each method is tried in turn. YouTube blocks GitHub's servers ("Sign in to confirm you're not a bot", tested
2026-12-11), so the method that works there is the one with cookies from a spare account (secret YT_COOKIES).
A method that gets blocked rests for a while; the rest times are kept on the server (/api/factory/status).
"""
import json
import os
import re
import subprocess
import tempfile
import time
from pathlib import Path

BGUTIL_HOME = os.environ.get('BGUTIL_HOME') or str(Path.home() / 'bgutil-ytdlp-pot-provider' / 'server')
REST_BLOCKED = 6 * 3600   # seconds a blocked method rests
REST_OTHER = 30 * 60      # after any other failure

BLOCKED = re.compile(r"confirm you.?re not a bot|HTTP Error 429|rate.?limit|try again later|"
                     r"cookies are no longer valid|account.*(terminated|suspended)", re.I)
VIDEO_GONE = re.compile(r"video unavailable|private video|has been removed|members.?only|join this channel|"
                        r"confirm your age|age.?restricted|inappropriate for some users|not available in your country|"
                        r"copyright|premieres in|live event will begin|this video is not available", re.I)

# yt-dlp's warning when YouTube has rotated the cookies (they were used in a browser that is still open, or
# Google signed the session out): the secret must be exported again.
COOKIES_DEAD = re.compile(r"cookies are no longer valid|likely been rotated|cookies.*(expired|invalid)", re.I)

ID_RE = re.compile(r'^[\w-]{11}$')
URL_RES = [
    re.compile(r'(?:youtube\.com|youtube-nocookie\.com)/(?:watch\?(?:.*&)?v=|embed/|shorts/|live/|v/)([\w-]{11})'),
    re.compile(r'youtu\.be/([\w-]{11})'),
]


class Blocked(Exception):
    """YouTube refused this download method (bot check, rate limit): try the next one."""


class VideoError(Exception):
    """The video itself can't be used (private, removed, age-limited, …): remember it as rejected."""


def video_id(text):
    """A YouTube video id from a URL or a bare id, or None."""
    text = text.strip()
    if ID_RE.match(text):
        return text
    for r in URL_RES:
        m = r.search(text)
        if m:
            return m.group(1)
    return None


def split_urls(text):
    """The workflow's input: one or more URLs separated by spaces, commas or new lines."""
    return [u for u in re.split(r'[\s,;]+', text or '') if u]


def classify(stderr):
    """'blocked', 'video' or 'other', from yt-dlp's error output."""
    errors = '\n'.join(l for l in stderr.splitlines() if 'ERROR' in l) or stderr
    if BLOCKED.search(errors):
        return 'blocked'
    if VIDEO_GONE.search(errors):
        return 'video'
    return 'other'


def first_error(stderr):
    """The first ERROR line (with the next line when the message continues there)."""
    lines = stderr.splitlines()
    for k, l in enumerate(lines):
        if l.startswith('ERROR'):
            if len(l.strip()) < 12 and k + 1 < len(lines):
                l = l.strip() + ' ' + lines[k + 1].strip()
            return l[:300]
    tail = [l for l in stderr.splitlines() if l.strip()]
    return (tail[-1] if tail else 'no output')[:300]


def tail(stderr, n=12):
    """The last lines of yt-dlp's output, for the log."""
    lines = [l for l in stderr.splitlines() if l.strip()]
    return '\n'.join('    | ' + l[:400] for l in lines[-n:])


_cookies = None


def _cookies_file():
    global _cookies
    if _cookies is None:
        fd, path = tempfile.mkstemp(suffix='.txt', prefix='ytc-')
        with os.fdopen(fd, 'w') as f:
            f.write(os.environ['YT_COOKIES'].strip() + '\n')
        os.chmod(path, 0o600)
        _cookies = path
    return _cookies


def methods():
    """The download chain, in order. A method with cookies only exists when the secret is set."""
    out = [{'name': 'dl:pot', 'label': 'yt-dlp + token plugin', 'args': lambda: []}]
    if os.environ.get('YT_COOKIES', '').strip():
        out.append({'name': 'dl:cookies', 'label': 'yt-dlp + token plugin + cookies', 'cookies': True,
                    'args': lambda: ['--cookies', _cookies_file()]})
    return out


def _ytdlp(args, timeout=300):
    # Warnings stay on: "cookies are no longer valid" is only a warning, and it is the reason for the block.
    base = ['yt-dlp', '--no-playlist', '--no-progress', '--retries', '3', '--socket-timeout', '30',
            '--extractor-args', f'youtubepot-bgutilscript:server_home={BGUTIL_HOME}']
    return subprocess.run(base + args, capture_output=True, text=True, timeout=timeout)


class Chain:
    """Runs the methods in order and remembers what happened, to save on the server afterwards."""

    def __init__(self, state=None, ignore_rest=False, log=print):
        self.state = state or {}  # name -> {'until': ms, ...} from GET /api/factory/status
        self.ignore_rest = ignore_rest
        self.rows = {}
        self.log = log
        self.cookies_dead = False  # yt-dlp said the YT_COOKIES were rotated or expired
        self.skip = set()  # methods not to try again in this run

    def _resting(self, name):
        until = (self.state.get(name) or {}).get('until') or 0
        return until > time.time() * 1000

    def _note(self, name, ok, err=None, rest=0):
        now = int(time.time() * 1000)
        row = {'name': name, 'until': now + rest * 1000 if rest else 0}
        if ok:
            row['ok'] = now
        else:
            row['failed'], row['err'] = now, (err or '')[:300]
        self.rows[name] = row
        self.state[name] = {'until': row['until']}

    def _check_cookies(self, m, stderr):
        if m.get('cookies') and COOKIES_DEAD.search(stderr or ''):
            self.cookies_dead = True

    def info(self, vid):
        """The video's details (yt-dlp -J) and the method that got them."""
        tried = []
        for m in methods():
            if m['name'] in self.skip:
                tried.append(f"{m['name']}: skipped")
                continue
            if not self.ignore_rest and self._resting(m['name']):
                tried.append(f"{m['name']}: resting")
                continue
            r = _ytdlp(m['args']() + ['-J', f'https://www.youtube.com/watch?v={vid}'], timeout=180)
            if r.returncode == 0:
                self._note(m['name'], True)
                return json.loads(r.stdout), m
            kind, err = classify(r.stderr), first_error(r.stderr)
            self.log(f"  {m['name']}: {kind}: {err}")
            self.log(tail(r.stderr))
            self._check_cookies(m, r.stderr)
            if kind == 'video':
                self._note(m['name'], True)  # the method works; the video doesn't
                raise VideoError(err)
            self._note(m['name'], False, err, REST_BLOCKED if kind == 'blocked' else REST_OTHER)
            tried.append(f"{m['name']}: {err}")
        raise Blocked('no download method worked: ' + ' | '.join(tried))

    def audio(self, info, m, out_dir):
        """Downloads the best audio with the method that got the details. Returns the file's path. If that fails,
        tries once more straight from the link (fresh stream addresses)."""
        out_dir = Path(out_dir)
        info_path = out_dir / 'info.json'
        info_path.write_text(json.dumps(info))
        out = ['-f', 'bestaudio/best', '-o', str(out_dir / 'source.%(ext)s')]
        attempts = [['--load-info-json', str(info_path)], [f"https://www.youtube.com/watch?v={info.get('id')}"]]
        for k, src in enumerate(attempts):
            r = _ytdlp(m['args']() + src + out, timeout=600)
            if r.returncode == 0:
                break
            kind, err = classify(r.stderr), first_error(r.stderr)
            self.log(f"  {m['name']} download ({'saved details' if k == 0 else 'link'}): {kind}: {err}")
            self.log(tail(r.stderr))
            self._check_cookies(m, r.stderr)
            if kind == 'video':
                raise VideoError(err)
            for p in out_dir.glob('source.*'):
                p.unlink(missing_ok=True)
        else:
            self._note(m['name'], False, err, REST_BLOCKED if kind == 'blocked' else REST_OTHER)
            raise Blocked(f"{m['name']} download: {err}")
        files = [p for p in out_dir.glob('source.*') if p.suffix not in ('.part', '.json', '.ytdl')]
        if not files:
            raise Blocked(f"{m['name']}: yt-dlp finished but no file")
        return files[0]


def prefetched(root, vid):
    """(details, method label, audio file) of a video the plan job already downloaded into root/<id>/, or None."""
    d = Path(root) / vid
    try:
        info = json.loads((d / 'info.json').read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None
    files = [p for p in d.glob('source.*') if p.suffix not in ('.part', '.json', '.ytdl')]
    if not files:
        return None
    m = d / 'method.txt'
    return info, (m.read_text(encoding='utf-8').strip() if m.exists() else 'yt-dlp'), files[0]


def usable(info, max_seconds):
    """None when the video can become scenes, otherwise why not."""
    d = info.get('duration') or 0
    if d < 30:
        return f'too short ({d:.0f} s)'
    if d > max_seconds:
        return f'too long ({d / 60:.1f} min; max {max_seconds / 60:.0f})'
    if info.get('playable_in_embed') is False:
        return 'embedding is turned off'
    if (info.get('age_limit') or 0) >= 18:
        return 'age-restricted'
    if info.get('live_status') not in (None, 'not_live', 'was_live'):
        return f"live ({info.get('live_status')})"
    if info.get('availability') not in (None, 'public', 'unlisted'):
        return f"availability: {info.get('availability')}"
    return None
