import { songName } from './core/titles.js';

/**
 * What the server listened to. The diary follows the engine's state, notes every song
 * that played for a while, and when FleetSound leaves the voice channel it hands the
 * session's set to the 'recap' event. /recap sums up the last week, month or year;
 * src/stats.js makes the statistics out of it.
 */

export const DAY_MS = 24 * 3600 * 1000;
const KEEP_MS = 365 * DAY_MS;
const MIN_PLAYED_S = 10; // shorter than this, it didn't really play
const END_S = 10; // this close to its end, a song was played whole
const MIN_SET = 3; // a session with fewer songs gets no recap

const isPlay = (p) =>
  typeof p?.title === 'string' && typeof p.by === 'string' && Number.isFinite(p.at) && Number.isFinite(p.played);
const isPress = (p) => typeof p?.sound === 'string' && typeof p.by === 'string' && Number.isFinite(p.at);

const isWhole = (p) => p.duration > 0 && p.played >= p.duration - END_S;
/** Picked by a person: not by autoplay, and not played from someone's Spotify app. */
export const byPerson = (p) => Boolean(p.byId) || (p.by !== 'Autoplay' && p.by !== 'Spotify');
/** The 100th, 250th, 500th, 1000th, 2500th… */
const isMilestone = (n) => n >= 100 && /^(1|25|5)0+$/.test(n);

/** Its link, to play it again; and its cover, unless that follows from the link (see coverOf). */
function sourceOf({ sourceUrl, thumbnail }) {
  const link = /^https:\/\//.test(sourceUrl ?? '') && { sourceUrl };
  return { ...link, ...(thumbnail && !videoId(sourceUrl) && { thumbnail }) };
}

const videoId = (url) => url?.match(/^https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})$/)?.[1];

/** The cover of a noted song: every YouTube video has one at a fixed address. */
export const coverOf = (play) => play.thumbnail ?? (videoId(play.sourceUrl) && `https://i.ytimg.com/vi/${videoId(play.sourceUrl)}/mqdefault.jpg`);

export class Diary {
  total = 0; // songs noted since the start, also those over a year ago
  #plays = [];
  #presses = []; // { sound, by, at }: who played a sound
  #names = new Map(); // Discord id → the name they go by now
  #current = null; // the song playing now, noted once it moves on
  #ids = new WeakMap(); // a play → the id its song had in the queue
  #session = null; // { start, channel } while FleetSound is in a voice channel

  /** `file`: see openHistory; without one nothing is saved. */
  constructor({ eventBus, now = Date.now, features = { on: () => true }, file = null } = {}) {
    this.eventBus = eventBus;
    this.now = now;
    this.features = features;
    this.file = file;
  }

  /** What played, oldest first; nothing while the history is off. */
  get plays() {
    return this.features.on('history') ? this.#plays : [];
  }

  get presses() {
    return this.features.on('people') ? this.#presses : [];
  }

  nameOf(person) {
    return this.#names.get(person) ?? person;
  }

