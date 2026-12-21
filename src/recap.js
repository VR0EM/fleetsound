/**
 * What the server listened to. The diary follows the engine's state, notes every song
 * that played for a while, and when FleetSound leaves the voice channel it hands the
 * session's set to the 'recap' event. /recap sums up the last seven days.
 */

const KEEP_MS = 30 * 24 * 3600 * 1000;
const MAX_PLAYS = 3000;
const MIN_PLAYED_S = 10; // shorter than this, it didn't really play
const MIN_SET = 3; // a session with fewer songs gets no recap
export const WEEK_MS = 7 * 24 * 3600 * 1000;

const isPlay = (p) =>
  typeof p?.title === 'string' && typeof p.by === 'string' && Number.isFinite(p.at) && Number.isFinite(p.played);

export class Diary {
  plays = [];
  #current = null; // the song playing now, noted once it moves on
  #session = null; // { start, channel } while FleetSound is in a voice channel

  constructor({ eventBus, now = Date.now } = {}) {
    this.eventBus = eventBus;
    this.now = now;
  }

  restore(plays) {
    if (Array.isArray(plays)) this.plays = plays.filter(isPlay).slice(-MAX_PLAYS);
  }

  persistent() {
    return this.plays;
  }

  /** Called with every engine state. */
  observe(state) {
    const track = state.currentTrack;
    if (state.voiceChannel.connected && !this.#session) {
      this.#session = { start: this.now(), channel: state.voiceChannel.name };
    }
    if (this.#current && this.#current.id !== track?.id) this.#note({ skipped: Boolean(track) });
    if (track) {
      this.#current ??= {
        id: track.id,
        title: track.title,
        artist: track.artist || '',
        by: track.requestedBy || 'Someone',
        duration: track.duration || 0,
        at: this.now(),
        played: 0,
      };
      this.#current.played = Math.max(this.#current.played, track.elapsed || 0);
    }
    if (!state.voiceChannel.connected && this.#session) {
      this.#note({ skipped: false });
      const { start, channel } = this.#session;
      this.#session = null;
      const set = this.plays.filter((p) => p.at >= start);
      if (set.length >= MIN_SET) this.eventBus?.emit('recap', { kind: 'session', channel, ...summarize(set) });
    }
  }

  /** The clock of the song that plays (a 'tick'). */
  heard({ id, elapsed }) {
    if (this.#current?.id === id) this.#current.played = Math.max(this.#current.played, elapsed || 0);
  }

  /** The last seven days. */
  week() {
    const since = this.now() - WEEK_MS;
    return { kind: 'week', ...summarize(this.plays.filter((p) => p.at >= since)) };
  }

  #note({ skipped }) {
    const current = this.#current;
    this.#current = null;
    if (!current || current.played < MIN_PLAYED_S) return;
    const { id, ...play } = current;
    // Moved on well before the end: skipped (a song that simply ended is not).
    play.skipped = skipped && play.duration > 0 && play.played < play.duration - 10;
    this.plays.push(play);
    const cutoff = this.now() - KEEP_MS;
    while (this.plays.length > MAX_PLAYS || (this.plays.length && this.plays[0].at < cutoff)) this.plays.shift();
  }
}

/** The numbers a recap shows. */
export function summarize(plays) {
  const count = (key) => {
    const counts = new Map();
    for (const p of plays) counts.set(key(p), (counts.get(key(p)) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1])[0] ?? null;
  };
  const dj = count((p) => p.by);
  const song = count((p) => `${p.title}\u0000${p.artist}`);
  const skips = plays.filter((p) => p.skipped);
  const quickest = skips.reduce((min, p) => (!min || p.played < min.played ? p : min), null);
  return {
    songs: plays.length,
    seconds: plays.reduce((sum, p) => sum + p.played, 0),
    topDj: dj && { name: dj[0], count: dj[1] },
    onRepeat: song && song[1] > 1 ? { title: song[0].split('\u0000')[0], artist: song[0].split('\u0000')[1], count: song[1] } : null,
    skipped: skips.length,
    quickestSkip: quickest && { title: quickest.title, played: quickest.played },
    setlist: plays.map((p) => ({ title: p.title, artist: p.artist, by: p.by })),
  };
}
