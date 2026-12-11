# Dub It: implementation plan

This is the build guide for the game. Read it before starting any phase, and update it when a decision changes.

## 1. The game in one paragraph

Players open the site on their phones and join a room. The game picks a movie or YouTube scene with **exactly as many speaking characters as there are players** (2–8), and each player is given one character. Everyone watches the original scene first. Then each player records their character's lines, line by line, in time with the video. While recording, a player can **listen back** to each take and to all their lines together, redo anything, and **submit** when happy. When everyone has submitted, the **premiere** plays the scene with the original voices removed and the players' recordings in their place.

### Decisions already made (by Vlad, 2026-12-11)

| Topic | Decision |
|---|---|
| Name | **Dub It**. Repo `VladDumitru06/dub-it` (private), site https://dub-it.pages.dev |
| Video | **Embedded YouTube**, muted, with a separate **"voices removed" audio track** played in sync |
| Scenes | **Found and processed automatically**, with no human picking or reviewing |
| Where processing runs | **Online only, never on Vlad's PC.** A nightly **GitHub Actions** job (the "factory") |
| Line language | Original text plus an AI-written **Romanian translation**; the host picks per room |
| Hub (vlads-games.pages.dev) | Add the card **only once the game is playable** |
| Use | Non-commercial, just for fun with friends |

## 2. Architecture

```
 phones / TV ──► dub-it.pages.dev (Cloudflare Pages)
                 ├─ public/            static site (vanilla JS, no build step)
                 ├─ functions/api/*    Pages Functions → lib/api.js
                 │    ├─ D1  dub-it-db     rooms (long-poll state) + scenes catalog + ai rest times
                 │    ├─ R2  dub-it-media  scenes/<id>/bg.m4a  +  rec/<room>/... (1-day lifecycle)
                 │    └─ AI  Workers AI + free provider chain (lib/ai.js from Impostor)
                 └─ YouTube IFrame API (video only, muted)

 GitHub Actions (nightly cron + manual "add this URL")
   factory/ (Python, CPU): find clip → download audio → remove voices → who-says-what
            → cut scenes → quality checks → POST /api/factory/scene (Bearer FACTORY_KEY)
```

### What to reuse from the other games

| From | What | Where |
|---|---|---|
| Impostor `C:\Users\Game\impostor` | Pages + Functions layout, `handle()` entry point | `functions/api/[[path]].js` (already copied) |
| Impostor | Rooms in D1: `rooms(code, version, state, updated)`, `mutate()` with optimistic versions, long-poll `/api/state` (18 s window, 500 ms checks, 40 queries max), `/api/action` with a `turn` guard, `json()`, `HttpError`, `rid()`, `makeCode()`, `cleanName()`, `shuffle()`, 24 h room cleanup | `lib/api.js` |
| Impostor | The free AI chain (Cloudflare → Groq → Gemini → OpenRouter → OVH → Pollinations, with rest times in D1 table `ai`), `ask(env, system, user, opts)` | copy `lib/ai.js` as is |
| Impostor | Test style: plain `node:assert`, mock D1 matching exact SQL, mock fetch, `handle()` called directly | `test/` (started: `test/mocks.mjs`) |
| Backwards `C:\Users\Game\esrever\src\index.html` | Screen pattern `hostSpec()`/`playerSpec()` → `{key, build}`, screens `{el, update(st), destroy}`; helpers `h()`, `add()`, `toast()`, `avatar()`, `qrImg()`, `confirmBtn()`, `ensureChrome()`, `setOnline()`, `nap()`, `Wake` | `public/app.js` |
| Backwards | Mic: `Mic` picker (localStorage `bg:mic` → use `dubit:mic`), `Rec` (raw PCM, `{echoCancellation:false, noiseSuppression:false, autoGainControl:false}`), `resample()` (windowed sinc), `Snd.encodeWav()`/`parseWav()`, `Snd.unlock()` for iOS, `micError()` | `public/rec.js` |
| Backwards | Join flow: `/?join=CODE`, QR code, rejoin with `{playerId, token}` from localStorage, TV host screen with `hostToken` | `public/app.js` |
| Backwards / Impostor | CSS: Fredoka, purple gradient, `.btn` (+ `.primary`, `.rec` pulse), `.card`, `.meter`, `.chip`, phone-first `.wrap` (max 520 px), TV grid | `public/style.css` |
| Guess the Song `C:\Users\Game\Desktop\guess-the-song-web\guess-the-song-web` | Loading the YouTube IFrame API (`public/js/app.js` ~line 733), `seekTo` handling | `public/yt.js` |

