import { UserError } from './core/errors.js';

/**
 * What each person keeps: an intro sound that plays when they join the voice channel, and
 * their favourite songs. Saved in STATE_PATH, by Discord user id, so a new nickname loses
 * nothing and someone taking an old one gets nothing. `who` is { id, name }, or just a
 * name where there is no id (the simulation).
 */

const MAX_FAVORITES = 500;

/** How a song is recognised: its link, or its artist and title. */
export function songKey(track) {
  return /^https:\/\//.test(track.sourceUrl ?? '') ? track.sourceUrl : `${track.artist}|${track.title}`.toLowerCase();
}

const keyOf = (who) => (typeof who === 'string' ? who : who?.id || who?.name || '');

export class Profiles {
  #people = new Map(); // id (or name) → { intro, favorites: [{ title, artist, duration, thumbnail, sourceUrl }] }

  constructor({ eventBus }) {
    this.eventBus = eventBus;
  }

  restore(saved) {
    if (!saved || typeof saved !== 'object') return;
    for (const [key, p] of Object.entries(saved)) {
      const favorites = Array.isArray(p?.favorites) ? p.favorites.filter((f) => typeof f?.title === 'string') : [];
      this.#people.set(key, { intro: typeof p?.intro === 'string' ? p.intro : null, favorites });
    }
  }

  persistent() {
    return Object.fromEntries(this.#people);
  }

  /**
   * For the Web UI: intros and which songs are liked (as keys). Only `who`'s own in
   * production, as they are nobody else's business; everyone's in the simulation.
   */
  summary(who = null) {
    const own = who && this.#key(who);
    return Object.fromEntries(
      [...this.#people]
        .filter(([key]) => !who || key === own)
        .map(([key, p]) => [key, { intro: p.intro, liked: p.favorites.map(songKey) }])
    );
  }

  /** The key for `who`; a profile saved by name (before ids) moves to their id once seen. */
  #key(who) {
    if (who?.id && who.name && !this.#people.has(who.id) && this.#people.has(who.name)) {
      this.#people.set(who.id, this.#people.get(who.name));
      this.#people.delete(who.name);
      queueMicrotask(() => this.#changed());
    }
    return keyOf(who);
  }

  #person(who) {
    const key = this.#key(who);
    if (!this.#people.has(key)) this.#people.set(key, { intro: null, favorites: [] });
    return this.#people.get(key);
  }

  #changed() {
    this.eventBus.emit('profiles');
  }

  intro(who) {
    return this.#people.get(this.#key(who))?.intro ?? null;
  }

  setIntro(who, sound) {
    this.#person(who).intro = sound;
    this.#changed();
  }

  /** A sound was removed from the soundboard: it is nobody's intro any more. */
  forgetSound(sound) {
    let changed = false;
    for (const p of this.#people.values()) {
      if (p.intro === sound) {
        p.intro = null;
        changed = true;
      }
    }
    if (changed) this.#changed();
  }

  favorites(who) {
    return [...(this.#people.get(this.#key(who))?.favorites ?? [])];
  }

  /** The favourite with this key (see songKey). */
  favorite(who, key) {
    const found = this.favorites(who).find((f) => songKey(f).trim() === key.trim());
    if (!found) throw new UserError('That song is not in your favourites.');
    return found;
  }

  /** Likes `track`, or unlikes it when it was liked already. */
  toggleFavorite(who, track) {
    if (!track) throw new UserError('Nothing is playing to like.');
    const person = this.#person(who);
    const key = songKey(track);
    const index = person.favorites.findIndex((f) => songKey(f) === key);
    if (index === -1) {
      if (person.favorites.length >= MAX_FAVORITES) throw new UserError(`You have ${MAX_FAVORITES} favourites: unlike one first.`);
      const { title, artist, duration, thumbnail, sourceUrl } = track;
      person.favorites.push({ title, artist, duration, thumbnail, sourceUrl });
    } else {
      person.favorites.splice(index, 1);
    }
    this.#changed();
    return { ok: true, liked: index === -1, title: track.title };
  }
}
