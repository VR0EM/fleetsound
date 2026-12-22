import { UserError } from './core/errors.js';
import { songName } from './core/titles.js';

/**
 * What each person keeps: an intro sound that plays when they join the voice channel, an
 * outro for when they leave, and their favourite songs. Saved in STATE_PATH, by Discord
 * user id, so a new nickname loses nothing and taking someone else's gets nothing. `who`
 * is { id, name }, or just a name where there is no id (the simulation).
 */

const MAX_FAVORITES = 500;

/** How a song is recognised: its link, or its artist and title. */
export function songKey(track) {
  return /^https:\/\//.test(track.sourceUrl ?? '') ? track.sourceUrl : songName(track);
}

/** What is kept of a song, in someone's favourites or a playlist. */
export const savedSong = ({ title, artist, duration, thumbnail, sourceUrl }) => ({ title, artist, duration, thumbnail, sourceUrl });

// Never the name of someone with an account: a nickname is theirs to choose, another's id included.
const keyOf = (who) => (typeof who === 'string' ? who : who?.id ?? '');

export class Profiles {
  #people = new Map(); // id (or name) → { intro, outro, favorites: [{ title, artist, duration, thumbnail, sourceUrl }] }

  constructor({ eventBus }) {
    this.eventBus = eventBus;
  }

  restore(saved) {
    if (!saved || typeof saved !== 'object') return;
    for (const [key, p] of Object.entries(saved)) {
      const favorites = Array.isArray(p?.favorites) ? p.favorites.filter((f) => typeof f?.title === 'string') : [];
      const sound = (value) => (typeof value === 'string' ? value : null);
      this.#people.set(key, { intro: sound(p?.intro), outro: sound(p?.outro), favorites });
    }
  }

  persistent() {
    return Object.fromEntries(this.#people);
  }

  /**
   * For the Web UI: intros, outros and which songs are liked (as keys). Only `who`'s own in
   * production, as they are nobody else's business; everyone's in the simulation.
   */
  summary(who = null) {
    const own = who && keyOf(who);
    return Object.fromEntries(
      [...this.#people]
        .filter(([key]) => !who || key === own)
        .map(([key, p]) => [key, { intro: p.intro, outro: p.outro, liked: p.favorites.map(songKey) }])
    );
  }

  #person(who) {
    const key = keyOf(who);
    if (!this.#people.has(key)) this.#people.set(key, { intro: null, outro: null, favorites: [] });
    return this.#people.get(key);
  }

  #changed() {
    this.eventBus.emit('profiles');
  }

  /** `which`: 'intro' or 'outro'. */
  intro(who, which = 'intro') {
    return this.#people.get(keyOf(who))?.[which] ?? null;
  }

  setIntro(who, sound, which = 'intro') {
    this.#person(who)[which] = sound;
    this.#changed();
  }

  /** A sound was removed from the soundboard: it is nobody's intro or outro any more. */
  forgetSound(sound) {
    let changed = false;
    for (const p of this.#people.values()) {
      for (const which of ['intro', 'outro']) {
        if (p[which] !== sound) continue;
        p[which] = null;
        changed = true;
      }
    }
    if (changed) this.#changed();
  }

  favorites(who) {
    return [...(this.#people.get(keyOf(who))?.favorites ?? [])];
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
      person.favorites.push(savedSong(track));
    } else {
      person.favorites.splice(index, 1);
    }
    this.#changed();
    return { ok: true, liked: index === -1, title: track.title };
  }
}