Romanian UI text: plain everyday Romanian, short sentences, imperative ("apasă", "alege"). Reuse wording from Guess the Song's `public/js/lang/ro.js` for common labels.

### Files (target layout)

```
public/
  index.html        shell: loads YouTube API lazily, app.js as module
  app.js            screens: landing, lobby, casting, watch, record, waiting, premiere
  i18n.js           RO/EN string table + t(key, vars)
  yt.js             YouTube IFrame API loader + small player wrapper
  scene-player.js   the sync engine (video + background + recordings + subtitles)
  rec.js            mic picker, recorder (AudioWorklet), resample, WAV encode/parse, auto-align
  rec-worklet.js    AudioWorkletProcessor that posts PCM chunks
  style.css
  dev.html          scene preview for testing (?scene=<id>)
lib/
  api.js            router: handle(request, env, ctx)
  rooms.js          room state, actions, long poll
  scenes.js         scenes table, picking, reports, media route
  factory-api.js    /api/factory/* (needs, known, ideas, scene, status)
  ai.js             copied from Impostor
functions/api/[[path]].js
factory/            Python scene maker (runs on GitHub Actions)
  factory.py        CLI: run | add <url>
  fetch.py          download chain
  separate.py       voice removal
  transcribe.py     WhisperX + diarization → lines
  cut.py            scene windows + quality checks
  upload.py         talks to /api/factory/*
  sources.json      clip channels / playlists to draw random videos from
  requirements.txt
test/
  api-test.mjs, mocks.mjs, factory fixtures
.github/workflows/
  deploy.yml        test → pages deploy → health check   (done)
  factory.yml       nightly scene maker                  (phase 1)
```

## 3. Data

### D1 tables

```sql
CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, version INTEGER NOT NULL, state TEXT NOT NULL, updated INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS scenes (
  id TEXT PRIMARY KEY,          -- short random id, also the R2 folder
  source TEXT NOT NULL,         -- 'yt' | 'ia' (Internet Archive)
  video_id TEXT NOT NULL,       -- YouTube id, or the archive.org file URL for 'ia'
  start REAL NOT NULL,          -- seconds into the video
  end REAL NOT NULL,
  n INTEGER NOT NULL,           -- number of speaking characters
  lang TEXT NOT NULL,           -- language of the original lines, e.g. 'en'
  title TEXT NOT NULL,          -- e.g. "Casablanca (1942): Here's looking at you, kid"
  data TEXT NOT NULL,           -- JSON, see below
  status TEXT NOT NULL,         -- 'ready' | 'broken' | 'off'
  plays INTEGER NOT NULL DEFAULT 0,
  reports INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS scenes_pick ON scenes (status, n);
CREATE INDEX IF NOT EXISTS scenes_video ON scenes (video_id);

CREATE TABLE IF NOT EXISTS factory (name TEXT PRIMARY KEY, until INTEGER NOT NULL DEFAULT 0, ok INTEGER, failed INTEGER, err TEXT, updated INTEGER);
-- plus Impostor's `ai` table (AI_SCHEMA from lib/ai.js)
```

### Scene `data` JSON

```json
{
  "chars": [ { "name": "Rick", "color": "#ff4d6d" }, { "name": "Ilsa", "color": "#3ee8d4" } ],
  "lines": [
    { "c": 0, "t0": 1.84, "t1": 3.90, "text": "Here's looking at you, kid.", "ro": "Mă uit la tine, puștoaico.", "gain": 0.21 },
    { "c": 1, "t0": 4.60, "t1": 6.10, "text": "...", "ro": "...", "gain": 0.18 }
  ],
  "duration": 42.5,
  "bgGain": 1.0
}
```

- `t0`/`t1` are seconds **from the scene start**, taken from WhisperX word timings.
- `gain` is the RMS loudness of the original line in the dialogue track, used to bring each player's take to a similar loudness.
- `ro` is filled by the server when the scene is saved (AI translation), unless `lang` is already `ro`.

### R2 keys

