/**
 * Lyrics that follow the song, from LRCLIB (lrclib.net: free, no account). Only the
 * artist, title and length of the song that plays are sent there, and only when someone
 * opens the lyrics. LYRICS=off turns this off.
 */

import { cleanTrack } from './core/titles.js';

export { cleanTrack };

const API = 'https://lrclib.net/api';
const CACHE_SIZE = 100;
const TIMEOUT_MS = 8000;

/** LRC text → [{ at: seconds, text }], in order; empty lines kept as pauses. */
export function parseLrc(lrc = '') {
  const lines = [];
  for (const raw of String(lrc).split('\n')) {
    const stamps = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    if (!stamps.length) continue;
    const text = raw.replace(/\[[^\]]*\]/g, '').trim();
    for (const [, m, s] of stamps) lines.push({ at: Number(m) * 60 + Number(s), text });
  }
  return lines.sort((a, b) => a.at - b.at);
}

export class Lyrics {
  #cache = new Map(); // "artist|title" → lines (or [] for none)
  #pending = new Map(); // the same song asked for by several browsers at once: one lookup

  constructor({ enabled = true, fetch = globalThis.fetch, eventBus = null } = {}) {
    this.enabled = enabled;
    this.fetch = fetch;
    this.eventBus = eventBus;
  }

  /** Timed lines for `track`, or [] when LRCLIB has none. */
  async get(track) {
    if (!this.enabled || !track) return [];
    const { title, artist } = cleanTrack(track);
    const key = `${artist}|${title}`.toLowerCase();
    if (this.#cache.has(key)) return this.#cache.get(key);
    if (!this.#pending.has(key)) {
      this.#pending.set(key, this.#load(key, artist, title, track.duration).finally(() => this.#pending.delete(key)));
    }
    return this.#pending.get(key);
  }

  async #load(key, artist, title, duration) {
    let lines = [];
    try {
      const exact = await this.#ask(`/get?${new URLSearchParams({ artist_name: artist, track_name: title, duration: String(duration || '') })}`);
      lines = parseLrc(exact?.syncedLyrics);
      if (!lines.length) {
        // Not found as is: search, and take a synced result of about the same length.
        const found = await this.#ask(`/search?${new URLSearchParams({ q: `${artist} ${title}` })}`);
        const match = (Array.isArray(found) ? found : []).find(
          (r) => r.syncedLyrics && (!duration || Math.abs(r.duration - duration) <= 5)
        );
        lines = parseLrc(match?.syncedLyrics);
      }
    } catch (err) {
      this.eventBus?.log('lyrics', `Could not reach LRCLIB: ${err.message}`, 'warn');
      return []; // not cached: maybe next time
    }
    this.#cache.set(key, lines);
    if (this.#cache.size > CACHE_SIZE) this.#cache.delete(this.#cache.keys().next().value);
    return lines;
  }

  async #ask(path) {
    const res = await this.fetch(API + path, { headers: { 'User-Agent': 'FleetSound' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }
}

/** The simulation's lyrics: made-up lines across the song, so the view can be tried offline. */
export class SimLyrics {
  async get(track) {
    if (!track) return [];
    const words = ['City lights are humming low', 'Every window keeps a glow', '', 'Hold the moment, let it play', 'Turn the night back into day', '', 'We were running, we were young', 'Every chorus left unsung', ''];
    const step = Math.max(4, (track.duration || 200) / 40);
    return Array.from({ length: Math.floor((track.duration || 200) / step) }, (_, i) => ({ at: 8 + i * step, text: words[i % words.length] }));
  }
}
