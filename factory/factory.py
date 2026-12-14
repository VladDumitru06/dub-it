"""The scene factory. Runs on GitHub Actions (.github/workflows/factory.yml), never on a home PC.

    python factory/factory.py add "<YouTube URL> [<URL> …]" [--budget 45m] [--skip-rejected]
    python factory/factory.py plan [--urls "<URLs>"] [--runners 4] [--minutes 100]   (prints the workflow's job list)

For each video: details → audio → remove voices → who says what → find scenes → voice-leak test → encode →
upload. Videos that give no scene are remembered as rejected. A summary with a preview link for each new scene
goes to the run's summary page. PLAN.md section 8.
"""
import argparse
import json
import os
import shutil
import sys
import tempfile
import time
import traceback
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import cut  # noqa: E402
import fetch  # noqa: E402
from lines import apply_voices, assign_speakers, label_agreement, words_to_lines  # noqa: E402

SITE = os.environ.get('SITE_URL', 'https://dub-it.pages.dev').rstrip('/')
MAX_MANUAL_SECONDS = 600  # a pasted URL may be up to 10 minutes long
LEAK_MAX = 2              # more words than this heard in a background track = voices leaked
MIN_WORDS = 40            # fewer words in the whole clip, or fewer than MIN_TALK words a second: not a conversation
MIN_TALK = 0.5            # (checked before the slow speaker step, so action clips and songs cost less)
COMPARE_LEFT = int(os.environ.get('DIAR_COMPARE') or 0)  # videos on which to also run pyannote's default 1 s step
ROFORMER_TRIES = 0        # BS-RoFormer: off. On 3 videos it never fixed a leak (31 → 49 words, 4 → 33) and took 20-30 min each
PREFETCH = Path(os.environ.get('PREFETCH_DIR') or 'prefetch')  # the plan job's downloads: prefetch/<id>/
PREFETCH_GAP = 3          # seconds between videos when the plan job downloads: one address, slowly, kinder to the cookies
PREFETCH_MINUTES = 30     # the plan job stops downloading the runners' videos after this long
POOL_MINUTES = 40         # ... and extra videos for later runs (while the cookies work) after this long in all
PREFETCH_BLOCKS = 3       # ... or after this many blocked videos in a row (expired cookies)


def log(*a):
    print(*a, flush=True)


def code(text):
    """Text as inline code in the summary, so <…> in error messages isn't taken for HTML."""
    return '`' + str(text).replace('`', "'").replace('\n', ' ') + '`'


def parse_budget(text):
    text = str(text).strip().lower()
    if text.endswith('m'):
        return float(text[:-1]) * 60
    if text.endswith('h'):
        return float(text[:-1]) * 3600
    return float(text)


class Report:
    """What happened to each video, as Markdown for the run's summary page."""

    def __init__(self):
        self.parts = []
        self.notes = []  # warnings shown above the videos
        self.made = 0
        self.crashed = 0

    def _append(self, text):
        path = os.environ.get('GITHUB_STEP_SUMMARY')
        if path:
            with open(path, 'a', encoding='utf-8') as f:
                f.write(text + '\n')

    def video(self, vid, title, lines):
        """One video's section, written at once: a runner that is cancelled or times out keeps what it did."""
        head = f'### [{title or vid}](https://www.youtube.com/watch?v={vid})'
        part = head + '\n\n' + '\n'.join(lines) + '\n'
        self.parts.append(part)
        log('\n' + part)
        self._append(part)

    def write(self):
        text = f'## Make scenes: {self.made} new scene(s) from {len(self.parts)} video(s)\n\n' + ''.join(n + '\n\n' for n in self.notes)
        log('\n' + text)
        self._append(text)


COOKIES_DEAD_NOTE = ('> [!WARNING]\n> **YT_COOKIES has expired** (YouTube rotated the cookies). Export new ones from the spare '
                     'Google account: open a private window, sign in to YouTube, export cookies.txt, close the private '
                     'window, then replace the YT_COOKIES secret.')


