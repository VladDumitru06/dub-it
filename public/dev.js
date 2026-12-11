// dev.html?scene=<id>: plays one scene in original mode and in dub mode, with the live gap between sound and
// picture, to check the factory's scenes and the sync engine on real phones.
import { ScenePlayer } from './scene-player.js';
import { STATE_NAME } from './yt.js';

const RECENT = 'dubit:recent';
const NUDGE = 'dubit:nudge';
const $ = (sel, root = document) => root.querySelector(sel);
const lsGet = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } };

// Backwards' h(): h('div', {class: 'x', onclick: f}, kids…)
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style') el.style.cssText = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  const add = (kid) => {
    if (kid == null || kid === false) return;
    if (Array.isArray(kid)) kid.forEach(add);
    else el.append(kid.nodeType ? kid : String(kid));
  };
  kids.forEach(add);
  return el;
}

const app = $('#app');
const head = () => h('h1', null, h('span', { class: 'logo' }, 'Dub It'), ' · probă scenă');
const id = (new URLSearchParams(location.search).get('scene') || '').trim().toLowerCase();
if (id) open(id); else picker();

function picker(msg) {
  const input = h('input', { type: 'text', placeholder: 'ID-ul scenei (10 caractere)', autocomplete: 'off', style: 'flex:1' });
  const go = () => { const v = input.value.trim().toLowerCase(); if (v) location.search = '?scene=' + encodeURIComponent(v); };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  const recent = lsGet(RECENT, []);
  app.replaceChildren(
    head(),
    msg ? h('p', { class: 'bad' }, msg) : null,
    h('div', { class: 'card stack' },
      h('p', { class: 'muted small' }, 'Linkul fiecărei scene noi e în rezumatul rulării „Make scenes” de pe GitHub.'),
      h('div', { class: 'row' }, input, h('button', { class: 'btn primary', onclick: go }, 'Deschide'))),
    recent.length ? h('div', { class: 'card stack' }, h('h2', null, 'Deschise pe acest telefon'),
      h('ul', { class: 'lines' }, recent.map((r) => h('li', { onclick: () => { location.search = '?scene=' + r.id; } },
        h('span', { class: 't' }, r.id), h('span', null, r.title))))) : null,
  );
}

async function open(sceneId) {
  let scene;
  try {
    const r = await fetch('/api/scenes/' + encodeURIComponent(sceneId));
    if (r.status === 404) return picker('Scena nu există sau a fost ștearsă.');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    scene = await r.json();
  } catch (e) {
    return picker('Nu am putut încărca scena: ' + e.message);
  }
  lsSet(RECENT, [{ id: scene.id, title: scene.title }, ...lsGet(RECENT, []).filter((x) => x.id !== scene.id)].slice(0, 20));
  render(scene);
}

