/**
 * Lyrics that follow the song, from LRCLIB (lrclib.net: free, no account). Only the
 * artist, title and length of the song that plays are sent there, and only when someone
 * opens the lyrics. LYRICS=off turns this off.
 */

import { cleanTrack, plain } from './core/titles.js';

export { cleanTrack };

const API = 'https://lrclib.net/api';
const CACHE_SIZE = 100;
const TIMEOUT_MS = 8000;

// Anyone can add lyrics to LRCLIB, so what comes back is held to more than any real song
// needs. Without these, one line with thousands of times on it grew into 145 MB.
const MAX_ANSWER_BYTES = 5 * 1024 * 1024;
const MAX_LRC = 200_000; // characters
const MAX_RAW_LINE = 1000;
const MAX_LINES = 1000;
const MAX_LINE = 300;

/** LRC text → [{ at: seconds, text }], in order; empty lines kept as pauses. */
export function parseLrc(lrc = '') {
  const lines = [];
  for (const line of String(lrc).slice(0, MAX_LRC).split('\n')) {
    if (lines.length >= MAX_LINES) break;
    const raw = line.slice(0, MAX_RAW_LINE);
    const stamps = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    if (!stamps.length) continue;
    const text = raw.replace(/\[[^[\]]*\]/g, '').trim().slice(0, MAX_LINE);
    for (const [, m, s] of stamps) lines.push({ at: Number(m) * 60 + Number(s), text });
  }
  return lines.sort((a, b) => a.at - b.at).slice(0, MAX_LINES);
}

/** The JSON in `res`, unless it is far larger than an answer should be. */
async function readJson(res) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > MAX_ANSWER_BYTES) throw new Error('its answer is too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * The LRCLIB entry timed for this upload: synced, within five seconds of its length, and
 * first one named like the upload itself ("Song (Official Music Video)" is timed for the
 * video, which often starts later than the album version of the same length), then the
 * closest in length.
 */
export function bestMatch(results, track) {
  const upload = plain(track.title);
  const named = (r) => [r.trackName, r.albumName, `${r.artistName} ${r.trackName}`].some((n) => plain(n ?? '') === upload);
  const gap = (r) => (track.duration ? Math.abs(r.duration - track.duration) : 0);
  return results
    .filter((r) => r?.syncedLyrics && gap(r) <= 5)
    .sort((a, b) => named(b) - named(a) || gap(a) - gap(b))[0] ?? null;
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
    // Per upload, not per song: a music video and the album version are timed differently.
    const key = `${track.title}|${track.artist}|${Math.round(track.duration || 0)}`.toLowerCase();
    if (this.#cache.has(key)) return this.#cache.get(key);
    if (!this.#pending.has(key)) {
      this.#pending.set(key, this.#load(key, track).finally(() => this.#pending.delete(key)));
    }
    return this.#pending.get(key);
  }

  async #load(key, track) {
    const { title, artist } = cleanTrack(track);
    let lines = [];
    try {
      // The exact song and a search, side by side; the best timed match of the two wins.
      const [exact, found] = await Promise.all([
        this.#ask(`/get?${new URLSearchParams({ artist_name: artist, track_name: title, duration: String(track.duration || '') })}`),
        this.#ask(`/search?${new URLSearchParams({ q: `${artist} ${title}` })}`),
      ]);
      lines = parseLrc(bestMatch([exact, ...(Array.isArray(found) ? found : [])], track)?.syncedLyrics);
    } catch (err) {
      this.eventBus?.log('lyrics', `Could not get lyrics from LRCLIB: ${err.message}`, 'warn');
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
    return readJson(res);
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