class Reject(Exception):
    """The video gives no usable scene: remember it on the server so it isn't tried again."""


def process(vid, chain, work, rep):
    """Turns one video into scenes. Fills rep['title'] and adds Markdown lines to rep['lines']. Returns the number
    of scenes made."""
    import audio
    import separate
    import transcribe
    import upload

    t = {'start': time.time()}

    def lap(name):
        t[name] = time.time() - t['start']
        t['start'] = time.time()

    out = rep['lines']
    pre = fetch.prefetched(PREFETCH, vid)
    if pre:
        info, label, src = pre
        label += ', downloaded by the plan job'
    else:
        info, method = chain.info(vid)
        label = method['label']
    title, channel = info.get('title') or vid, info.get('channel') or info.get('uploader') or ''
    rep['title'] = title
    out.append(f"- {channel} · {(info.get('duration') or 0) / 60:.1f} min · details via {label}")
    why = fetch.usable(info, MAX_MANUAL_SECONDS)
    if why:
        raise Reject(why)
    if not pre:
        src = chain.audio(info, method, work)
    wav = audio.to_wav(src, work / 'source.wav')
    duration = audio.duration(wav)
    lap('download')
    log(f'  audio: {duration:.1f} s')

    dialogue, background = separate.htdemucs(wav, work)
    lap('voices removed (htdemucs)')

    audio16 = transcribe.load16k(dialogue)
    lang, words = transcribe.words(audio16)
    lap('words (WhisperX)')
    if len(words) < MIN_WORDS or len(words) / max(duration, 1.0) < MIN_TALK:
        out.append(f'- language **{lang}** · {len(words)} words in {duration:.0f} s')
        raise Reject(f'too little talk: {len(words)} words in {duration:.0f} s')
    normal, exclusive = transcribe.speakers(audio16)
    lap('speakers (pyannote)')
    assign_speakers(words, exclusive)
    global COMPARE_LEFT
    if COMPARE_LEFT > 0:
        COMPARE_LEFT -= 1
        fast = t['speakers (pyannote)']
        _, ex1 = transcribe.speakers(audio16, step=1.0)
        lap('speakers again (pyannote, 1 s step)')
        w1 = assign_speakers([dict(w) for w in words], ex1)
        agree = label_agreement([w['spk'] for w in words], [w['spk'] for w in w1])
        k_fast, k_slow = len({s for *_, s in exclusive}), len({s for *_, s in ex1})
        note = (f'diarization check: {transcribe.DIAR_STEP:g} s step {fast:.0f} s, 1 s step {t["speakers again (pyannote, 1 s step)"]:.0f} s; '
                f'{(agree or 0):.0%} of words agree; {k_fast} vs {k_slow} speakers')
        out.append('- ' + note)
        log('  ' + note)
    lines = words_to_lines(words)
    spk = sorted({l['spk'] for l in lines if l['spk'] is not None})
    out.append(f'- language **{lang}** · {len(words)} words · {len(lines)} lines · {len(spk)} speakers')
    log(f'  {lang}: {len(words)} words, {len(lines)} lines, {len(spk)} speakers')

    # Voiceprints of each line's sentences: two people in one line, or one person as two speakers.
    voices = None
    try:
        prints = transcribe.voiceprints(audio16, [p for l in lines for p in l['parts']])
        voices = apply_voices(lines, prints)
        usable = sum(1 for p in prints if p)
        log(f'  voiceprints: {usable} of {len(prints)} sentences')
        out.append(f'- voiceprints for {usable} of {len(prints)} sentences')
    except Exception as e:  # noqa: BLE001 — the scene can still be made, but say the check didn't run
        traceback.print_exc()
        out.append(f'- ⚠ voice check skipped: {code(f"{type(e).__name__}: {str(e)[:200]}")}')
    lap('voiceprints')

    # Each speaker's voice pitch: a hint for the AI naming them (high voice: usually a woman or a child).
    try:
        import pitch
        pitches = pitch.speaker_pitches(audio16, lines)
        log('  pitch: ' + ', '.join(f'{s} {f:.0f} Hz' if f else f'{s} ?' for s, f in sorted(pitches.items(), key=lambda x: str(x[0]))))
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        pitches = {}
        out.append(f'- ⚠ pitch skipped: {code(f"{type(e).__name__}: {str(e)[:200]}")}')

    good, why = cut.find(lines, normal, duration, voices)
    if why:
        out.append('- windows turned down: ' + ', '.join(f'{cut.REASONS.get(k, k)} ×{n}' for k, n in sorted(why.items(), key=lambda x: -x[1])))
    if not good:
        raise Reject('no scene: ' + (max(why, key=why.get) if why else 'no windows of 20-75 s (120 s with 5+ roles) with pauses at both ends'))
    out.append(f'- {len(good)} possible scene(s)')

    tries = {'roformer': 0}

    def leak_ok(w):
        n, heard = transcribe.leak_words(background, w['a'], w['b'], lang)
        w.update(leak=n, heard=heard, sep='htdemucs', bg=(background, w['a'], w['b']))
        if n <= LEAK_MAX:
            return True
        if tries['roformer'] >= ROFORMER_TRIES:
            w['why'] = f'voices leak ({n} words: "{heard[:60]}")' + ('; BS-RoFormer already tried on this video' if ROFORMER_TRIES else '')
            return False
        tries['roformer'] += 1
        log(f"  {w['a']:.1f}-{w['b']:.1f}: {n} words leak ({heard}); trying BS-RoFormer")
        a2, b2 = max(0.0, w['a'] - 2), min(duration, w['b'] + 2)
        tag = f"{int(w['a'] * 10)}"
        try:
            seg = audio.cut_wav(wav, a2, b2, work / f'seg-{tag}.wav')
            inst = separate.bs_roformer(seg, work / f'rof-{tag}')
            n2, heard2 = transcribe.leak_words(inst, w['a'] - a2, w['b'] - a2, lang)
        except Exception as e:  # noqa: BLE001
            w['why'] = f'voices leak ({n} words) and BS-RoFormer failed: {e}'
            return False
        if n2 <= LEAK_MAX:
            w.update(leak=n2, heard=heard2, sep='bs_roformer', bg=(inst, w['a'] - a2, w['b'] - a2))
            return True
        w['why'] = f'voices leak: {n} words, {n2} after BS-RoFormer ("{heard2[:80]}")'
        return False

    tested = []

    def accept(w):
        tested.append(w)
        return leak_ok(w)

    chosen = cut.pick(good, accept)
    lap('leak tests')
    for w in tested:
        if w not in chosen:
            out.append(f"- ✗ {w['a']:.1f}–{w['b']:.1f} s: {w.get('why', 'turned down')}")
    made = 0
    for k, w in enumerate(chosen):
        bg_src, bg_a, bg_b = w['bg']
        bg = audio.encode_m4a(bg_src, bg_a, bg_b, work / f'bg-{k}.m4a', bitrate='96k', channels=2)
        voice = audio.encode_m4a(dialogue, w['a'], w['b'], work / f'voice-{k}.m4a', bitrate='64k', channels=1, fade=0.05)
        sl = cut.scene_lines(lines, w)
        for l in sl:
            l['gain'] = round(audio.rms(dialogue, w['a'] + l['t0'], w['a'] + l['t1']), 4)
        checks = {key: w[key] for key in ('leak', 'heard', 'sep', 'overlap', 'speech', 'conf', 'share', 'changes', 'score', 'roles', 'speakers', 'split', 'mix', 'same') if key in w}
        data = {
            'source': 'yt', 'videoId': vid, 'start': w['a'], 'end': w['b'], 'lang': lang,
            'video': {'title': title, 'channel': channel, 'duration': info.get('duration'),
                      'description': (info.get('description') or '')[:4000]},
            'lines': sl, 'checks': checks,
            'pitch': [round(pitches[s], 1) if pitches.get(s) else None for s in cut.scene_order(lines, w)],
            'voices': [str(s) for s in cut.scene_order(lines, w)],  # clip-wide labels: scenes of one clip share names
            'context': cut.clip_context(lines, w),
        }
        res = upload.scene(data, bg, voice)
        made += 1
        kb = (bg.stat().st_size + voice.stat().st_size) // 1024
        if res.get('dup'):
            out.append(f"- = {w['a']:.1f}–{w['b']:.1f} s already a scene: [{res['id']}]({SITE}/dev.html?scene={res['id']})")
            continue
        names = ', '.join(res.get('chars') or [])
        out.append(f"- ✅ **[{res.get('title')}]({SITE}/dev.html?scene={res['id']})** · {w['a']:.1f}–{w['b']:.1f} s ({w['b'] - w['a']:.0f} s) · "
                   f"{res.get('n')} roles of {res.get('speakers')} ({names}) · leak {w['leak']} ({w['sep']}) · "
                   f"overlap {w.get('overlap', 0):.0%} · conf {w.get('conf', 0):.2f} · voices mix {w.get('mix', '–')} same {w.get('same', '–')} · "
                   f"{kb} KB" + (' · ⏳ AI busy: the names come later' if res.get('status') == 'ai' else ''))
        log(f"  scene {res['id']}: {res.get('title')}")
    lap('encode + upload')
    del t['start']
    out.append('- time: ' + ' · '.join(f'{k} {v:.0f} s' for k, v in t.items()))
    if not made:
        raise Reject('every possible scene failed the voice-leak test')
    return made


