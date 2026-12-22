import { songKey } from './profiles.js';

/**
 * YouTube searches for the Web UI: a list to choose from. What was found is remembered for
 * a while, so the same search is not asked twice, and the song someone picks is queued as
 * it was found: the page only names it by its key (see songKey).
 */

const KEEP_MS = 30 * 60_000;
const MAX_SEARCHES = 50;

export class Search {
  #answers = new Map(); // query → { at, songs: a promise }

  constructor({ ytDlp, now = Date.now }) {
    this.ytDlp = ytDlp;
    this.now = now;
  }

  /** The songs YouTube finds for `query`; asked once, also for people who search it at the same time. */
  for(query, who) {
    const key = query.trim().toLowerCase();
    const known = this.#answers.get(key);
    if (known && this.now() - known.at < KEEP_MS) return known.songs;
    const songs = this.ytDlp.search(query.trim(), who);
    this.#answers.delete(key); // to the end: the oldest goes first
    this.#answers.set(key, { at: this.now(), songs });
    if (this.#answers.size > MAX_SEARCHES) this.#answers.delete(this.#answers.keys().next().value);
    songs.catch(() => this.#answers.delete(key)); // a failed one is asked again
    return songs;
  }

  /** The song with this key among what was found lately. */
  async find(key) {
    for (const { songs } of [...this.#answers.values()].reverse()) {
      const song = (await songs.catch(() => [])).find((s) => songKey(s) === key);
      if (song) return song;
    }
    return undefined;
  }
}