| Key | What | Lifetime |
|---|---|---|
| `scenes/<id>/bg.m4a` | Background only (music + effects), cut to the scene, AAC 96 kb/s stereo | kept |
| `rec/<code>/<round>/<pid>/<line>.wav` | One take, 32 kHz mono 16-bit WAV | deleted after 1 day (lifecycle rule `delete-recordings`, already set) |

### Room state (JSON in `rooms.state`)

```js
{
  phase: 'lobby' | 'casting' | 'watch' | 'record' | 'premiere',
  round: 3, turn: 17,                    // turn guards against stale/double presses
  settings: { lang: 'orig' | 'ro', tv: true },
  players: [{ id, name, color, joined }],
  scene: { id, source, videoId, start, end, title, chars, lines },  // copied in at casting time
  cast: { [playerId]: charIndex },
  watched: [playerId],                    // optional: who finished watching
  takes: { [playerId]: { [lineIndex]: true } },   // which takes are uploaded
  submitted: [playerId],
  premiereAt: 1765400000000,              // server time when phones start together
  reactions: [{ pid, emoji, t }],
  played: [sceneId],                      // this room's history, so scenes don't repeat
  secrets: { hostToken, tokens: { [pid]: token } }   // never sent to clients
}
```

## 4. Game flow

1. **Landing:** "Create room" or "Join" (code or QR code). The first screen asks for the mic early (`Rec.warm()`) so the permission prompt doesn't land mid-recording.
2. **Lobby:** room code, QR code, list of players. The optional TV/laptop host screen works as in Backwards. Start needs 2+ players and a ready scene for that number; otherwise show "No scenes for 7 players yet. Try with fewer, or come back tomorrow" (the factory makes more each night, see `needs`).
3. **Casting:**
   - The server picks a random `ready` scene where `n = players`. It prefers scenes not in `played`, then scenes with fewer `plays`.
   - Characters are assigned at random.
   - The host can choose "Another scene" (`reroll`) or "Shuffle roles" (`shuffle`).
   - Each phone shows **"You are RICK"**, the character's line count, and the full cast list ("Ana → Rick, Mihai → Ilsa").
4. **Watch:** everyone watches the original scene (YouTube **with** its own sound), with subtitles in each character's colour. Your own lines are bigger and marked. There's a "Watch again" button, and "I'm ready" moves you on.
5. **Record:** see section 6. Each player goes at their own pace.
6. **Waiting:** shows who has submitted. The host can "Start without X"; the missing lines stay silent, but their subtitles still show.
7. **Premiere:** the scene plays with YouTube muted, the background track, and every take at its line time.
   - If the room has a TV screen: only the TV plays sound; phones show the subtitles and reaction buttons.
   - No TV: all phones start together at `premiereAt`. The server sets it to now + 3 s; each phone corrects for clock difference using the `Date` header of its last poll (keep a running median offset).
   - Buttons: "Watch again", 😂 🔥 👏 reactions (shown floating on the TV), "Scene didn't work" (2 reports from different rooms set `status = 'broken'`), and "Next scene", which goes back to casting with the current player count.

### Actions (`POST /api/action {code, type, turn, …auth}`)

`start`, `reroll`, `shuffle`, `watched`, `take` (recorded by `/api/rec`), `submit`, `unsubmit` (go back and redo), `force` (host: continue without missing players), `premiere`, `react`, `report`, `next`, `settings` (lang, tv), `kick`, `leave`, `lobby`.

## 5. Sync engine (`public/scene-player.js`): the key piece

One object plays a scene in any mode:

```js
const sp = await ScenePlayer.create(el, scene, {
  sound: 'original' | 'dub',         // original = YouTube audio; dub = YouTube muted + background + takes
  takes: { [lineIndex]: AudioBuffer },  // the recordings to lay in (dub mode)
  subtitles: { lang: 'orig' | 'ro', highlightChar: 2 },
  onLine(i), onEnd(),
});
await sp.play(fromSeconds = 0, toSeconds = scene.duration);
sp.stop();
```

- **Video:**
  - YouTube player options: `{controls:0, disablekb:1, playsinline:1, rel:0, iv_load_policy:3, fs:0, origin: location.origin}`.
  - Use `youtube-nocookie.com` as the host.
  - For `source: 'ia'` the same interface wraps a plain `<video>` element.
