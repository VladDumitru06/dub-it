# Dub It 🎬🎙️

A party game for Vlad's Games. Everyone joins a room from their phone. The game picks a movie scene with **at least as many speaking characters as there are players**, and each player gets one character (characters nobody plays keep their original voice). Players watch the scene, then record their character's lines (they can listen back and redo a line before submitting). At the end the whole scene plays with everyone's voices dubbed in.

**Status:** phase 2: the game is playable at https://dub-it.pages.dev (phones only for now; waiting for the first test with real phones). Each player also gets a **secret emotion** to act in; after the premiere everyone guesses the others' emotions (+1 for a right guess, +1 to the actor for each right guess). See **[PLAN.md](PLAN.md)**.

## How to play

1. One player opens https://dub-it.pages.dev, writes their name and taps **Fă o cameră**. The others scan the QR code (or type the 4-letter code).
2. The host taps **▶ Începe** (2–10 players). Everyone gets a character and a secret emotion; when no scene has a character for everyone, two players share one and take turns on its lines. The host can ask for another scene or new roles, then taps **▶ Începem**.
3. Each phone: watch the scene, then record your lines one by one (a short cue, 3-2-1, speak; it plays straight back). Redo any line, **▶ Ascultă tot**, then **📤 Trimite**.
4. When everyone has sent, the **premiere** plays the scene with your voices. Guess each player's emotion from 4 choices.
5. The reveal shows the emotions, who guessed them and the points. **▶ Scena următoare** keeps the score.

For testing: `?test` mutes everything and uses a pretend mic; `node test/bots.mjs CODE 2` adds 2 bot players to a room.

Live: https://dub-it.pages.dev · Health check: https://dub-it.pages.dev/api/health · Factory state: https://dub-it.pages.dev/api/factory/status

## How it's built

- **Site:** `public/`, plain HTML/JS with no build step.
  - `scene-player.js`: the sync engine. It plays YouTube muted with our own background track in time with it, and opens the original voices only for characters nobody plays.
  - `dev.html?scene=<id>`: the scene preview. It has original and dubbed modes, subtitles, and the live gap between sound and picture. "Cine joacă" picks how many players there are (random roles); the characters nobody plays keep their original voice. Open `dev.html` with no id and tap "🎲 Scenă la întâmplare" to get a random ready scene for 2–6 players (it skips the ones already opened on that phone).
- **API:** Cloudflare Pages Functions. `functions/api/[[path]].js` hands every `/api/*` request to `lib/api.js`.
  - `lib/scenes.js`: the scene catalog and the media route (`GET /api/media/<id>/bg.m4a`, with Range support).
  - `lib/factory-api.js`: the routes the factory calls. Saving a scene also uses AI to name the characters (the lines stay in the original language).
  - `lib/ai.js`: the free AI chain from Impostor.
- **Data:**
  - D1 database `dub-it-db` (binding `DB`): rooms and the scene catalog.
  - R2 bucket `dub-it-media` (binding `MEDIA`): the scenes' tracks (`scenes/<id>/bg.m4a` and `voice.m4a`), plus players' recordings under `rec/`, which a lifecycle rule deletes after 1 day.
- **Scene factory:** `factory/` (Python), run by GitHub Actions on GitHub's servers, never on a home PC. It works through these steps:
  1. downloads the audio (yt-dlp with cookies), all of it in the first job, one video at a time from one address, then hands the files to the runners (audio not made yet is kept 3 days and made first by the next run, without YouTube);
  2. removes the voices (Demucs; a stretch where voices still leak through is dropped);
  3. works out who says what (WhisperX and pyannote);
  4. cuts 20–75 s scenes (up to 120 s when 5+ people talk; 2–10 roles) and checks them;
  5. uploads them.

## Making scenes by hand

GitHub → Actions → **Make scenes** → Run workflow:
- **Leave the links empty** to let the factory find clips itself: **very famous, funny scenes** (`factory/sources.json`: Movieclips' most viewed uploads and searches for famous sitcoms and comedy films; clips under 1M views are dropped and the AI keeps only titles it rates 7+/10). "runners" is how many machines work at most (default 4), and "minutes" is how long each one works (default 100). About 50 clips per default run. **runners 0 = download only**: right after new cookies, it saves about 68 clips' audio for the next runs (kept 3 days) without waiting for a run in progress.
- **Or paste one or more YouTube links**, separated by spaces. One machine makes those.

Each clip takes about 7–10 minutes. The run's summary page lists every new scene with a link to `dev.html?scene=<id>`. A video that gives no scene is remembered as rejected, with the reason. Scenes saved while the AI was busy wait as `ai` (hidden) and get their names from **Name waiting scenes**, which runs every night at 00:20 UTC (or by hand), and at the start of every run.

Repository secrets the factory needs:

| Secret | What |
|---|---|
| `FACTORY_KEY` | Shared with the Pages project (same name). The factory sends it as `Authorization: Bearer …` |
| `HF_TOKEN` | A Hugging Face **read** token from an account that accepted the terms of `pyannote/speaker-diarization-community-1` |
| `YT_COOKIES` | cookies.txt from a spare Google account. YouTube blocks GitHub's servers without it. It expires: when a run fails at once with "No video could be downloaded" and the summary says **YT_COOKIES has expired**, export new ones (below) |

**New YouTube cookies** (only a person can do this; it needs the spare account's sign-in):
1. Open a **private window** in Chrome and sign in to YouTube with the spare Google account.
2. Export the cookies with a cookies.txt extension allowed in private windows (Netscape format), for youtube.com.
3. **Close the private window** right away (using the session in a browser makes YouTube rotate the cookies).
4. GitHub → Settings → Secrets and variables → Actions → `YT_COOKIES` → Update, paste the whole file.
5. Run **Make scenes** with the links empty.

Other workflows: **Factory tests** (the Python unit tests, on every push that changes `factory/`, on any branch) and **YouTube download test** (tries each download method from GitHub's servers).

## Deploy

Every push to `main` runs `.github/workflows/deploy.yml`: test, then `wrangler pages deploy public`, then it waits until `/api/health` answers ok. It needs the repository secret `CLOUDFLARE_API_TOKEN`. Pages secrets: `FACTORY_KEY`; optionally `GROQ_API_KEY` / `GEMINI_API_KEY` as backups for the AI chain (Workers AI works without them).

By hand (wrangler 4 needs Node 22; with Node 20 use `wrangler@3`):

```sh
npx wrangler@3 pages deploy public --project-name dub-it --branch main
```

## Local development

```sh
node test/api-test.mjs           # API + sync-engine tests, in-memory D1/R2, no network
npx wrangler@3 pages dev public  # site + API on http://localhost:8788 (local D1/R2)
```

Python is not needed locally. New factory code goes to the `factory` branch first, where the **Factory tests** workflow runs it. It reaches `main` only once it's green.

To turn off a bad scene:

```sh
npx wrangler@3 d1 execute dub-it-db --remote --command "UPDATE scenes SET status = 'off' WHERE id = '<id>'"
```

Turned-off scenes don't count as made, so pasting the same link into **Make scenes** again re-makes them with the current factory.
