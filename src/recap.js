/**
 * What the server listened to. The diary follows the engine's state, notes every song
 * that played for a while, and when FleetSound leaves the voice channel it hands the
 * session's set to the 'recap' event. /recap sums up the last seven days.
 */

const KEEP_MS = 365 * 24 * 3600 * 1000;
const MAX_PLAYS = 5000; // some 300 bytes each
const MIN_PLAYED_S = 10; // shorter than this, it didn't really play
const END_S = 10; // this close to its end, a song was played whole
const MIN_SET = 3; // a session with fewer songs gets no recap
export const WEEK_MS = 7 * 24 * 3600 * 1000;

const isPlay = (p) =>
  typeof p?.title === 'string' && typeof p.by === 'string' && Number.isFinite(p.at) && Number.isFinite(p.played);

const isWhole = (p) => p.duration > 0 && p.played >= p.duration - END_S;

/** Its link, to play it again; and its cover, unless that follows from the link (see coverOf). */
function sourceOf({ sourceUrl, thumbnail }) {
  const link = /^https:\/\//.test(sourceUrl ?? '') && { sourceUrl };
  return { ...link, ...(thumbnail && !videoId(sourceUrl) && { thumbnail }) };
}

const videoId = (url) => url?.match(/^https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})$/)?.[1];

/** The cover of a noted song: every YouTube video has one at a fixed address. */
export const coverOf = (play) => play.thumbnail ?? (videoId(play.sourceUrl) && `https://i.ytimg.com/vi/${videoId(play.sourceUrl)}/mqdefault.jpg`);

export class Diary {
  plays = [];
  #current = null; // the song playing now, noted once it moves on
  #ids = new WeakMap(); // a play → the id its song had in the queue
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
    if (track) this.#follow(track);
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

  #follow(track) {
    const elapsed = track.elapsed || 0;
    // On repeat, the same song starts over: that is one more play.
    if (this.#current && elapsed < 5 && isWhole(this.#current)) this.#note({ skipped: false });
    this.#current ??= this.#interrupted(track, elapsed) ?? {
      id: track.id,
      title: track.title,
      artist: track.artist || '',
      by: track.requestedBy || 'Someone',
      ...(track.requesterId && { byId: track.requesterId }),
      ...sourceOf(track),
      duration: track.duration || 0,
      at: this.now(),
      played: 0,
    };
    this.#current.played = Math.max(this.#current.played, elapsed);
  }

  /** A song that goes on after /leave or Spotify came between is still the same play: taken back out. */
  #interrupted(track, elapsed) {
    const index = elapsed > 0 ? this.plays.findLastIndex((p) => this.#ids.get(p) === track.id && !isWhole(p)) : -1;
    return index === -1 ? null : { ...this.plays.splice(index, 1)[0], id: track.id };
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
    play.skipped = skipped && play.duration > 0 && !isWhole(play);
    this.#ids.set(play, id);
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