def add(urls, budget, skip_rejected=False):
    import upload

    end_by = time.time() + budget
    report = Report()
    ids, bad = [], []
    for u in fetch.split_urls(urls):
        vid = fetch.video_id(u)
        (ids if vid else bad).append(vid or u)
    for u in bad:
        report.video(u, u, ['- ✗ not a YouTube video link'])
    ids = list(dict.fromkeys(ids))
    if not ids:
        report.write()
        return 1 if bad else 0
    if not os.environ.get('HF_TOKEN'):
        raise SystemExit('HF_TOKEN is not set: add the GitHub secret (a Hugging Face read token).')
    import transcribe
    transcribe.check_access()

    known = upload.known(ids)
    chain = fetch.Chain(upload.status(), ignore_rest=True, log=log)  # a pasted URL tries every method
    for vid in ids:
        rep = {'title': vid, 'lines': []}
        out = rep['lines']
        if vid in known.get('used', []):
            report.video(vid, vid, ['- already has scenes; skipped'])
            continue
        if skip_rejected and vid in known.get('rejected', []):
            report.video(vid, vid, ['- rejected before; skipped'])
            continue
        if time.time() > end_by:
            report.video(vid, vid, ['- skipped: the run is out of time; paste it again'])
            continue
        work = Path(tempfile.mkdtemp(prefix=vid + '-'))
        log(f'\n=== {vid}')
        try:
            report.made += process(vid, chain, work, rep)
        except (Reject, fetch.VideoError) as e:
            out.append(f'- ✗ **rejected:** {code(e)}')
            upload.reject(vid, str(e))
        except fetch.Blocked as e:
            out.append(f'- ✗ **download blocked:** {code(e)}')
        except Exception as e:  # noqa: BLE001 — our own bug: say so, don't reject the video
            traceback.print_exc()
            out.append(f'- 💥 **crashed:** {code(f"{type(e).__name__}: {str(e)[:300]}")} (see the log)')
            report.crashed += 1
        finally:
            shutil.rmtree(work, ignore_errors=True)
        report.video(vid, rep['title'], out)
    if chain.cookies_dead:
        report.notes.append(COOKIES_DEAD_NOTE)
    fixed, left = upload.redo_all_ai(log)
    if fixed or left:
        report.notes.append(f'AI: {fixed} waiting scene(s) named now; {left if left is not None else "?"} still waiting.')
    try:
        upload.save_status(list(chain.rows.values()))
    except Exception as e:  # noqa: BLE001
        log(f'could not save the download chain state: {e}')
    report.write()
    return 1 if report.crashed else 0


