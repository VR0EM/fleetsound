import { el, escapeHtml, reducedMotion, stored } from './common.js';

/** Lyrics: the song's lines in the stage, the current one lit, as the song plays. */
export function createLyrics({ state, seekTo }) {
  let lyricsOn = stored.get('fleetsound-lyrics') === 'on';
  let lyricsFor; // the track id the shown lines belong to
  let lyricLines = [];
  let litLine = -1;
  let stateAt = performance.now(); // when the last elapsed time arrived, to move between ticks

  function songSeconds() {
    const t = state()?.currentTrack;
    if (!t) return 0;
    return t.elapsed + (state().isPlaying ? (performance.now() - stateAt) / 1000 : 0);
  }

  async function loadLyrics() {
    const id = state()?.currentTrack?.id ?? null;
    if (!lyricsOn || id === lyricsFor) return;
    lyricsFor = id;
    lyricLines = [];
    litLine = -1;
    const box = el('lyrics');
    box.innerHTML = id ? '<p class="lyrics-note">Looking for lyrics…</p>' : '<p class="lyrics-note">Nothing playing.</p>';
    if (!id) return;
    const res = await fetch('/api/lyrics').then((r) => r.json()).catch(() => null);
    if (!res?.ok && id === lyricsFor) {
      lyricsFor = undefined; // asked again with the next change, or once the connection is back
      box.innerHTML = '<p class="lyrics-note">Could not load the lyrics.</p>';
      return;
    }
    if (res?.trackId !== lyricsFor) return; // the song changed meanwhile
    lyricLines = res.lines ?? [];
    box.innerHTML = lyricLines.length
      ? lyricLines.map((l) => `<p data-at="${l.at}">${escapeHtml(l.text)}</p>`).join('')
      : '<p class="lyrics-note">No lyrics found for this song.</p>';
    box.scrollTop = 0;
  }

  function showLyrics(on) {
    lyricsOn = on;
    stored.set('fleetsound-lyrics', on ? 'on' : 'off');
    el('lyricsBtn').setAttribute('aria-pressed', String(on));
    el('stage').classList.toggle('show-lyrics', on);
    el('lyrics').hidden = !on;
    lyricsFor = undefined;
    loadLyrics();
  }

  // The lit line follows the song; the view scrolls it to the middle, gently.
  setInterval(() => {
    if (!lyricsOn || !lyricLines.length) return;
    const now = songSeconds();
    let index = -1;
    while (index + 1 < lyricLines.length && lyricLines[index + 1].at <= now) index += 1;
    if (index === litLine) return;
    const rows = el('lyrics').children;
    rows[litLine]?.classList.remove('lit');
    litLine = index;
    const row = rows[index];
    if (!row) return;
    row.classList.add('lit');
    const box = el('lyrics');
    box.scrollTo({ top: row.offsetTop - box.clientHeight / 2 + row.offsetHeight / 2, behavior: reducedMotion.matches ? 'auto' : 'smooth' });
  }, 200);

  el('lyricsBtn').addEventListener('click', () => showLyrics(!lyricsOn));
  el('lyrics').addEventListener('click', (e) => {
    const row = e.target.closest('[data-at]');
    if (row) seekTo(Number(row.dataset.at));
  });

  if (lyricsOn) showLyrics(true);

  return {
    /** The time of the song that plays was just set. */
    moved: () => (stateAt = performance.now()),
    /** Called with every state: the button, and another song's lines. */
    render() {
      el('lyricsBtn').hidden = !state().currentTrack && !lyricsOn;
      if (lyricsOn) loadLyrics();
    },
  };
}