- **Audio:** one shared `AudioContext`, unlocked on the first tap.
  - The background track comes from `GET /api/media/<id>/bg.m4a` through `decodeAudioData`.
  - Takes are decoded from WAV with `parseWav()`, then `resample()`.
  - Each take plays through its own `GainNode`, set from the line's `gain`.
- **Starting:**
  1. `seekTo(start + from)` and `playVideo()`.
  2. Wait for state `PLAYING` **and** `getCurrentTime()` inside `[start, end]`. This skips embedded ads and the seek lag.
  3. Read `videoT`, then start the background source at offset `videoT` and schedule each take at `ctx.currentTime + (t0_aligned - videoT)`.
- **Staying in sync:**
  - Every 200 ms, compare `audioT = ctx.currentTime - startedAt + offset` with `videoT`.
  - If they differ by more than 150 ms, stop all sources and restart them at `videoT`. The glitch is small and rare.
  - On `BUFFERING`/`PAUSED`, stop the sources. On `PLAYING`, restart them at the current `videoT`.
  - At `end`, pause the video and fire `onEnd`.
- **Errors:**
  - YouTube errors 101/150 (embedding not allowed), 100 (removed) and 2/5: call `POST /api/action {type:'report', reason}`, then tell the room "This scene doesn't play here, picking another".
  - The server marks the scene `broken` right away for these errors, without waiting for 2 reports.
- **Subtitles:** drawn from `lines`. The current line shows in its character's colour; your own lines get a karaoke bar across `t0…t1`.

## 6. Recording (`public/rec.js` + record screen)

### Screen

