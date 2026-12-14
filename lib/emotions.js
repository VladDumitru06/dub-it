// The secret emotions (Vlad, 2026-12-14): each player reads their lines with one, and the others guess it from 4
// choices after the premiere. Plain Romanian nouns, so no he/she agreement is needed. Emotions in the same `group`
// are too close to tell apart (Frică / Panică), so they are never dealt in the same round or offered side by side.
import { rnd, shuffle } from './util.js';

export const EMOTIONS = [
  { id: 'furie', name: 'Furie', emoji: '😠' },
  { id: 'tristete', name: 'Tristețe', emoji: '😢' },
  { id: 'frica', name: 'Frică', emoji: '😱', group: 'frica' },
  { id: 'panica', name: 'Panică', emoji: '😰', group: 'frica' },
  { id: 'bucurie', name: 'Bucurie', emoji: '😄', group: 'bucurie' },
  { id: 'entuziasm', name: 'Entuziasm', emoji: '🤩', group: 'bucurie' },
  { id: 'plictiseala', name: 'Plictiseală', emoji: '🥱', group: 'somn' },
  { id: 'oboseala', name: 'Oboseală', emoji: '😴', group: 'somn' },
  { id: 'dragoste', name: 'Dragoste', emoji: '😍' },
  { id: 'dezgust', name: 'Dezgust', emoji: '🤢' },
  { id: 'suspiciune', name: 'Suspiciune', emoji: '🤨' },
  { id: 'mandrie', name: 'Mândrie', emoji: '😤' },
  { id: 'surpriza', name: 'Surpriză', emoji: '😲' },
  { id: 'jena', name: 'Jenă', emoji: '😳' },
  { id: 'gelozie', name: 'Gelozie', emoji: '😒' },
  { id: 'confuzie', name: 'Confuzie', emoji: '😕' },
];
const BY_ID = new Map(EMOTIONS.map((e) => [e.id, e]));
const groupOf = (e) => e.group || e.id;
export const emotionById = (id) => {
  const e = BY_ID.get(id);
  return e ? { id: e.id, name: e.name, emoji: e.emoji } : null;
};
export const CHOICES = 4;

// Picks `count` emotions from `pool`, no two from the same group, skipping the groups in `used`.
function pickDistinct(pool, count, used, rand) {
  const out = [];
  const groups = new Set(used);
  for (const e of shuffleWith([...pool], rand)) {
    if (out.length >= count) break;
    if (groups.has(groupOf(e))) continue;
    groups.add(groupOf(e));
    out.push(e.id);
  }
  return out;
}
const shuffleWith = (a, rand) => {
  if (rand === rnd) return shuffle(a);
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};

// One emotion per player, all from different groups (13 groups, so up to 13 players).
export function dealEmotions(pids, rand = rnd) {
  const ids = pickDistinct(EMOTIONS, pids.length, [], rand);
  return Object.fromEntries(pids.map((p, i) => [p, ids[i]]));
}

// The 4 buttons the others choose from: the real emotion and 3 decoys from other groups, shuffled.
export function choicesFor(realId, rand = rnd) {
  const real = BY_ID.get(realId);
  if (!real) throw new Error('unknown emotion ' + realId);
  const decoys = pickDistinct(EMOTIONS.filter((e) => e.id !== realId), CHOICES - 1, [groupOf(real)], rand);
  return shuffleWith([realId, ...decoys], rand);
}
