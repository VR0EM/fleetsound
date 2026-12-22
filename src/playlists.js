import crypto from 'node:crypto';
import { AdminOnlyError, UserError } from './core/errors.js';
import { savedSong, songKey } from './profiles.js';

const MAX_LISTS = 50;
const MAX_NAME = 60;
export const MAX_SONGS = 500;

/**
 * Lists of songs people make, or import from Spotify and YouTube, for everyone to play.
 * Whoever made one changes it, and so do admins. Saved in STATE_PATH. `who` is { id, name,
 * admin }, without an id where nobody signs in with Discord.
 */
export class Playlists {
  #lists = new Map(); // id → { id, name, by, byId, songs: [{ title, artist, duration, thumbnail, sourceUrl }] }

  constructor({ eventBus }) {
    this.eventBus = eventBus;
  }

  restore(saved) {
    if (!Array.isArray(saved)) return;
    const valid = saved.filter((l) => typeof l?.id === 'string' && typeof l.name === 'string' && typeof l.by === 'string' && Array.isArray(l.songs));
    this.#lists = new Map(valid.map((l) => [l.id, { ...l, songs: l.songs.filter((s) => typeof s?.title === 'string') }]));
  }

  persistent() {
    return [...this.#lists.values()];
  }

  /** Every playlist, by name. */
  all() {
    return this.persistent().sort((a, b) => a.name.localeCompare(b.name));
  }

  get(id) {
    const list = this.#lists.get(id);
    if (!list) throw new UserError('That playlist is gone.');
    return list;
  }

  /** The playlist `asked` for in /playlist: its id (picked from the suggestions), its name, or how that starts. */
  find(asked) {
    const wanted = asked.toLowerCase();
    const named = (test) => this.all().find((l) => test(l.name.toLowerCase()));
    return this.#lists.get(asked) ?? named((name) => name === wanted) ?? named((name) => name.startsWith(wanted)) ?? null;
  }

  mayChange(list, who) {
    return Boolean(who.admin) || (list.byId ? list.byId === who.id : list.by === who.name);
  }

  /** The playlist with this id, for someone who changes it. */
  #mine(id, who) {
    const list = this.get(id);
    if (!this.mayChange(list, who)) throw new AdminOnlyError(`This is ${list.by}'s playlist: only they and admins can change it.`);
    return list;
  }

  #changed() {
    this.eventBus.emit('playlists', {}); // every page reads them anew
  }

  create(rawName, tracks, who) {
    const name = nameOf(rawName);
    if (this.#lists.size >= MAX_LISTS) throw new UserError(`There are ${MAX_LISTS} playlists: delete one first.`);
    if (this.all().some((l) => l.name.toLowerCase() === name.toLowerCase() && this.mayChange(l, { ...who, admin: false }))) {
      throw new UserError(`You already have a playlist called "${name}". Open it to add songs.`);
    }
    const list = { id: crypto.randomUUID().slice(0, 8), name, by: who.name, ...(who.id && { byId: who.id }), songs: [] };
    this.#lists.set(list.id, list);
    const added = this.#fill(list, tracks);
    this.#changed();
    return { ok: true, id: list.id, name, added };
  }

  /** Adds what is not in it yet, so the same link again brings only what is new. */
  add(id, tracks, who) {
    const list = this.#mine(id, who);
    const added = this.#fill(list, tracks);
    if (added) this.#changed();
    return { ok: true, name: list.name, added };
  }

  #fill(list, tracks) {
    const there = new Set(list.songs.map(songKey));
    const fresh = tracks.map(savedSong).filter((song) => !there.has(songKey(song)) && there.add(songKey(song)));
    if (fresh.length && list.songs.length >= MAX_SONGS) throw new UserError(`"${list.name}" is full: a playlist holds ${MAX_SONGS} songs.`);
    const added = fresh.slice(0, MAX_SONGS - list.songs.length);
    list.songs.push(...added);
    return added.length;
  }

  rename(id, rawName, who) {
    const list = this.#mine(id, who);
    list.name = nameOf(rawName);
    this.#changed();
    return { ok: true, name: list.name };
  }

  /** Takes a song out. `putBack` puts it where it was. */
  removeSong(id, key, who) {
    const { songs } = this.#mine(id, who);
    const index = songs.findIndex((s) => songKey(s).trim() === key.trim());
    if (index === -1) throw new UserError('That song is not in the playlist.');
    const [song] = songs.splice(index, 1);
    this.#changed();
    return { title: song.title, putBack: () => this.#restoreSong(id, song, index) };
  }

  #restoreSong(id, song, index) {
    const { songs } = this.get(id);
    if (!songs.some((s) => songKey(s) === songKey(song))) songs.splice(index, 0, song);
    this.#changed();
    return { ok: true };
  }

  remove(id, who) {
    const list = this.#mine(id, who);
    this.#lists.delete(id);
    this.#changed();
    return {
      name: list.name,
      putBack: () => {
        this.#lists.set(id, list);
        this.#changed();
        return { ok: true };
      },
    };
  }
}

function nameOf(raw) {
  const name = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME).trim();
  if (!name) throw new UserError('A playlist needs a name.');
  return name;
}