  /** Who picked a song: their id. One noted before there were ids goes to whoever has that name now. */
  pickerOf() {
    const ids = new Map([...this.#names].map(([id, name]) => [name, id]));
    return (play) => play.byId ?? ids.get(play.by) ?? play.by;
  }

  /** Takes back what was saved: plays, sounds and names, in any order. `moved`: some of it was not in the file yet. */
  restore(entries, { total = 0, moved = false } = {}) {
    if (!Array.isArray(entries)) return;
    // By their moment: a song that went on after an interruption was written twice, the last one counts.
    this.#plays = [...new Map(entries.filter(isPlay).map((p) => [p.at, p])).values()].sort((a, b) => a.at - b.at);
    this.#presses = entries.filter(isPress);
    this.#names = new Map(entries.filter((e) => typeof e?.person === 'string').map((e) => [e.person, e.name]));
    this.total = Math.max(total, this.#plays.length);
    if (!this.file) return;
    this.#forgetOld();
    if (moved || this.#lines().length < entries.length) this.file.replace(this.#lines());
  }

  #lines() {
    return [...[...this.#names].map(([person, name]) => ({ person, name })), ...this.#plays, ...this.#presses];
  }

  /** Everything that was kept, gone for good. */
  erase() {
    this.#plays = [];
    this.#presses = [];
    this.#names.clear();
    this.total = 0;
    this.file?.replace([]);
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
    if (this.#current?.id !== id) return;
    this.#current.played = Math.max(this.#current.played, elapsed || 0);
  }

  /** Someone ({ id, name }) skips the song that plays; the engine says so before it moves on. */
  skipped({ track, by }) {
    if (this.#current?.id === track) this.#current.skipper = by;
  }

  /** Someone played a sound. */
  pressed({ sound, id, name }) {
    if (!this.features.on('people')) return;
    const press = { sound, by: this.#meet({ id, name }), at: this.now() };
    this.#presses.push(press);
    this.file?.add(press);
  }

  #follow(track) {
    const elapsed = track.elapsed || 0;
    // On repeat, the same song starts over: that is one more play.
    if (this.#current && elapsed < 5 && isWhole(this.#current)) this.#note({ skipped: false });
    if (!this.#current) {
      this.#current = this.#interrupted(track, elapsed) ?? {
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
    }
    this.#current.played = Math.max(this.#current.played, elapsed);
  }

  /** A song that goes on after /leave or Spotify came between is still the same play: taken back out. */
  #interrupted(track, elapsed) {
    const index = elapsed > 0 ? this.#plays.findLastIndex((p) => this.#ids.get(p) === track.id && !isWhole(p)) : -1;
    return index === -1 ? null : { ...this.#plays.splice(index, 1)[0], id: track.id, again: true };
  }

  /** Someone by their id (or name, without one), whose name is kept for later. */
  #meet({ id, name }) {
    if (!id || id === name) return name;
    if (this.#names.get(id) !== name) {
      this.#names.set(id, name);
      this.file?.add({ person: id, name });
    }
    return id;
  }

  /** The last so many days. */
  last(days) {
    const since = this.now() - days * DAY_MS;
    return { kind: 'days', days, ...summarize(this.plays.filter((p) => p.at >= since)) };
  }

  /** How often a song played before, and the first time: { times, first: { by, at } }. */
  about(track) {
    const name = songName(track);
    const plays = this.plays.filter((p) => songName(p) === name || (p.sourceUrl && p.sourceUrl === track.sourceUrl));
    return { times: plays.length, first: plays[0] ? { by: this.nameOf(plays[0].byId ?? plays[0].by), at: plays[0].at } : null };
  }

  #note({ skipped }) {
    const current = this.#current;
    this.#current = null;
    if (!current || current.played < MIN_PLAYED_S || !this.features.on('history')) return;
    const { id, skipper, again, skippedBy, ...play } = current;
    if (play.byId) this.#meet({ id: play.byId, name: play.by });
    // Moved on well before the end: skipped (a song that simply ended is not).
    play.skipped = skipped && play.duration > 0 && !isWhole(play);
    if (play.skipped && skipper && this.features.on('people')) play.skippedBy = this.#meet(skipper);
    this.#ids.set(play, id);
    this.#plays.push(play);
    this.file?.add(play);
    this.#forgetOld();
    if (again) return;
    this.total += 1;
    if (isMilestone(this.total) && this.features.on('facts')) {
      this.eventBus?.emit('milestone', { total: this.total, title: play.title, artist: play.artist, sourceUrl: play.sourceUrl, thumbnail: coverOf(play), by: play.by });
    }
  }

  #forgetOld() {
    const cutoff = this.now() - KEEP_MS;
    for (const list of [this.#plays, this.#presses]) while (list.length && list[0].at < cutoff) list.shift();
  }
}

/** The numbers a recap shows. */
export function summarize(plays) {
  const count = (list, key) => {
    const counts = new Map();
    for (const p of list) counts.set(key(p), (counts.get(key(p)) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1])[0] ?? null;
  };
  const dj = count(plays.filter(byPerson), (p) => p.by);
  const song = count(plays, (p) => `${p.title}\u0000${p.artist}`);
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
