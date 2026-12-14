# Dub It: implementation plan

This is the build guide for the game. Read it before starting any phase, and update it when a decision changes.

## 1. The game in one paragraph

Players open the site on their phones and join a room. The game picks a movie or YouTube scene with **at least as many speaking characters ("roles") as there are players** (2–10), and each player is given one character **and a secret emotion** to read the lines in (Furie, Frică, Dragoste, …). Characters nobody plays keep their original voice. When no scene has a role for everyone, **two players share a character** and take turns on its lines. Everyone watches the original scene first. Then each player records their character's lines, line by line, in time with the video, acting out their emotion. While recording, a player can **listen back** to each take and to all their lines together, redo anything, and **submit** when happy. When everyone has submitted, the **premiere** plays the scene with the original voices removed and the players' recordings in their place. Then everyone **guesses the other players' emotions** (4 choices each): every right guess gives a point to the guesser and a point to the actor. Points add up over the rounds.

### Decisions already made (by Vlad, 2026-12-11)

| Topic | Decision |
|---|---|
| Name | **Dub It**. Repo `VladDumitru06/dub-it` (private), site https://dub-it.pages.dev |
| Video | **Embedded YouTube**, muted, with a separate **"voices removed" audio track** played in sync |
| Scenes | **Found and processed automatically**, with no human picking or reviewing |
| Where processing runs | **Online only, never on Vlad's PC.** A nightly **GitHub Actions** job (the "factory") |
| Characters vs players | **Roles ≥ players.** 2 players with a 5-character scene is fine; 5 players with 4 characters is not. Characters nobody plays keep their original voice (decided 2026-12-11) |
| YouTube downloads | YouTube blocks GitHub's servers, so the factory downloads with **cookies from a spare Google account** (`YT_COOKIES`). Internet Archive films are the fallback (phase 3) |
| Line language | The original text only. **No Romanian translation** (Vlad, 2026-12-14); scenes made before keep the `ro` lines they got |
| Emotions and points | Each player gets a **secret emotion** to act their lines in, different from the other players' that round. After the premiere the others guess it from **4 choices** (the real one + 3 decoys). A right guess gives **1 point to the guesser and 1 point to the actor**, so the actor gets 1 per right guess (Vlad, 2026-12-14) |
| Hub (vlads-games.pages.dev) | Add the card **only once the game is playable** |
| Use | Non-commercial, just for fun with friends |

## 2. Architecture

```
 phones / TV ──► dub-it.pages.dev (Cloudflare Pages)
                 ├─ public/            static site (vanilla JS, no build step)
                 ├─ functions/api/*    Pages Functions → lib/api.js
                 │    ├─ D1  dub-it-db     rooms (long-poll state) + scenes catalog + ai rest times
                 │    ├─ R2  dub-it-media  scenes/<id>/{bg,voice}.m4a  +  rec/<room>/... (1-day lifecycle)
                 │    └─ AI  Workers AI + free provider chain (lib/ai.js from Impostor)
                 └─ YouTube IFrame API (video only, muted)

 GitHub Actions (manual "add these URLs" now; nightly cron in phase 3)
   factory/ (Python, CPU): find clip → download audio (cookies) → remove voices → who-says-what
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
  style.css         shared look (done)
  dev.html, dev.js  scene preview for testing (?scene=<id>) (done)
lib/
  api.js            router: handle(request, env, ctx)
  util.js           json, HttpError, rid, shuffle, within, sameSecret (done)
  rooms.js          room state, actions, long poll
  scenes.js         scenes table, media route (done); picking, reports (phase 2)
  factory-api.js    /api/factory/* (scene, known, reject, status done; needs, ideas in phase 3)
  ai.js             copied from Impostor (done)
functions/api/[[path]].js
factory/            Python scene maker (runs on GitHub Actions) (done for pasted URLs)
  factory.py        CLI: add <urls> (phase 3: run)
  fetch.py          download chain
  audio.py          ffmpeg/soundfile helpers: WAV, cut, encode + check, RMS
  separate.py       voice removal
  transcribe.py     WhisperX + diarization → words and speaker turns; voice-leak test
  lines.py          words → lines (pure)
  cut.py            scene windows + quality checks (pure)
  upload.py         talks to /api/factory/*
  tests/            unittest: lines, cut, fetch, audio (with real ffmpeg)
  sources.json      clip channels / playlists to draw random videos from (phase 3)
  requirements.txt
test/
  api-test.mjs, mocks.mjs, player-test.mjs (sync-engine helpers)
.github/workflows/
  deploy.yml        test → pages deploy → health check   (done)
  factory.yml       "Make scenes" (manual now, nightly in phase 3)
  factory-test.yml  the factory's tests, on any branch
  yt-probe.yml      tries each YouTube download method from GitHub's servers
```

**Python is never run on Vlad's PC** (it isn't even installed). Factory changes go to the `factory` branch first; `factory-test.yml` runs there, and `main` is fast-forwarded only when it's green.

## 3. Data

### D1 tables