- The video sits at the top (muted unless it's a cue). Below it is the list of **your** lines, each with a status: ⚪ not yet, 🟢 done.
- The current line is shown big.
- **🎙 Record this line:**
  1. Play from `max(0, t0 - 2.5)` **with original sound** (a cue: you hear what the other character said before your line).
  2. At `t0 - 0.4` the video mutes, the background track plays, and the mic starts. The text shows big with 3-2-1 dots and a karaoke bar across `t0…t1`.
  3. The take stops at `t1 + 1.0` (or on ⏹). Max 15 s.
- **After a take:** it plays straight back (video + background + your take, from `t0 - 1`). Then:
  - **🔁 Again**: the take is thrown away.
  - **✅ Good, next**: the take is kept and uploads in the background via `PUT /api/rec`.
- Any line can be tapped later to redo it.
- **When every line has a take:**
  - **▶ Hear all my lines** plays the whole scene in dub mode with only your takes; other characters' lines are silent with subtitles.
  - **📤 Submit** sends the `submit` action. It's enabled once all takes are uploaded, and it's instant because the takes are already there.
  - After submitting: "Change my mind" (`unsubmit`) stays available until the premiere starts.

### Recorder details

- Port `Mic`, `Rec`, `resample()`, `encodeWav()`, `parseWav()`, `micError()` and `Snd.unlock()` from Backwards.
- Replace `ScriptProcessorNode` with an **AudioWorklet** (`rec-worklet.js` posts Float32 chunks). Keep ScriptProcessor as the fallback.
- **Keep one mic stream open** for the whole record screen. Opening and closing it per take makes iOS switch audio routes, which causes quiet playback or earpiece output.
- Output: 32 kHz mono 16-bit WAV, peak-normalised, **not** trimmed at the start. Timing matters, unlike Backwards' `polish()`.
- **Auto-align:** the take window starts at `t0 - 0.4`.
  - Find where speech starts: the first 20 ms frame above 8% of the take's peak, with 3 frames in a row.
  - Shift the take so that point lands on the original line's start, clamped to ±0.6 s. Store the shift with the take.
- **Loudness:** scale the take so its RMS matches `line.gain × (player level setting)`, capped at 10× gain.
- **Headphones toggle** (saved in localStorage): without headphones the background is turned down to 40% while recording, and the cue's original sound is cut off 0.2 s earlier.
- **Upload:** `PUT /api/rec?code&pid&token&round&line&shift`, body = WAV bytes.
  - Limits: 1 MB max, current round only, only for lines of your own character.
  - The server stores it in R2 and calls `mutate()` to mark `takes[pid][line] = true`.
- **Download:** `GET /api/rec?code&round&pid&line` reads it back from R2 (`cache-control: private, max-age=86400`).

## 7. API

| Route | Who | What |
|---|---|---|
| `GET /api/health` | anyone | `{ok, db, r2, version}`, used by the deploy check (**done**) |
| `POST /api/create` | anyone | new room → `{code, hostToken}` |
| `POST /api/join` | anyone | `{code, name}` or `{code, playerId, token}` → `{playerId, token}` |
| `GET /api/state?code&v&pid&token` | room | long poll; returns public state + `me` (your character, your takes) |
| `POST /api/action` | room | see section 4 |
| `PUT/GET /api/rec` | room | takes in R2 |
| `GET /api/media/<id>/bg.m4a` | anyone with the id | background track from R2, `cache-control: public, max-age=31536000, immutable`, supports `Range` |
| `GET /api/ai` | anyone | AI chain status (from Impostor) |
| `GET /api/factory/needs` | factory | `{2: 12, 3: 30, …}`: scenes missing per player count (target 40 `ready` each for n = 2…8) |
| `POST /api/factory/known` | factory | `{ids:[…]}` → which video ids are already used or rejected |
| `POST /api/factory/ideas` | factory | `{n, count}` → AI-suggested famous scenes with n speakers: `[{movie, year, scene, characters, query}]` |
| `POST /api/factory/scene` | factory | multipart: `scene.json` + `bg.m4a`; see below |
| `POST /api/factory/reject` | factory | remember a video id that failed, so it isn't tried again |
| `POST /api/factory/status` | factory | report the download chain's state, shown at `GET /api/factory/status` |

All `/api/factory/*` routes need `Authorization: Bearer <FACTORY_KEY>`. `FACTORY_KEY` is a Pages secret (`wrangler pages secret put FACTORY_KEY --project-name dub-it`) and a GitHub Actions secret.

**`POST /api/factory/scene` on the server:**
1. Validate the scene: `n` speakers, line times inside the duration, bg size under 3 MB.
2. **Name the characters.** `ask()` gets the video title, the channel, and the speaker-labelled transcript, and answers with one name per speaker. Fall back to "Character 1", "Character 2" (RO "Personajul 1"). Mention the movie in the prompt; names must be short (≤ 16 characters).
3. **Translate** each line to Romanian with `ask()` (plain spoken Romanian, keep it about as long as the original so it fits the timing), unless `lang` is `ro`.
4. Pick character colours from the palette.
5. Write `scenes/<id>/bg.m4a` to R2 and insert the row with `status = 'ready'`.

## 8. The scene factory (`factory/`, GitHub Actions, CPU only)

### Why it's built this way

- Cloudflare can't run the AI models (voice removal, speech recognition), so they run on GitHub Actions. It's free, it runs on a schedule, and it's already deploying the games. Nothing runs on Vlad's PC.
- GitHub runners have no GPU, so the models are chosen to be fast on a normal processor.

### Workflow `.github/workflows/factory.yml`

```yaml
on:
  schedule: [{ cron: "0 2 * * *" }]          # nightly, 04:00 Romanian time
  workflow_dispatch:
    inputs:
      url: { description: "Optional: one YouTube URL to turn into scenes", required: false }
jobs:
  make-scenes:
    runs-on: ubuntu-latest
    timeout-minutes: 60
    steps: checkout → setup-python 3.12 (pip cache) → setup-deno (for the YouTube token plugin)
           → apt ffmpeg → actions/cache for ~/.cache/torch, ~/.cache/huggingface, model files
           → pip install -r factory/requirements.txt
           → python factory/factory.py run --budget 45m   (or: add "$URL")
```

Secrets:
- `FACTORY_KEY`
- `HF_TOKEN`: a free Hugging Face account that has accepted the terms of `pyannote/speaker-diarization-community-1`. Set up with Claude in Chrome.
- `YT_COOKIES` (optional; see the download chain).

Budget:
- About 10 min of CPU per video, so 4–5 videos and about 10 scenes a night.
- 40 scenes × 7 player counts = 280 scenes, which fills in about a month.
- A private repo gets 2,000 free minutes a month; the factory uses about 1,350 and deploys about 50. If that's too tight, make the repo public (unlimited minutes; no secrets are in the code).

### Download chain (`factory/fetch.py`)

Each method is tried in turn. A method that fails rests (stored via `/api/factory/status`, the same idea as Impostor's AI chain), and the chain's state can be seen at `GET /api/factory/status`.

1. **yt-dlp + `bgutil-ytdlp-pot-provider`** (script mode, needs Deno or Node). It makes YouTube "proof of origin" tokens and gets past most "Sign in to confirm you're not a bot" blocks. Audio only: `-f bestaudio -x --audio-format wav`.
2. **yt-dlp + `YT_COOKIES`** (optional): a cookies.txt from a spare Google account, for when GitHub's addresses are blocked anyway.
3. **Public Invidious / Piped / cobalt-style instances** (no key; often down; the list lives in `sources.json`).
4. **Internet Archive public-domain films** (archive.org never blocks). These scenes get `source: 'ia'` and play from the MP4 file in a `<video>` element instead of YouTube.

Phase 1 starts by testing steps 1–2 on GitHub Actions, because whether YouTube blocks GitHub's servers decides how much the chain matters.

### One run (`python factory/factory.py run --budget 45m`)

1. **What's needed:** `GET /api/factory/needs`. Work on the player counts that are furthest from 40.
2. **Find candidates:** mix two sources:
   - **AI ideas:** `POST /api/factory/ideas {n, count: 5}` gives famous scenes with n speaking characters. Search each with `yt-dlp --flat-playlist "ytsearch10:<movie> <scene> scene"`.
   - **Random clips:** pick videos at random from the channels and playlists in `factory/sources.json` (movie-clip channels, TV-show clip channels, Romanian-dubbed cartoons).
   - **Filter:** 30 s–6 min long, `playable_in_embed`, not age-restricted, not live. Drop titles containing reaction / review / trailer / explained / compilation / edit / AMV. Drop anything `known`.
3. **Download the audio only** through the chain. The video stays on YouTube.
4. **Remove the voices** (`separate.py`):
   - Demucs `htdemucs --two-stems vocals` → `dialogue.wav` + `background.wav`. It's fast on a CPU.
   - If the leak check (step 7) fails: `audio-separator` with BS-RoFormer (`model_bs_roformer_ep_317_sdr_12.9755.ckpt`), which is slower but cleaner.
   - Keep the separator pluggable; dedicated film dialogue/music/effects models are improving and may be worth swapping in.
5. **Who says what** (`transcribe.py`):
   - WhisperX on `dialogue.wav` with `large-v3-turbo`, int8 on CPU, gives word timings.
   - Pyannote `speaker-diarization-community-1` gives speaker labels (`min_speakers=2, max_speakers=10`). Running it on the clean dialogue track instead of the full mix gives much better results.
   - Merge words into lines: same speaker, gaps under 0.6 s. Split lines longer than 6 s at sentence ends.
6. **Cut scenes** (`cut.py`): slide a window of 20–75 s that starts and ends in a pause (≥ 0.5 s without speech). A window is kept only if:
   - it has exactly n speakers,
   - every speaker has ≥ 2 lines or ≥ 3 s of speech,
   - no speaker has more than 70% of the lines,
   - at least 35% of the window is speech.

   Prefer windows with more back-and-forth. One video can give several scenes that don't overlap, for different n.
7. **Quality checks** (automatic, no human review):
   - **Voice leak:** run Whisper on the window's `background.wav`. More than 2 words heard with confidence above 0.5 means voices leaked: retry with the fallback separator, otherwise reject.
   - Speaker overlap (two talking at once) under 10% of speech time.
   - Average Whisper word confidence ≥ 0.6. Detected language is stored as `lang`.
   - Players' "Scene didn't work" reports catch what slips through.
8. **Encode and send:**
   - Cut the background with `ffmpeg -ss … -to … -c:a aac -b:a 96k`, with 0.3 s fades.
   - Measure each line's RMS in `dialogue.wav` → `gain`.
   - `POST /api/factory/scene`.
   - Failures go to `POST /api/factory/reject` with the reason.
9. **Weekly:** re-check every `ready` YouTube scene with oEmbed (`https://www.youtube.com/oembed?url=…`). A 401/404 means the video is not embeddable or gone, so set `status = 'broken'`.

### By hand

- Actions tab → "Make scenes" → "Run workflow" → paste a YouTube URL. This works from a phone too.
- Later: an admin box on the site can do the same through the GitHub API (`repository_dispatch`, with a fine-grained token as a Pages secret).

### Optional speed-up

Modal gives about $30 of free GPU credit a month. Steps 4–5 could run there (about 1 cent a scene) while downloads stay on Actions. Only worth it if CPU nights are too slow.

## 9. Build phases

Each phase ends with tests passing (`node test/api-test.mjs`), a push to `main` (auto-deploy), and a check on a real phone.

### Phase 0: setup ✅ (2026-12-11)
- Folder, this plan, placeholder page, `/api/health`, tests.
- Cloudflare: Pages project `dub-it`, D1 `dub-it-db`, R2 `dub-it-media` with lifecycle rule `delete-recordings` (`rec/`, 1 day).
- GitHub repo `VladDumitru06/dub-it` with `CLOUDFLARE_API_TOKEN`, and the deploy workflow with a health check.

### Phase 1: factory MVP + scene preview
- `factory.yml` with the `url` input. `fetch.py` (chain steps 1–2), `separate.py` (Demucs), `transcribe.py`, `cut.py` (windows + checks), `upload.py`.
- Server: `scenes` table, `/api/factory/scene|known|reject|status`, `/api/media/...`, AI naming + translation (copy `lib/ai.js`).
- `public/dev.html?scene=<id>`: plays a scene in original mode and in dub mode (background only), with subtitles. It shows the drift between video and audio on screen.
- **Done when** 10 scenes made from pasted URLs play in sync on Android Chrome and iOS Safari, and the background tracks have no audible voices.

### Phase 2: game core
- Rooms (port from Impostor), lobby + QR + rejoin, casting, watch, record (section 6), waiting, premiere on phones.
- Tests: full flow with 3 players, double presses, kicking someone mid-recording, rec upload permissions, the scene picker never repeating within a room.
- **Done when** 3 phones can play a whole round, with listen-back and submit working.

### Phase 3: automatic factory
- `needs`, `ideas`, `sources.json`, the nightly cron, chain steps 3–4 (Internet Archive), the weekly oEmbed re-check, and `/api/factory/status`.
- **Done when** a week of nightly runs adds scenes on its own, with no failed runs.

### Phase 4: polish
- TV host screen (premiere on the TV, phones as remotes), phones starting together via `premiereAt`, reactions, reports, RO/EN everywhere, the headphones toggle, a mic picker, and wake lock.
- **Done when** it plays well with 4+ people at a real party.

### Phase 5: add to the hub (only when playable)
In `C:\Users\Game\vlads-games`:
- A card in `public/index.html` (copy the Impostor card), strings `dub.desc`, `dub.c1–c3` in `public/assets/site.js`, and styles `.art.dub` / `.btn.play.dub` in `public/assets/style.css`. Also update the "three games" text (`site.tag`, meta description, README).
- A voiced tutorial: `public/assets/tut-dub.js` (scenes built with `kit.js`), a `GAMES.dub` entry in `public/assets/scripts.js`, extending the two-game switch in `public/assets/tutorial.js`, a `dub-it.html` page, then `cd tools && node build-audio.mjs`.
- Deploy: `npx wrangler@3 pages deploy public --project-name vlads-games --branch main` (wrangler 4 needs Node 22).

## 10. Risks

| Risk | What we do |
|---|---|
| YouTube blocks downloads from GitHub's servers | The download chain (section 8). Internet Archive films keep the library growing, and existing scenes keep working. |
| Ads in the embedded player | Audio only starts once the real video is playing inside the scene's range. |
| A video can't be embedded in Romania, or was removed | YouTube error → scene marked broken at once → the room picks another. Weekly oEmbed re-check. |
| Voices leak into the background | Whisper leak check + fallback separator + player reports. |
| Wrong speaker labels (two characters merged, or one split) | Gates on speaker count and line balance; diarization runs on the clean dialogue track; player reports. |
| iOS: quiet sound or earpiece output while the mic is on | One mic stream for the whole record screen, headphones tip, test early in phase 1/2. |
| Takes out of time | Recording follows the video with cues, auto-align (±0.6 s), and listen-back before submitting. |
| Copyright / YouTube terms | Non-commercial, for fun (Vlad's call). The repo is private, there's no public scene list, background tracks are only reachable by scene id, and the video itself always comes from YouTube's own player. |
| Free-tier limits | R2 10 GB ≈ 15,000 scenes. Long polling ≈ 200 requests/hour per phone (100k/day account-wide, shared with the other games). Actions minutes: see section 8. |