def pool_entries():
    """Videos downloaded by earlier runs and not made yet (the workflow puts their audio into PREFETCH first)."""
    out = []
    for d in sorted(PREFETCH.iterdir()) if PREFETCH.is_dir() else []:
        got = fetch.prefetched(PREFETCH, d.name)
        if got:
            info = got[0]
            out.append({'id': d.name, 'title': info.get('title'), 'duration': info.get('duration'),
                        'views': info.get('view_count'), 'src': 'downloaded by an earlier run', 'pool': True})
    return out


def drop_from_pool(vids):
    for vid in vids:
        shutil.rmtree(PREFETCH / vid, ignore_errors=True)


def prefetch(vids, lines, extra=()):
    """Downloads the videos' audio into PREFETCH/<id>/, from this one job, one video at a time. The runners then never
    touch YouTube: four runners using the same cookies from four addresses at once got them revoked within hours.
    Videos already there (left by an earlier run) aren't downloaded again; unusable videos are rejected. While the
    cookies still work, it then downloads `extra` videos for later runs (cookies only last hours). Returns the
    videos of `vids` that are ready, in order, and how many `extra` videos it downloaded."""
    import upload

    chain = fetch.Chain(upload.status(), ignore_rest=True, log=log)
    start = time.time()
    ready, got, pooled, rejected, blocked, streak, stopped = [], 0, 0, [], [], 0, ''
    for k, u in enumerate(list(vids) + list(extra)):
        for_runners = k < len(vids)
        vid = fetch.video_id(u)
        if not vid:
            lines.append(f'- not a YouTube video link: {code(u)}')
            continue
        if fetch.prefetched(PREFETCH, vid):
            if for_runners:
                ready.append(vid)
            continue
        if stopped:
            continue
        if time.time() > start + (PREFETCH_MINUTES if for_runners else POOL_MINUTES) * 60:
            stopped = f'out of time after {PREFETCH_MINUTES if for_runners else POOL_MINUTES} min'
            continue
        d = PREFETCH / vid
        d.mkdir(parents=True, exist_ok=True)
        try:
            info, m = chain.info(vid)
            why = fetch.usable(info, MAX_MANUAL_SECONDS)
            if why:
                raise fetch.VideoError(why)
            chain.audio(info, m, d)
            (d / 'method.txt').write_text(m['label'], encoding='utf-8')
            if for_runners:
                ready.append(vid)
                got += 1
            else:
                pooled += 1
            streak = 0
            log(f'  {vid}: downloaded ({m["label"]})')
            if m.get('cookies') and (chain.rows.get('dl:pot') or {}).get('failed'):
                chain.skip.add('dl:pot')  # GitHub's address is blocked without cookies: don't ask YouTube twice a video
        except fetch.VideoError as e:
            shutil.rmtree(d, ignore_errors=True)
            rejected.append(f'{vid} ({str(e)[:80]})')
            upload.reject(vid, str(e))
        except fetch.Blocked as e:
            shutil.rmtree(d, ignore_errors=True)
            blocked.append(vid)
            streak += 1
            log(f'  {vid}: blocked: {str(e)[:200]}')
            if streak >= PREFETCH_BLOCKS:
                stopped = f'{streak} videos in a row were blocked'
        except Exception as e:  # noqa: BLE001 — a timeout or our own bug: skip this video, keep going
            shutil.rmtree(d, ignore_errors=True)
            blocked.append(vid)
            log(f'  {vid}: failed: {type(e).__name__}: {str(e)[:200]}')
        time.sleep(PREFETCH_GAP)
    lines.append(f'\n**Ready: {len(ready)}** ({len(ready) - got} downloaded by an earlier run, {got} downloaded now)'
                 + (f'; {pooled} more downloaded for later runs' if pooled else '')
                 + (f'; downloads stopped: {stopped}' if stopped else '') + '.')
    if rejected:
        lines.append('- rejected: ' + ' · '.join(rejected))
    if blocked:
        lines.append(f'- blocked: {len(blocked)} (left for a later run)')
    if chain.cookies_dead:
        lines.append('\n' + COOKIES_DEAD_NOTE)
    try:
        upload.save_status(list(chain.rows.values()))
    except Exception as e:  # noqa: BLE001
        log(f'could not save the download chain state: {e}')
    return ready, pooled