```sql
CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, version INTEGER NOT NULL, state TEXT NOT NULL, updated INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS scenes (
  id TEXT PRIMARY KEY,          -- short random id, also the R2 folder
  source TEXT NOT NULL,         -- 'yt' | 'ia' (Internet Archive)
  video_id TEXT NOT NULL,       -- YouTube id, or the archive.org file URL for 'ia'
  start REAL NOT NULL,          -- seconds into the video
  "end" REAL NOT NULL,          -- always quoted: END is an SQL keyword
  n INTEGER NOT NULL,           -- number of roles (speakers with 2+ lines or 3+ s), 2-10
  lang TEXT NOT NULL,           -- language of the original lines, e.g. 'en'
  title TEXT NOT NULL,          -- e.g. "Casablanca (1942): Here's looking at you, kid"
  data TEXT NOT NULL,           -- JSON, see below
  status TEXT NOT NULL,         -- 'ready' | 'ai' (waiting for AI names) | 'broken' | 'off'
  plays INTEGER NOT NULL DEFAULT 0,
  reports INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS scenes_pick ON scenes (status, n);
CREATE INDEX IF NOT EXISTS scenes_video ON scenes (video_id);

CREATE TABLE IF NOT EXISTS rejects (video_id TEXT PRIMARY KEY, reason TEXT, created INTEGER);  -- videos that gave no scene
CREATE TABLE IF NOT EXISTS factory (name TEXT PRIMARY KEY, until INTEGER NOT NULL DEFAULT 0, ok INTEGER, failed INTEGER, err TEXT, updated INTEGER);
-- plus Impostor's `ai` table (AI_SCHEMA from lib/ai.js)
```

The schema lives in `lib/scenes.js` (`SCENES_SCHEMA`) and is applied once per isolate by `ensureSchema()` (not on `/api/health`).

### Scene `data` JSON

```json
{
  "chars": [
    { "name": "Rick", "color": "#ff4d6d", "role": true },
    { "name": "Ilsa", "color": "#ffd23f", "role": true },
    { "name": "Waiter", "color": "#3ee8d4", "role": false }
  ],
  "lines": [
    { "c": 0, "t0": 1.84, "t1": 3.90, "text": "Here's looking at you, kid.", "ro": "Mă uit la tine, puștoaico.", "gain": 0.21 },
    { "c": 1, "t0": 4.60, "t1": 6.10, "text": "...", "ro": "...", "gain": 0.18 }
  ],
  "duration": 42.5,
  "bgGain": 1.0,
  "video": { "title": "…", "channel": "Movieclips", "duration": 142 },
  "checks": { "leak": 0, "sep": "htdemucs", "overlap": 0.02, "speech": 0.8, "conf": 0.81, "split": 0, "roles": 2, "speakers": 3 },
  "ai": { "names": "cloudflare", "ro": "cloudflare" }
}
```

- `chars[i].role`: the character has a real part (2+ lines or 3+ s of speech). Only roles are handed to players; `n` counts them. Up to 10 characters, so small extras stay in the scene with their original voice. A character whose name the AI couldn't give gets `"fallback": true` ("Personajul 2").
- `t0`/`t1` are seconds **from the scene start**, taken from WhisperX word timings.
- `gain` is the RMS loudness of the original line in the dialogue track, used to bring each player's take to a similar loudness.
- `ro`: only in scenes made before 2026-12-14 (they were translated then); new scenes have no `ro` and no `ai.ro`.
- `checks` are the factory's measurements (shown on the dev page); `ai` says which provider named the characters.

### R2 keys

| Key | What | Lifetime |
|---|---|---|
| `scenes/<id>/bg.m4a` | Background only (music + effects), cut to the scene, AAC 96 kb/s stereo | kept |
| `scenes/<id>/voice.m4a` | The original voices only (the dialogue stem), cut to the scene, AAC 64 kb/s mono. Played for the characters nobody dubs | kept |
| `rec/<code>/<round>/<pid>/<line>.wav` | One take, 32 kHz mono 16-bit WAV | deleted after 1 day (lifecycle rule `delete-recordings`, already set) |

### Room state (JSON in `rooms.state`)

