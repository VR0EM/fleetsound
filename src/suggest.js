import { plain } from './core/titles.js';

/**
 * Suggestions while someone types a search, for the Web UI and /play in Discord: first
 * songs FleetSound knows (your favourites, then what played lately), then YouTube's own
 * search suggestions. Those come from Google's suggestion service, which gets the typed
 * text; SEARCH_SUGGESTIONS=off keeps it to the songs FleetSound knows.
 */

const SUGGEST_URL = 'https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&hl=en&q=';
const TIMEOUT_MS = 1500; // Discord wants autocomplete answers within three seconds
const CACHE_SIZE = 500;
const KNOWN = 5;
const SEARCHES = 5;

/** What a known song plays: its own YouTube link when it has one, else a search for it. */
const valueFor = (t) => (/^https:\/\/(www\.)?youtube\.com\/watch\?v=[\w-]{11}$/.test(t.sourceUrl ?? '') ? t.sourceUrl : `${t.artist} ${t.title}`.trim());

export class Suggestions {
  #cache = new Map(); // query → YouTube's suggestions

  constructor({ engine, diary = null, profiles = null, online = true, fetch = globalThis.fetch }) {
    this.engine = engine;
    this.diary = diary;
    this.profiles = profiles;
    this.online = online;
    this.fetch = fetch;
  }

  /**
   * Up to ten suggestions for `query` from `person`'s point of view, each
   * { label, detail, value, kind: 'favorite' | 'recent' | 'search' }. An empty query gives
   * their favourites and what played lately.
   */
  async for(query, person) {
    const known = this.known(query, person);
    // A YouTube search that just names a known song adds nothing.
    const names = new Set(known.flatMap(({ song: { title, artist } }) => [title, `${artist} ${title}`, `${title} ${artist}`].map(plain)));
    const searches = plain(query) ? (await this.#youtube(query.trim())).filter((s) => !names.has(plain(s))) : [];
    return [
      ...known.map(({ song, kind }) => ({ label: song.title, detail: song.artist || '', value: valueFor(song), kind })),
      ...searches.slice(0, SEARCHES).map((s) => ({ label: s, detail: '', value: s, kind: 'search' })),
    ];
  }

  /** Songs FleetSound knows that match `query`, `person`'s favourites first: { song, kind }, at most `limit`. */
  known(query, person, limit = KNOWN) {
    const words = plain(query).split(' ').filter(Boolean);
    const matches = (t) => {
      const text = ` ${plain(`${t.title} ${t.artist}`)} `;
      return words.every((w) => text.includes(` ${w}`)); // every word, as the start of a word
    };
    const found = new Map(); // by name: each song once, also when its link was only kept in one place
    const add = (song, kind) => {
      const name = `${song.artist}|${song.title}`.toLowerCase();
      if (found.size < limit && song.title && !found.has(name) && matches(song)) found.set(name, { song, kind });
    };
    for (const t of [...(this.profiles?.favorites(person) ?? [])].reverse()) add(t, 'favorite');
    for (const t of [...this.engine.history].reverse()) add(t, 'recent');
    for (const t of [...(this.diary?.plays ?? [])].reverse()) add(t, 'recent');
    return [...found.values()];
  }

  async #youtube(query) {
    if (!this.online || !query) return [];
    const key = query.toLowerCase();
    if (this.#cache.has(key)) return this.#cache.get(key);
    let found = [];
    try {
      const res = await this.fetch(SUGGEST_URL + encodeURIComponent(query), { signal: AbortSignal.timeout(TIMEOUT_MS) });
      const body = res.ok ? await res.json() : null;
      found = Array.isArray(body?.[1]) ? body[1].filter((s) => typeof s === 'string' && s.length <= 100) : [];
    } catch {
      return []; // slow or offline: only the songs FleetSound knows, this time
    }
    this.#cache.set(key, found);
    if (this.#cache.size > CACHE_SIZE) this.#cache.delete(this.#cache.keys().next().value);
    return found;
  }
}
