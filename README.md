# Dub It 🎬🎙️

A party game for Vlad's Games. Everyone joins a room from their phone. The game picks a movie scene with **exactly as many speaking characters as there are players**, and each player gets one character. Players watch the scene, then record their character's lines (they can listen back and redo a line before submitting). At the end the whole scene plays with everyone's voices dubbed in.

**Status:** placeholder page. The project setup and deploy pipeline are done. The game is built next, following **[PLAN.md](PLAN.md)**.

Live: https://dub-it.pages.dev · Health check: https://dub-it.pages.dev/api/health

## How it's built

- **Site:** `public/`, plain HTML/JS with no build step.
- **API:** Cloudflare Pages Functions. `functions/api/[[path]].js` hands every `/api/*` request to `lib/api.js`.
- **Data:**
  - D1 database `dub-it-db` (binding `DB`): rooms and the scene catalog.
  - R2 bucket `dub-it-media` (binding `MEDIA`): scene background tracks, plus players' recordings under `rec/`, which a lifecycle rule deletes after 1 day.
- **Scenes:** the video plays from embedded YouTube and a "voices removed" track plays in sync. Scenes are made automatically by a nightly GitHub Actions job (`factory/`, still to come). See PLAN.md.

## Deploy

Every push to `main` runs `.github/workflows/deploy.yml`: test, then `wrangler pages deploy public`, then it waits until `/api/health` answers ok. It needs the repository secret `CLOUDFLARE_API_TOKEN`.

By hand (wrangler 4 needs Node 22; with Node 20 use `wrangler@3`):

```sh
npx wrangler@3 pages deploy public --project-name dub-it --branch main
```

## Local development

```sh
node test/api-test.mjs           # API tests, in-memory D1/R2, no network
npx wrangler@3 pages dev public  # site + API on http://localhost:8788 (local D1/R2)
```