```js
{
  phase: 'lobby' | 'casting' | 'watch' | 'record' | 'premiere' | 'guess' | 'reveal',
  round: 3, turn: 17,                    // turn guards against stale/double presses
  settings: { lang: 'orig' | 'ro', tv: true },
  players: [{ id, name, color, joined }],
  scene: { id, source, videoId, start, end, title, chars, lines },  // copied in at casting time
  cast: { [playerId]: charIndex },
  owner: [playerId | null],              // per line: who dubs it (a shared character's lines alternate); null = original voice
  emotions: { [playerId]: 'furie' },     // secret: each player sees only their own until the reveal
  choices: { [playerId]: ['frica', 'furie', 'plictiseala', 'dragoste'] },  // the 4 options others pick from (shuffled once)
  guesses: { [voterId]: { [actorId]: 'furie' } },  // hidden until the reveal
  scores: { [playerId]: 12 },           // the room's running total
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
2. **Lobby:** room code, QR code, list of players. The optional TV/laptop host screen works as in Backwards. Start needs 2+ players and a ready scene with at least that many roles; otherwise show "No scenes for 7 players yet. Try with fewer, or come back tomorrow" (the factory makes more each night, see `needs`).
3. **Casting:**
   - The server picks a random `ready` scene where `n >= players`, **closest to the player count first** (n = players, then players + 1, …). It prefers scenes not in `played`, then scenes with fewer `plays`.
   - Players get roles at random. Roles left over and non-role characters keep their original voice (`voice.m4a`), with subtitles.
   - **Sharing (up to 10 players, Vlad 2026-12-14):** when no scene has `n >= players`, the server takes scenes with `n >= players/2` (unseen and most roles first, up to 6 loaded) and uses the first with room: a role with 2+ lines takes 2 players, others 1. Every role gets a player, then the extra players double up on the roles with the most lines. A shared character's lines alternate between its two players (`round.owner`); each has their own emotion and is guessed on their own. Uploads, "every line recorded" and the screens go by `owner`. A partner who leaves: their lines go back to the original voice.
   - The host can choose "Another scene" (`reroll`) or "Shuffle roles" (`shuffle`).
   - Each player also gets a **secret emotion**, drawn at random from a fixed list of plain Romanian nouns (so there's no he/she agreement), all different within the round: Furie 😠, Tristețe 😢, Frică 😱, Bucurie 😄, Plictiseală 🥱, Dragoste 😍, Oboseală 😴, Entuziasm 🤩, Dezgust 🤢, Suspiciune 🤨, Mândrie 😤, Panică 😰, Surpriză 😲, Jenă 😳, Gelozie 😒, Confuzie 😕. "Shuffle roles" draws new emotions too.
   - Each phone shows **"You are RICK"** (plus "together with Ana: take turns" when shared) and **"Read your lines with: FURIE 😠"** (only on that phone), the character's line count, and the full cast list ("Ana → Rick, Mihai → Ilsa"; never the emotions).
4. **Watch:** everyone watches the original scene (YouTube **with** its own sound), with subtitles in each character's colour. Your own lines are bigger and marked. There's a "Watch again" button, and "I'm ready" moves you on.
5. **Record:** see section 6. Each player goes at their own pace.
6. **Waiting:** shows who has submitted. The host can "Start without X"; the missing lines stay silent, but their subtitles still show.
7. **Premiere:** the scene plays with YouTube muted, the background track, and every take at its line time.
   - If the room has a TV screen: only the TV plays sound; phones show the subtitles and reaction buttons.
   - No TV: all phones start together at `premiereAt`. The server sets it to now + 3 s; each phone corrects for clock difference using the `Date` header of its last poll (keep a running median offset).
   - Buttons: "Watch again", 😂 🔥 👏 reactions (shown floating on the TV), and "Scene didn't work" (2 reports from different rooms set `status = 'broken'`).
8. **Guess the emotions:** for every other player who submitted, each phone shows "Ce emoție a jucat Ana (Rick)?" with that player's 4 choices (the real one + 3 decoys, the same 4 for everyone). "Watch again" stays available. A player can change a guess until everyone has guessed or the host presses "Reveal" (`force` for guesses).
9. **Reveal:** each player's real emotion, who guessed it, and the points: **+1 to every right guesser and +1 to the actor for each right guess**. Then the scoreboard (the room's running totals) and "Next scene", which goes back to casting with the current player count. Players who didn't submit have no emotion to guess and get no actor points.

### Actions (`POST /api/action {code, type, turn, …auth}`)

`start`, `reroll`, `shuffle`, `watched`, `take` (recorded by `/api/rec`), `submit`, `unsubmit` (go back and redo), `force` (host: continue without missing players, or reveal before everyone guessed), `premiere`, `react`, `report`, `guess` ({actor, emotion}), `reveal`, `next`, `settings` (lang, tv), `kick`, `leave`, `lobby`.

## 5. Sync engine (`public/scene-player.js`): the key piece

One object plays a scene in any mode:

```js
const sp = await ScenePlayer.create(el, scene, {
  sound: 'original' | 'dub',         // original = YouTube audio; dub = YouTube muted + background + takes
  voiced: new Set([0, 2]),           // characters players dub; the others get their original voice (voice.m4a)
  takes: { [lineIndex]: AudioBuffer },  // the recordings to lay in (dub mode; phase 2)
  subtitles: { lang: 'orig' | 'ro', highlightChar: 2 },
  nudgeMs: 0,                        // per-phone correction, saved in localStorage
  onLine(i), onEnd(), onError({code, reason}), onStats(s), onLog(msg),
});
sp.play(fromSeconds = 0, toSeconds = scene.duration);  // call inside a tap
sp.stop(); sp.resync(); sp.setOptions({...}); sp.destroy();
```

**Built in phase 1** (`public/scene-player.js`, `public/yt.js`). How it works now:
- `ScenePlayer.create` makes the player and fetches + decodes `bg.m4a` and `voice.m4a` **before** the Play tap, so `seekTo`/`playVideo` run synchronously inside the tap (phones need that).
- `unlock()` in the tap: `resume()`, a silent buffer, and `navigator.audioSession.type = 'playback'` (or a looping silent `<audio>` on older iOS), so the iPhone ringer switch doesn't mute Web Audio.
- Video time comes from YouTube's own `infoDelivery` messages (or `getCurrentTime()` polled every 50 ms when there are none); **only fresh values are used** (when the value changes), stamped with `performance.now()` when they arrive.
- What the listener hears is `getOutputTimestamp()` (output latency included) mapped to the track offset. Drift = heard − video − nudge, **median of the last 5**; **resync above 150 ms, at most every 2 s** (stop the sources, restart at the video's time).
- Sound starts only when the state is `PLAYING`, the video id is the scene's (not an ad) and the time is inside the range; the first fresh value after a start is skipped (it can be stale).
- `voice.m4a` plays through its own gain, opened only around lines of characters not in `voiced` (merged gates, 40 ms ramps).
- If the video hasn't started 2.5 s after the tap, a "▶ Atinge video-ul ca să pornească scena" button lets the tap reach the iframe.
- The pure helpers (`median`, `DriftMeter`, `activeLines`, `voiceGates`) are tested in Node (`test/player-test.mjs`).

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
| `POST /api/create` | anyone | `{name}` → new room, you are its host: `{code, playerId, token, state, me}` (**done**, `lib/rooms.js`) |
| `POST /api/join` | anyone | `{code, name}` or `{code, playerId, token}` (rejoin) → `{playerId, token, state, me}`; at most 10 players (**done**) |
| `GET /api/state?code&v&pid&token` | room | long poll; returns the public state + `me` (your character, your secret emotion, your guesses) (**done**) |
| `POST /api/action` | room | `start`, `next`, `reroll`, `shuffle`, `go`, `watched`, `submit`, `unsubmit`, `force`, `guess`, `lobby`, `kick`, `leave`, `host`, `reset-scores`, `report` (**done**) |
| `PUT /api/rec?code&pid&token&round&line&shift` | room | one take (WAV, ≤ 1 MB, your own lines, during `record`, before you submit) → R2 `rec/<code>/<round>/<pid>/<line>-<take>.wav`; the room keeps `takes[pid][line] = {s: shift, k: take id}` (**done**) |
| `GET /api/rec?code&pid&token&round&of&line&k` | room | a take: your own any time, the others' from the premiere on; never changes, so phones keep it (**done**) |
| `GET /api/scenes/fit` | anyone | `{2: 70, 3: 14, …}`: ready scenes for each group size (n ≥ k), shown in the lobby (**done**) |
| `GET/HEAD /api/media/<id>/(bg\|voice).m4a` | anyone with the id | scene tracks from R2, `cache-control: public, max-age=31536000, immutable`, supports `Range` (**done**) |
| `GET /api/scenes/random?players=N&not=id,…` | anyone | `{id}` of a random `ready` scene with `n >= N`, closest to N first, skipping `not` when it can (`pickScene` in `lib/scenes.js`, the casting rule of section 4; the dev page's 🎲 button) (**done**) |
| `GET /api/scenes/<id>` | anyone with the id | the scene for the dev page: `{id, videoId, start, end, n, lang, title, status, chars, lines, duration, checks, ai, …}` (**done**) |
| `GET /api/ai` | anyone | AI chain status; `POST {test}` asks one provider (**done**) |
| `GET /api/factory/needs` | factory | `{2: 12, 3: 30, …}`: scenes missing per player count (target 40 `ready` each for n = 2…8) |
| `POST /api/factory/known` | factory | `{ids:[…]}` → which video ids are already used or rejected |
| `POST /api/factory/ideas` | factory | `{n, count}` → AI-suggested famous scenes with n speakers: `[{movie, year, scene, characters, query}]` |
| `POST /api/factory/scene` | factory | multipart: `scene` (JSON) + `bg` + `voice` (m4a); see below (**done**) |
| `POST /api/factory/reject` | factory | `{videoId, reason}`: remember a video that gave no scene (**done**) |
| `POST /api/factory/status` | factory | `{rows:[{name, until, ok, failed, err}]}`: the download chain's state (**done**) |
| `POST /api/factory/redo-ai` | factory | `{limit}` → `{fixed, still, left}`: names the characters of scenes saved while every AI service was busy (status `ai`), oldest first; done → `ready` (**done**) |
| `GET /api/factory/status` | **anyone** | chain state, scene counts by status and n, reject count; never ids (**done**) |

All `/api/factory/*` routes except `GET /api/factory/status` need `Authorization: Bearer <FACTORY_KEY>` (503 when the secret is missing, 401 for a wrong key, compared in constant time). `FACTORY_KEY` is a Pages secret (`wrangler pages secret put FACTORY_KEY --project-name dub-it`) and a GitHub Actions secret.

**`POST /api/factory/scene` on the server** (`lib/factory-api.js`):
1. Validate: `source:'yt'`, an 11-character video id, 15–125 s, 1–200 lines with times inside the scene, speakers numbered 0… with no gaps (≤ 14), the server works out the roles itself and `n` must be 2–10; each audio part 1 KB–3 MB.
2. Same video with an overlapping window already saved (and not `off`) → return that scene's id with `dup: true`. Scenes set to `off` don't count here or in `known`, so **"set it off, paste the link again"** re-makes a scene with the current factory.
3. **Name the characters** with `ask()` (70 s; the lines are not translated):
   - Names: video title, channel, **each speaker's voice pitch** (measured by the factory, `factory/pitch.py`: "S1: low voice (about 120 Hz, probably a man)"; kept as `chars[i].f0`), **the video description** (Movieclips descriptions name the characters; it starts at "CLIP DESCRIPTION" when there is one, links removed, never stored) and the speaker-labelled transcript in; JSON `{title: "Movie (Year): short scene name", names: [...]}` out, one distinct name per speaker, ≤ 16 characters. Fallback: "Character N" with `fallback: true`, and the video title. Without the description the AI guessed wrong (it called Mia "Jules" in Pulp Fiction).
4. Colours from a 10-colour palette.
5. Write `scenes/<id>/bg.m4a` and `voice.m4a` to R2, insert the row with `status = 'ready'`. If the names fell back, the status is `ai` instead (players never get it) and the video description is kept privately in `data.desc`, so `redo-ai` can finish the job later. The factory calls `redo-ai` when it plans a run and at the end of each runner.

## 8. The scene factory (`factory/`, GitHub Actions, CPU only)

### Why it's built this way

- Cloudflare can't run the AI models (voice removal, speech recognition), so they run on GitHub Actions. It's free, it runs on a schedule, and it's already deploying the games. Nothing runs on Vlad's PC.
- GitHub runners have no GPU, so the models are chosen to be fast on a normal processor.

### Workflow `.github/workflows/factory.yml` ("Make scenes")

```yaml
on:
  workflow_dispatch:
    inputs:
      url:     "YouTube link(s), separated by spaces. Empty = find clips automatically"
      runners: "Automatic: how many runners work at once" (default 4, 1–10)
      minutes: "Automatic: minutes of work for each runner" (default 100, 20–300)
  # phase 3: schedule: [{ cron: … }] → the same, automatic
concurrency: factory   # one run at a time; its runners work in parallel
jobs:
  plan:          # light, no models: check secrets → unit tests → bgutil script → earlier runs' "audio" artifacts (gh,
                 # actions: read) → redo-ai → factory.py plan
                 # pasted links → one job; empty → videos earlier runs downloaded but didn't make come first,
                 # then new clips found (factory/find.py); runners started only as many as the videos keep busy
                 # then DOWNLOADS the runners' audio itself (prefetch): one address, one video at a time, 3 s apart,
                 # at most 30 min; stops after 3 blocked videos in a row; jobs keep only what is ready;
                 # while the cookies work, a second batch for later runs (up to 40 min in all)
                 # → artifact "audio" (prefetch/<id>/{info.json, source.*, method.txt}, kept 3 days)
                 # nothing downloaded → the job fails with the cookie warning and no runner starts
                 # outputs: matrix ({part, ids, budget, auto} per runner), timeout (minutes + 35), count
  make-scenes:   # one per matrix entry, in parallel, fail-fast off
    steps: checkout → the "audio" artifact → setup-python 3.12 → setup-uv → setup-deno → apt ffmpeg → bgutil script (pinned tag)
           → restore the newest model cache → uv pip install --system --torch-backend=cpu -r factory/requirements.txt
           → python factory/factory.py add "$IDS" --budget <minutes>m [--skip-rejected]
           → save a new model cache only if model files changed (key: run id + runner number)
```

**Finding clips automatically** (`factory/find.py`, `factory/sources.json`):
- Listing and searching YouTube work from GitHub's servers **without cookies**, so finding never uses the cookie account; only the downloads do.
- **Downloads happen in the plan job only.** With 4 runners downloading at once, the same cookies were used from 4 GitHub addresses in parallel, and YouTube revoked them within hours (twice: about a day, then about 12 hours). Now the cookies are used from one address, slowly, and the runners never talk to YouTube (a runner still downloads a video itself if its file is missing).
- **The cookies last only about 2 hours of use** (2026-12-13: renewed 02:24 UTC, 67 downloads, dead by 04:40, with nothing else using them). So every download counts: audio downloaded but not made yet is kept 3 days (artifact "audio"), the next run makes it first without asking YouTube, and while the cookies work the plan job downloads a second batch for later runs.
- **Download only** (runners 0): lists, filters and rates as usual, downloads 4 runners' worth (at most 40 min) into the kept audio, and makes nothing. It has its own concurrency group, so it runs at once even while a run is making scenes: start one right after renewing the cookies, then queue a normal run, which makes the kept audio first. Run #16: 66 videos in 22 min.
- **Goal: very famous, funny scenes** (Vlad, 2026-12-13; the earlier non-comedy scenes stay). Sources: the "Popular videos" playlists (most viewed first; `UULP` + the channel id without `UC`) of Movieclips (top 200) and of the official channels of The Office, Friends, Parks and Recreation, The Big Bang Theory, SNL, Key & Peele, Comedy Central, The Simpsons, Schitt's Creek, Superstore, Brooklyn Nine-Nine, The IT Crowd, The Good Place, It's Always Sunny, Arrested Development and Two and a Half Men (top 150 each); a random stretch of 200 Movieclips uploads; and 30 random searches out of 95: famous sitcoms ("friends funny scene", …) and comedy films ("movieclips anchorman scene", …), 30 results each. Search results must say "scene" or "clip" in the title. Run #16 listed 3,219 videos: 962 had 1M+ views and 112 were rated 7+.
- Dropped: titles that aren't a scene (trailer, review, reaction, explained, compilation, "moments", "funniest scenes", interview (not "job interview"), bloopers, top 10, songs, dance, music…), clips outside 75–330 s, **clips under 1,000,000 views**, videos already made or rejected.
- **The AI rates the titles** (`POST /api/factory/rate`, 100 a request): 0–10 for "an iconic funny dialogue scene from a famous comedy film or sitcom"; drama, action, songs and anything sexual score low. Only **7+** is made. If the AI is busy, views alone decide. The AI also **guesses how many people talk** ("1. 8 6"); clips with 5+ go first, and every run adds 10 of the 50 `big_searches` (group scenes: meetings, family dinners, gangs, classes). Within a clip, the window with the most roles is taken first when it has 4+.
- Picking: sources take turns, so one channel doesn't fill a batch; within a source the best go first (score, then views). Each runner gets about `minutes / 7 + 3` clips; the ones it has no time for wait in the kept audio for the next run.
- pyannote runs with a 2 s step between windows (its default is 1 s). Run #12 compared both on 3 videos: 99%, 89% and 42% of words got the same speaker; the 1 s step took twice as long (about 7 min instead of 3.5 for a 3.5-minute clip).
- One runner makes roughly one clip every 7–10 minutes. 4 runners × 100 minutes ≈ 50 clips ≈ 540 runner-minutes. A private repo gets 2,000 free minutes a month, so watch the usage page; a public repo would get unlimited minutes and 4-core runners.

Secrets:
- `FACTORY_KEY`
- `HF_TOKEN`: a Hugging Face **read** token from an account that has accepted the terms of `pyannote/speaker-diarization-community-1`. The factory checks this first and stops at once with a clear message if access is missing.
- `YT_COOKIES`: cookies.txt from a spare Google account (exported in a private window that was then closed). **Required in practice**; see the download chain.

Budget (measured 2026-12-11 on a private repo's 2-core runner, a 2.3-minute clip):
- download 10 s · voice removal (htdemucs) 113 s · WhisperX words 142 s (first run includes the model download) · pyannote 173 s · leak tests 28 s · encode + upload 10 s → **about 8 minutes per 2–3 minute clip**, plus about 2 minutes of setup per run.
- Longer clips scale with length: a 4.8-minute Succession clip took htdemucs 223 s, WhisperX 204 s, pyannote 459 s.
- pyannote is the slowest step: it computes a voice embedding for every 10 s window and local speaker, windows 1 s apart by default. **The factory sets them 2 s apart** (`DIAR_STEP`), about half the time; runner 1 of each automatic run also runs the 1 s default on 3 videos and logs how many words get the same speaker.
- Clips with little talk (under 40 words, or under 0.5 words a second) are dropped right after WhisperX, before pyannote.
- A private repo gets 2,000 free minutes a month. If that's too tight, make the repo public (unlimited minutes, 4 cores; no secrets are in the code).

### Download chain (`factory/fetch.py`)

Each method is tried in turn. A method that fails rests (stored via `/api/factory/status`, the same idea as Impostor's AI chain), and the chain's state can be seen at `GET /api/factory/status`.

1. **yt-dlp + `bgutil-ytdlp-pot-provider`** (2.0.2, script mode with Deno). It makes YouTube "proof of origin" tokens. Audio only: `-f bestaudio/best`, then ffmpeg makes a 44.1 kHz stereo WAV.
2. **yt-dlp + the plugin + `YT_COOKIES`**: a cookies.txt from a spare Google account.
3. **Public Invidious / Piped / cobalt-style instances** (no key; often down; the list lives in `sources.json`). Phase 3.
4. **Internet Archive public-domain films** (archive.org never blocks). These scenes get `source: 'ia'` and play from the MP4 file in a `<video>` element instead of YouTube. Phase 3.

**What the download test found (2026-12-11, `yt-probe.yml`, 5 runs on different GitHub runners):**
- Every method without cookies fails with "Sign in to confirm you're not a bot": plain yt-dlp, yt-dlp + the token plugin, and the plugin with the `mweb`/`tv`/`web_safari` and `web_embedded`/`android_vr`/`tv_simply` clients. The plugin loads fine (`bgutil:script-deno-2.0.2` is listed) but makes no tokens, because YouTube blocks the address before any token is asked for.
- **With `YT_COOKIES` it works.** Search (`ytsearch5:`) works without cookies.
- yt-dlp (2026.12.06) needs Deno for YouTube.
- Downloading with cookies sometimes fails for a few minutes (the error message is empty). `fetch.py` then retries once straight from the link, logs yt-dlp's last lines, and the video is not rejected ("download blocked"), so it can be pasted again.
- Method 1 is kept first (it costs about 5 s per video) so the factory notices if YouTube stops blocking.
- **Cookies expire.** The first YT_COOKIES lasted about a day: on 2026-12-12 every download failed and yt-dlp warned that the cookies "are no longer valid … rotated in the browser". Cookies exported from a normal browser window get rotated as soon as that browser keeps using the account. Export them from a **private window** that is then closed, so nothing rotates them. The factory now keeps yt-dlp's warnings (`--no-warnings` used to hide this one), and the run summary starts with "YT_COOKIES has expired" when it happens.

### One run (`python factory/factory.py run --budget 45m`)

1. **What's needed:** `GET /api/factory/needs`. Work on the player counts that are furthest from 40.
2. **Find candidates:** mix two sources:
   - **AI ideas:** `POST /api/factory/ideas {n, count: 5}` gives famous scenes with n speaking characters. Search each with `yt-dlp --flat-playlist "ytsearch10:<movie> <scene> scene"`.
   - **Random clips:** pick videos at random from the channels and playlists in `factory/sources.json` (movie-clip channels, TV-show clip channels, Romanian-dubbed cartoons).
   - **Filter:** 30 s–6 min long, `playable_in_embed`, not age-restricted, not live. Drop titles containing reaction / review / trailer / explained / compilation / edit / AMV. Drop anything `known`.
3. **Download the audio only** through the chain. The video stays on YouTube.
4. **Remove the voices** (`separate.py`):
   - Demucs `htdemucs --two-stems vocals` → `dialogue.wav` + `background.wav`. It's fast on a CPU.
   - If the leak check (step 7) fails: `audio-separator` with BS-RoFormer (`model_bs_roformer_ep_317_sdr_12.9755.ckpt`), which is slower but cleaner. **Now off** (`ROFORMER_TRIES = 0`): on 3 videos it never got a leaking window under the limit (Succession 31 → 49 words, Seinfeld 4 → 33) and cost 20–30 minutes a video. A leaking window is simply dropped; the next best window is tried.
   - Keep the separator pluggable; dedicated film dialogue/music/effects models are improving and may be worth swapping in.
5. **Who says what** (`transcribe.py`):
   - WhisperX on `dialogue.wav` with `large-v3-turbo`, int8 on CPU, gives word timings.
   - Pyannote `speaker-diarization-community-1` gives speaker labels (`min_speakers=2, max_speakers=14`). Running it on the clean dialogue track instead of the full mix gives much better results.
   - Merge words into lines: same speaker, gaps under 0.6 s. Split lines longer than 6 s at sentence ends.
6. **Cut scenes** (`cut.py`): slide a window of 20–75 s (**up to 120 s with 5+ roles**: big casts need time) that starts and ends in a pause (≥ 0.5 s without speech). A window is kept only if:
   - it has **2–10 roles** (speakers with ≥ 2 lines or ≥ 3 s of speech) and at most 14 speakers (small extras are fine: they keep their original voice),
   - no speaker has more than 70% of the lines,
   - **whole sentences**: the first line doesn't start in lowercase and the last line ends a sentence (Frasier began with "show did you have in mind?" and ended on "Well,"),
   - **the speaker never changes mid-sentence**: after a line that doesn't end in `.?!…—`, a new speaker less than 0.25 s later, **or one whose line carries on in lowercase within 4 s**, means diarization split one voice in two. Seen: a monologue cut into two "characters" (Fences); "…We offer only happiness | and good greetings." (Madagascar 2); "What did you get her? A | pen." (Friends, the "A" timed 2.5 s too early),
   - **voiceprints agree** (a speaker embedding from pyannote's own model for each sentence of each line):
     - "mixed": two sentences of one line whose voices are clearly different (cosine < 0.25) mean two people were merged into one speaker. Seen on Shrek 2's dinner, where "I just started eating. Harold! What's that supposed to mean? Dad," was a single "speaker".
     - "same voice": two roles whose average voices are this alike (cosine > 0.55) mean one person was split in two. Shrek 2's Donkey came out as two speakers at 0.57.
     - Both values are stored in `checks` (`mix`, `same`) so the thresholds can be tuned on real scenes.
   - at least 35% of the window is speech.

   Prefer windows with more back-and-forth (speaker changes per minute, plus a bonus for 30–60 s and for more roles). One video can give up to 5 scenes that don't overlap.
7. **Quality checks** (automatic, no human review):
   - **Voice leak:** run Whisper on the window's `background.wav`. More than 2 words heard with confidence above 0.5 means voices leaked: retry with the fallback separator, otherwise reject.
   - Speaker overlap (two talking at once) under 10% of speech time.
   - Average Whisper word confidence ≥ 0.6. Detected language is stored as `lang`.
   - Players' "Scene didn't work" reports catch what slips through.
8. **Encode and send:**
   - Cut the background (`bg.m4a`, AAC 96k stereo, 0.3 s fades) and the dialogue stem (`voice.m4a`, AAC 64k mono) **inside the filter** (`atrim=…,asetpts=PTS-STARTPTS,afade…`). With `-ss` after `-i` the fades ran on the file's own timeline and the first scene came out as pure silence.
   - **Every encoded track is decoded again and checked**: same length as the window (±0.15 s) and not much quieter than the source. A broken track never reaches the server.
   - Measure each line's RMS in `dialogue.wav` → `gain`.
   - `POST /api/factory/scene`.
   - Videos that give no scene go to `POST /api/factory/reject` with the reason. Download blocks and our own crashes don't reject the video.
9. **Weekly:** re-check every `ready` YouTube scene with oEmbed (`https://www.youtube.com/oembed?url=…`). A 401/404 means the video is not embeddable or gone, so set `status = 'broken'`.

### By hand

- Actions tab → "Make scenes" → "Run workflow" → paste one or more YouTube URLs (spaces between them). This works from a phone too. Pasted videos may be up to 10 minutes long; videos that already have scenes are skipped; rejected ones are tried again.
- The run's summary page lists, per video: the download method, language, words, lines and speakers, why windows were turned down, each new scene with a `dev.html?scene=<id>` link and its checks, and the time per step.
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
- Server: `scenes` table, `/api/factory/scene|known|reject|status`, `/api/media/...`, AI naming (copy `lib/ai.js`; the Romanian translation was dropped on 2026-12-14).
- `public/dev.html?scene=<id>`: plays a scene in original mode and in dub mode, with subtitles. It shows the drift between video and audio on screen.
  - **🎲 Scenă la întâmplare** (on the page with no id, and under each scene): a random ready scene for 2–6 players, skipping the ones opened on this phone.
  - **Cine joacă**: "N jucători" picks N random roles, as the game will (`castRoles` in scene-player.js), and each character can be switched by hand. The played characters go quiet and every other character keeps their original voice: 5 characters with 2 players gives 3 original voices. "Doar fundalul" silences everyone, which is how to listen for voice leaks.
- **Done when** 10 scenes made from pasted URLs play in sync on Android Chrome and iOS Safari, and the background tracks have no audible voices.
- **Status (2026-12-13, 18:00 UTC):** everything is built and live, and the factory finds and makes scenes on its own. 70 scenes are `ready` and 42 more wait for the AI (named by the nightly job): about 112 in all. Runs #12, #15 and #17 made 36, about 25 and about 50 (390, 278 and 407 runner-minutes). Sync measured muted on desktop Chrome: drift −1/−2 ms, no resyncs. Left: the phone checks (Samsung A56, iOS Safari). The free Actions minutes for December are nearly used up (about 350 left), so no more scene runs until January.
- **The free AI's daily limits** (2026-12-13): rating about 1,300 titles and naming about 40 scenes used up Workers AI's 10,000 neurons a day by 15:00 UTC; Pollinations allows 100 replies a day per address, OVH a few a minute. Added `GROQ_API_KEY` (free: 8,000 tokens a minute for gpt-oss-120b, about one scene a minute) and `GEMINI_API_KEY` (its free quota ran out within minutes). So: the factory remembers clips rated below 7 (as rejects) instead of rating them again, and **"Name waiting scenes"** (`factory-ai.yml`) runs every night at 00:20 UTC, after the limits reset: it names the scenes saved while the AI was at its limit, waiting out the per-minute limits, for at most 40 minutes.

### Phase 2: game core
- Rooms (port from Impostor), lobby + QR + rejoin, casting (with secret emotions), watch, record (section 6), waiting, premiere on phones, guessing the emotions, reveal and scores.
- Tests: full flow with 3 players, double presses, kicking someone mid-recording, rec upload permissions, the scene picker never repeating within a room.
- **Done when** 3 phones can play a whole round, with listen-back and submit working.
- **Status (2026-12-14):** built and live at https://dub-it.pages.dev. A whole round played in desktop Chrome (muted, `?test`: a pretend mic) with 2 bots (`node test/bots.mjs CODE 2`): cast, watch, 3 takes recorded, auto-aligned (−0.14 s) and uploaded, "Ascultă tot", submit, the premiere with all 9 takes, guessing, the reveal with the right points, and the next scene. Left: **3 real phones** (above all the iPhone with the mic open: speaker or earpiece, volume).
- **How it's built:**
  - `lib/rooms.js` (rooms, actions, takes) and `lib/emotions.js` (the 16 emotions; close ones like Frică/Panică are in one group, never dealt together or offered side by side).
  - `public/app.js` (the screens; built once per key and then updated, so the YouTube player survives the polls), `public/rec.js` + `rec-worklet.js` (the mic), and takes, ducking and `ctxAt()` in `scene-player.js`.
  - Tests: `test/rooms-test.mjs`, `test/rec-test.mjs`.
- **Up to 10 players (Vlad, 2026-12-14):** rooms take 10; with more players than any scene has roles, two players share a character (section 4). The factory now keeps scenes of up to 10 roles and goes after big casts first (section 8). Live counts: `/api/scenes/fit` (`fit`: a role each; `shared`: with sharing).
- **Decisions while building (Vlad agreed to the plan, 2026-12-14):**
  - Phones only; the first player hosts. The TV screen and phones starting together come in phase 4. Each phone plays the premiere when its owner taps ▶ ("gather around one phone").
  - Room phases: `lobby → cast → record → premiere → reveal`. Watching the original is each phone's own first step inside `record`; guessing is on the premiere screen.
  - A player who never submitted: their character keeps its **original voice** (not silence), and nobody guesses their emotion. Same for a kicked player.
  - "Ascultă tot" plays your takes with the other characters' original voices.
  - While the mic is on, the background drops to 25% (less of it in the take; no echo cancelling, for a clean voice).
  - A take is cut from the mic's running buffer by audio-clock time: from `t0 − 0.4` to `t1 + 1.0`, moved by the output and input latency, then auto-aligned (±0.6 s) and peak-normalised; at playback it's matched to the original line's loudness (at most 10×). Each take has its own id, so a redone take never plays an old copy.
  - A YouTube error 100/101/150 marks the scene `broken` and, before the premiere, the room gets another scene.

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
| YouTube blocks downloads from GitHub's servers | **It does (tested 2026-12-11).** Cookies from a spare account get through; if Google flags that account, export cookies from another one. Internet Archive films (phase 3) keep the library growing, and existing scenes keep working either way (only downloads are blocked, never playback). |
| Ads in the embedded player | Audio only starts once the real video is playing inside the scene's range. |
| A video can't be embedded in Romania, or was removed | YouTube error → scene marked broken at once → the room picks another. Weekly oEmbed re-check. |
| Voices leak into the background | Whisper leak check + fallback separator + player reports. |
| Wrong speaker labels (two characters merged, or one split) | Gates on speaker count and line balance; diarization runs on the clean dialogue track; player reports. |
| iOS: quiet sound or earpiece output while the mic is on | One mic stream for the whole record screen, headphones tip, test early in phase 1/2. |
| Takes out of time | Recording follows the video with cues, auto-align (±0.6 s), and listen-back before submitting. |
| Copyright / YouTube terms | Non-commercial, for fun (Vlad's call). The repo is private, there's no public scene list, background tracks are only reachable by scene id, and the video itself always comes from YouTube's own player. |
| Free-tier limits | R2 10 GB ≈ 15,000 scenes. Long polling ≈ 200 requests/hour per phone (100k/day account-wide, shared with the other games). Actions minutes: see section 8. |
