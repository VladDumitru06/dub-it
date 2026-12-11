// The YouTube IFrame API: loading it once (as in Guess the Song) and making a player for a scene.
// No DOM work happens when this file is imported, so Node tests can import the modules that use it.

export const YT_STATE = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };
export const STATE_NAME = { '-1': 'nepornit', 0: 'gata', 1: 'merge', 2: 'pauză', 3: 'se încarcă', 5: 'pregătit' };

// YouTube's player error codes → why the scene can't play here (wording from Guess the Song's ro.js).
const ERRORS = {
  2: 'YouTube spune că linkul videoclipului nu e valid.',
  5: 'Playerul YouTube nu poate reda acest videoclip în acest browser.',
  100: 'Videoclipul a fost șters sau făcut privat.',
  101: 'YouTube nu redă videoclipul ăsta în afara youtube.com: cine l-a încărcat a blocat alte site-uri, are restricție de vârstă sau nu e disponibil în țara ta.',
  153: 'Playerul YouTube a refuzat să-l încarce pe acest site.',
};
ERRORS[150] = ERRORS[101];
export const ytErrorText = (code) => ERRORS[code] || `Playerul YouTube nu l-a putut reda (eroarea ${code}).`;
// These mean the scene will never play here: the server marks it broken at once (phase 2, the room's report).
export const FATAL_ERRORS = [2, 5, 100, 101, 150];

let api = null;
export function loadYouTubeApi() {
  if (!api) {
    api = new Promise((resolve, reject) => {
      if (window.YT && window.YT.Player) return resolve();
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => { if (prev) prev(); resolve(); };
      const s = document.createElement('script');
      s.src = 'https://www.youtube.com/iframe_api';
      s.async = true;
      s.onerror = () => { api = null; reject(new Error('Playerul YouTube nu s-a încărcat.')); };
      document.head.append(s);
    });
  }
  return api;
}

// A muted-by-default player with no YouTube controls (the game drives it). Resolves when it's ready.
export async function makePlayer(el, videoId, { onState, onError } = {}) {
  await loadYouTubeApi();
  return new Promise((resolve) => {
    const player = new window.YT.Player(el, {
      host: 'https://www.youtube-nocookie.com',
      videoId,
      width: '100%',
      height: '100%',
      playerVars: { controls: 0, disablekb: 1, playsinline: 1, rel: 0, iv_load_policy: 3, fs: 0, cc_load_policy: 0, origin: location.origin },
      events: {
        onReady: () => resolve(player),
        onStateChange: (e) => onState && onState(e.data),
        onError: (e) => onError && onError(e.data),
      },
    });
  });
}
