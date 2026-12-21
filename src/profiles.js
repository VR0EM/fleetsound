import { UserError } from './core/errors.js';

/**
 * What each person keeps, by their name in the server: an intro sound that plays when
 * they join the voice channel, and their favourite songs. Saved in STATE_PATH.
 */

const MAX_FAVORITES = 500;

/** How a song is recognised: its link, or its artist and title. */
export function songKey(track) {
  return /^https:\/\//.test(track.sourceUrl ?? '') ? track.sourceUrl : `${track.artist}|${track.title}`.toLowerCase();
}

export class Profiles {
  #people = new Map(); // name → { intro, favorites: [{ title, artist, duration, thumbnail, sourceUrl }] }

  constructor({ eventBus }) {
    this.eventBus = eventBus;
  }

  restore(saved) {
    if (!saved || typeof saved !== 'object') return;
    for (const [name, p] of Object.entries(saved)) {
      const favorites = Array.isArray(p?.favorites) ? p.favorites.filter((f) => typeof f?.title === 'string') : [];
      this.#people.set(name, { intro: typeof p?.intro === 'string' ? p.intro : null, favorites });
    }
  }

  persistent() {
    return Object.fromEntries(this.#people);
  }

  /** For the Web UI: everyone's intro and which songs they like (as keys). */
  summary() {
    return Object.fromEntries([...this.#people].map(([name, p]) => [name, { intro: p.intro, liked: p.favorites.map(songKey) }]));
  }

  #person(name) {
    if (!this.#people.has(name)) this.#people.set(name, { intro: null, favorites: [] });
    return this.#people.get(name);
  }

  #changed() {
    this.eventBus.emit('profiles', this.summary());
  }

  intro(name) {
    return this.#people.get(name)?.intro ?? null;
  }

  setIntro(name, sound) {
    this.#person(name).intro = sound;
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

  favorites(name) {
    return [...(this.#people.get(name)?.favorites ?? [])];
  }

  /** Likes `track`, or unlikes it when it was liked already. */
  toggleFavorite(name, track) {
    if (!track) throw new UserError('Nothing is playing to like.');
    const person = this.#person(name);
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