def plan(urls, runners, minutes):
    """The workflow's job list. Pasted URLs: one job. Otherwise find clips automatically and share them out
    between `runners` jobs of `minutes` each. Writes 'matrix' and 'timeout' to GITHUB_OUTPUT (or prints them)."""

    import find
    import upload

    lines = []
    fixed, left = upload.redo_all_ai(log)
    if fixed or left:
        lines.append(f'AI: {fixed} waiting scene(s) named now; {left if left is not None else "?"} still waiting.')
    if urls.strip():
        lines.append(f'Pasted links: {len(fetch.split_urls(urls))}')
        ready, _ = prefetch(fetch.split_urls(urls), lines)
        jobs = [{'part': 1, 'ids': ' '.join(ready), 'budget': 45, 'auto': False}] if ready else []
        timeout = 75
    else:
        runners = max(0, min(int(runners), 10))  # 0: only download videos for later runs, while the cookies work
        minutes = max(20, min(int(minutes), 300))
        want = find.videos_per_runner(minutes) * runners
        more = want or find.videos_per_runner(minutes) * 4  # the extra batch downloaded for later runs
        pool = pool_entries()
        found, notes = find.gather(find.load_sources(), log=log)
        entries = pool + found  # the pool first: a video both listed and downloaded counts as downloaded
        ids = list(dict.fromkeys(e['id'] for e in entries if e.get('id')))
        skip = set()
        for k in range(0, len(ids), 400):
            kn = upload.known(ids[k:k + 400])
            skip.update(kn.get('used', []))
            skip.update(kn.get('rejected', []))
        cands = find.candidates(entries, skip)
        scores, casts = {}, {}
        for k in range(0, min(len(cands), 2000), 100):  # the AI rates the titles: very famous and funny
            chunk = cands[k:k + 100]
            try:
                got, cast = upload.rate([e.get('title') or '' for e in chunk])
            except Exception as e:  # noqa: BLE001 — no rating: go by views only
                log(f'  rating failed: {e}')
                got, cast = None, None
            if got:
                scores.update({e['id']: s for e, s in zip(chunk, got)})
            if got and cast and len(cast) == len(chunk):
                casts.update({e['id']: c for e, c in zip(chunk, cast) if isinstance(c, int) and c > 0})
        good = find.apply_scores(cands, scores, casts)
        low = [(v, f'not famous and funny enough ({s}/10 from the AI)') for v, s in scores.items() if s < find.MIN_SCORE]
        try:  # remembered as rejected, so the same titles aren't rated again every run (the AI has a daily limit)
            upload.reject_many(low)
        except Exception as e:  # noqa: BLE001
            log(f'  could not save the low ratings: {e}')
        keep = {e['id'] for e in good}
        drop_from_pool(e['id'] for e in pool if e['id'] not in keep)  # made, rejected, or not famous and funny enough
        from_pool = find.best_first([e for e in good if e.get('pool')])[:want]
        new = find.pick([e for e in good if not e.get('pool')], skip, want - len(from_pool) + more)
        picked = from_pool + new[:want - len(from_pool)]
        extra = new[want - len(from_pool):]  # downloaded for later runs while the cookies work
        lines.append(f'{len(pool)} video(s) left by earlier runs, {len(from_pool)} still wanted. '
                     f'Listed {len(ids)} videos ({len(skip)} already made or rejected); {len(cands)} with '
                     f'{find.MIN_VIEWS:,}+ views (or views unknown); the AI rated {len(scores)} and '
                     f'{sum(1 for s in scores.values() if s >= find.MIN_SCORE)} scored {find.MIN_SCORE}+ for "very famous and funny"; '
                     f'{sum(1 for e in good if (e.get("cast") or 0) >= find.BIG_CAST)} of those with {find.BIG_CAST}+ people talking (they go first).')
        lines += ['- ' + n for n in notes]
        if not picked and not extra:
            raise SystemExit('No new clips found: add searches or channels to factory/sources.json.')
        ready, pooled = prefetch([e['id'] for e in picked], lines, extra=[e['id'] for e in extra])
        by_id = {e['id']: e for e in picked}
        parts = find.split(ready, find.runners_for(len(ready), runners, minutes)) if runners else []
        jobs = [{'part': i + 1, 'ids': ' '.join(p), 'budget': minutes, 'auto': True} for i, p in enumerate(parts)]
        timeout = minutes + 35
        for i, p in enumerate(parts):
            lines.append(f'\n**Runner {i + 1}:** ' + ' · '.join(
                f"[{(by_id[v].get('title') or v)[:60].replace('[', '(').replace(']', ')')}](https://www.youtube.com/watch?v={v})"
                + (f" ({by_id[v]['score']}/10)" if 'score' in by_id[v] else '') for v in p))
    got = sum(len(j['ids'].split()) for j in jobs)
    stored = len(pool_entries())  # all the audio handed on (artifact "audio"): this run's and later runs'
    out = {'matrix': json.dumps({'include': jobs}), 'timeout': str(timeout), 'count': str(got), 'stored': str(stored)}
    path = os.environ.get('GITHUB_OUTPUT')
    if path:
        with open(path, 'a', encoding='utf-8') as f:
            for k, v in out.items():
                f.write(f'{k}={v}\n')
    summary = os.environ.get('GITHUB_STEP_SUMMARY')
    if summary:
        with open(summary, 'a', encoding='utf-8') as f:
            f.write('## Plan\n\n' + '\n'.join(lines) + '\n')
    log('\n'.join(lines))
    log(json.dumps(out, indent=1))
    if not urls.strip() and not runners:
        lines_done = f'Download only: {pooled} video(s) downloaded for later runs; {stored} kept in all.'
        log(lines_done)
        if summary:
            with open(summary, 'a', encoding='utf-8') as f:
                f.write('\n' + lines_done + '\n')
        if not pooled:
            print('::error::No video could be downloaded. See the summary.')
            return 1
        return 0
    if not got:
        print('::error::No video could be downloaded, so no runner was started. See the summary.')
        return 1
    return 0