function render(scene) {
  const roles = scene.chars.map((c, i) => (c.role ? i : -1)).filter((i) => i >= 0);
  const fmt = (t) => t.toFixed(1) + ' s';
  const yt = `https://www.youtube.com/watch?v=${scene.videoId}&t=${Math.floor(scene.start)}s`;
  let sp = null;
  let mode = 'dub';
  let who = 'all'; // which characters are dubbed: 'all', 'none' or a character's number
  let lang = 'orig';
  let nudge = Number(lsGet(NUDGE, 0)) || 0;

  const voiced = () => (who === 'all' ? new Set(scene.chars.map((_, i) => i)) : who === 'none' ? new Set() : new Set([Number(who)]));
  const highlight = () => (who === 'all' || who === 'none' ? -1 : Number(who));

  // ---- controls ----
  const btnOrig = h('button', { class: 'btn', disabled: true, onclick: () => play('original') }, '▶ Original');
  const btnDub = h('button', { class: 'btn primary', disabled: true, onclick: () => play('dub') }, '▶ Dublat');
  const btnStop = h('button', { class: 'btn', disabled: true, onclick: () => sp && sp.stop() }, '■ Stop');
  const whoSel = h('select', { onchange: () => { who = whoSel.value; apply(); if (sp && sp.playing && mode === 'dub') sp.resync(); } },
    h('option', { value: 'all' }, 'Toate personajele (se aude doar fundalul)'),
    roles.map((i) => h('option', { value: String(i) }, `Doar ${scene.chars[i].name} (ceilalți cu vocea originală)`)),
    h('option', { value: 'none' }, 'Niciunul (toate vocile originale)'));
  const langBtns = ['orig', 'ro'].map((l) => h('button', { type: 'button', 'aria-pressed': String(l === lang), onclick: () => {
    lang = l;
    langBtns.forEach((b, k) => b.setAttribute('aria-pressed', String(['orig', 'ro'][k] === l)));
    apply();
  } }, l === 'orig' ? 'Original' : 'Română'));
  const nudgeVal = h('b', null, '');
  const nudgeIn = h('input', { type: 'range', min: -300, max: 300, step: 10, value: nudge, oninput: () => {
    nudge = Number(nudgeIn.value);
    lsSet(NUDGE, nudge);
    showNudge();
    apply();
    if (sp && sp.playing && mode === 'dub') sp.resync();
  } });
  const showNudge = () => { nudgeVal.textContent = (nudge > 0 ? '+' : '') + nudge + ' ms'; };
  showNudge();

  // ---- live numbers ----
  const big = h('div', { class: 'big' }, '–');
  const cells = {};
  const stat = (k, label) => [h('b', null, label), (cells[k] = h('span', null, '–'))];
  const stats = h('div', { class: 'stats' },
    stat('state', 'YouTube'), stat('time', 'Timp în scenă'), stat('audio', 'Sunetul nostru'), stat('drift', 'Decalaj acum'),
    stat('median', 'Decalaj (median)'), stat('resyncs', 'Resincronizări'), stat('latency', 'Latență ieșire'), stat('source', 'Timpul vine din'));
  const logEl = h('div', { class: 'log' });
  const log = (msg) => {
    const t = new Date().toLocaleTimeString('ro-RO', { hour12: false });
    logEl.prepend(t + '  ' + msg + '\n');
    while (logEl.childNodes.length > 60) logEl.lastChild.remove();
  };
  const ms = (x) => (x == null ? '–' : (x > 0 ? '+' : '') + Math.round(x) + ' ms');
  const onStats = (s) => {
    cells.state.textContent = STATE_NAME[s.state] ?? String(s.state);
    cells.time.textContent = s.time == null ? '–' : fmt(s.time);
    cells.audio.textContent = mode === 'original' ? 'nu (sunetul YouTube)' : s.audio ? 'pornit' : 'oprit';
    cells.drift.textContent = ms(s.drift);
    cells.median.textContent = ms(s.median);
    cells.resyncs.textContent = String(s.resyncs);
    cells.latency.textContent = s.latency == null ? '–' : Math.round(s.latency) + ' ms';
    cells.source.textContent = s.source;
    const m = s.median;
    big.textContent = m == null || mode === 'original' ? '–' : ms(m);
    big.className = 'big ' + (m == null ? '' : Math.abs(m) < 60 ? 'ok' : Math.abs(m) < RESYNC ? 'warn' : 'bad');
  };
  const RESYNC = 150;

  // ---- lines ----
  const linesEl = h('ul', { class: 'lines' }, scene.lines.map((l) => {
    const c = scene.chars[l.c];
    return h('li', { style: `--c:${c.color}`, onclick: () => play(mode, Math.max(0, l.t0 - 1)) },
      h('span', { class: 't' }, fmt(l.t0)),
      h('span', null, h('span', { class: 'who' }, c.name), ' ', l.text, l.ro && l.ro !== l.text ? h('div', { class: 'ro' }, l.ro) : null));
  }));

  const playerEl = h('div');
  const errEl = h('p', { class: 'bad', hidden: true });
  const checks = scene.checks || {};
  app.replaceChildren(
    head(),
    h('div', { class: 'card stack' },
      h('h2', null, scene.title),
      h('p', { class: 'muted small' },
        `${scene.n} roluri · ${scene.chars.length} personaje · ${fmt(scene.duration)} · limba ${scene.lang} · `,
        h('a', { href: yt, target: '_blank', rel: 'noopener' }, 'pe YouTube ↗'),
        scene.status !== 'ready' ? h('span', { class: 'bad' }, ` · stare: ${scene.status}`) : null),
      h('div', { class: 'row' }, scene.chars.map((c) => h('span', { class: 'chip' + (c.role ? '' : ' extra'), style: `--c:${c.color}` },
        h('span', { class: 'dot' }), c.name, c.role ? null : h('span', { class: 'muted small' }, '· vocea originală'))))),
    playerEl,
    errEl,
    h('div', { class: 'row' }, btnOrig, btnDub, btnStop),
    h('div', { class: 'card stack' },
      h('label', { class: 'stack' }, h('span', null, 'Cine e dublat (replicile lor tac)'), whoSel),
      h('div', { class: 'row' }, h('span', null, 'Subtitrare'), h('div', { class: 'seg' }, langBtns)),
      h('label', { class: 'stack' },
        h('span', null, 'Corecție sunet: ', nudgeVal),
        nudgeIn,
        h('span', { class: 'muted small' }, 'Dacă sunetul vine înaintea imaginii, mută spre dreapta. Se ține minte pe acest telefon.'))),
    h('div', { class: 'card stack' }, h('div', { class: 'row' }, h('span', null, 'Decalaj sunet–imagine'), big), stats, logEl),
    h('div', { class: 'card stack' }, h('h2', null, 'Replici'), h('p', { class: 'muted small' }, 'Atinge o replică ca să pornești de acolo.'), linesEl),
    h('p', { class: 'muted small' },
      `Verificări: voci în fundal ${checks.leak ?? '?'} cuvinte (${checks.sep ?? '?'})${checks.heard ? ` „${checks.heard}”` : ''} · ` +
      `vorbit peste ${checks.overlap != null ? Math.round(checks.overlap * 100) + '%' : '?'} · încredere ${checks.conf ?? '?'} · ` +
      `nume: ${scene.ai?.names ?? 'implicite'} · RO: ${scene.ai?.ro ?? 'lipsește'}`),
  );

  function apply() {
    if (!sp) return;
    sp.setOptions({ voiced: voiced(), nudgeMs: nudge, subtitles: { lang, highlightChar: highlight() } });
  }

  function play(m, from = 0) {
    if (!sp) return;
    mode = m;
    btnOrig.classList.toggle('on', m === 'original');
    btnDub.classList.toggle('on', m === 'dub');
    errEl.hidden = true;
    sp.setOptions({ sound: m });
    apply();
    sp.play(from);
  }

  log('se încarcă video-ul și sunetul…');
  ScenePlayer.create(playerEl, scene, {
    sound: 'dub', voiced: voiced(), nudgeMs: nudge, subtitles: { lang, highlightChar: highlight() },
    onStats, onLog: log,
    onEnd: () => { btnOrig.classList.remove('on'); btnDub.classList.remove('on'); },
    onError: ({ code, reason }) => { errEl.hidden = false; errEl.textContent = `Scena nu merge aici (eroarea YouTube ${code}). ${reason}`; },
  }).then((p) => {
    sp = p;
    window.sp = p; // for checking from the console
    [btnOrig, btnDub, btnStop].forEach((b) => { b.disabled = false; });
  }).catch((e) => {
    errEl.hidden = false;
    errEl.textContent = 'Nu am putut pregăti scena: ' + e.message;
    log('eroare: ' + e.message);
  });
}
