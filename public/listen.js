import { coverUrl, el } from './common.js';

/**
 * Listen along: the server sends the same audio as Discord gets as an MP3 stream, for whoever
 * can't be in the voice channel. The phone's lock screen shows the song.
 */
export function createListening({ state }) {
  let listenAudio = null;
  let latestListen = null; // { available, listeners } from the server

  /** How far this browser plays behind the server: what it has buffered but not played yet. */
  function listenDelayMs() {
    const { buffered, currentTime } = listenAudio;
    const ahead = buffered.length ? buffered.end(buffered.length - 1) - currentTime : 0;
    return Math.max(0, ahead) * 1000 + 100;
  }

  function setListening(on) {
    if (on && !listenAudio) {
      const audio = new Audio('/api/listen');
      listenAudio = audio;
      audio.addEventListener('error', () => listenAudio === audio && setListening(false));
      audio.play().catch(() => listenAudio === audio && setListening(false));
      renderMediaSession.key = null;
      renderMediaSession(state()?.currentTrack);
    } else if (!on && listenAudio) {
      const audio = listenAudio;
      listenAudio = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load(); // closes the connection
    }
    renderListen();
  }

  function renderListen(listen = latestListen) {
    latestListen = listen;
    const btn = el('listenBtn');
    btn.hidden = !listen?.available;
    btn.classList.toggle('listening', Boolean(listenAudio));
    btn.setAttribute('aria-pressed', String(Boolean(listenAudio)));
    const others = (listen?.listeners ?? 0) - (listenAudio ? 1 : 0);
    btn.title = `${listenAudio ? 'Stop listening' : 'Listen along in this browser'}${others > 0 ? ` · ${others} listening` : ''}`;
  }

  function renderMediaSession(track) {
    if (!listenAudio || !('mediaSession' in navigator)) return;
    const key = track ? track.id : '';
    if (renderMediaSession.key === key) return;
    renderMediaSession.key = key;
    navigator.mediaSession.metadata = track
      ? new MediaMetadata({
        title: track.title,
        artist: track.artist,
        album: 'FleetSound',
        artwork: coverUrl(track.thumbnail) ? [{ src: track.thumbnail }] : [],
      })
      : null;
  }

  el('listenBtn').addEventListener('click', () => setListening(!listenAudio));
  if ('mediaSession' in navigator) {
    navigator.mediaSession.setActionHandler('pause', () => setListening(false));
    navigator.mediaSession.setActionHandler('stop', () => setListening(false));
  }

  return {
    render: renderListen,
    renderSong: renderMediaSession,
    /** { available, listeners }, as the server last said. */
    info: () => latestListen,
    /** How far the audio in this browser runs behind, or null when nobody listens here. */
    delayMs: () => (listenAudio ? listenDelayMs() : null),
  };
}