def main():
    p = argparse.ArgumentParser(description='Dub It scene factory')
    sub = p.add_subparsers(dest='cmd', required=True)
    a = sub.add_parser('add', help='turn pasted YouTube URLs into scenes')
    a.add_argument('urls', nargs='+')
    a.add_argument('--budget', default='45m', help='stop starting new videos after this long (e.g. 45m)')
    a.add_argument('--skip-rejected', action='store_true', help='skip videos rejected before (automatic runs)')
    sub.add_parser('redo-ai', help='name the characters of the scenes that wait for the AI')
    pl = sub.add_parser('plan', help="the workflow's job list: pasted URLs, or clips found automatically")
    pl.add_argument('--urls', default='')
    pl.add_argument('--runners', default='4')
    pl.add_argument('--minutes', default='100')
    args = p.parse_args()
    if args.cmd == 'add':
        sys.exit(add(' '.join(args.urls), parse_budget(args.budget), args.skip_rejected))
    if args.cmd == 'plan':
        sys.exit(plan(args.urls, args.runners, args.minutes))
    if args.cmd == 'redo-ai':
        import upload
        fixed, left = upload.redo_all_ai(log, rounds=1000, patience=8, minutes=40)
        msg = f'AI: {fixed} waiting scene(s) named; {left if left is not None else "?"} still waiting.'
        log(msg)
        summary = os.environ.get('GITHUB_STEP_SUMMARY')
        if summary:
            with open(summary, 'a', encoding='utf-8') as f:
                f.write(msg + '\n')


if __name__ == '__main__':
    main()
