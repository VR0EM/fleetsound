import crypto from 'node:crypto';

import { UserError } from '../core/errors.js';

// Made-up songs with generated covers (public/covers), so demos and screenshots show
// no real artists or artwork.
const SAMPLE_CATALOG = [
  { keywords: ['lofi', 'chill', 'beats', 'study'], title: 'Rain on the Window', artist: 'Paper Lanterns', duration: 215, cover: 1 },
  { keywords: ['house', 'golden', 'dance'], title: 'Golden Hour', artist: 'Neon Harbor', duration: 337, cover: 2 },
  { keywords: ['synthwave', 'overpass', 'midnight', 'drive'], title: 'Midnight Overpass', artist: 'Velvet Circuit', duration: 258, cover: 3 },
  { keywords: ['ambient', 'calm', 'forest'], title: 'Pines at Dawn', artist: 'Quiet Fields', duration: 215, cover: 4 },
  { keywords: ['tavern', 'medieval', 'fantasy', 'dnd'], title: 'The Lantern Tavern', artist: 'Bardcore Collective', duration: 284, cover: 5 },
  { keywords: ['indie', 'summer', 'paper planes', 'coastline'], title: 'Paper Planes in July', artist: 'Coastline', duration: 251, cover: 6 },
];

export class YtDlpAdapter {
  constructor(eventBus, cookiesPath = '/data/cookies.txt') {
    this.eventBus = eventBus;
    this.cookiesPath = cookiesPath;
    this.cookieStatus = 'valid_premium'; // 'none' | 'valid_premium' | 'expired'
    this.cookiesUpdatedAt = new Date().toLocaleTimeString('en-GB', { hour12: false });
    this.ytDlpVersion = '2026.12.15 (simulated)';
  }

  getStatus() {
    return {
      cookieStatus: this.cookieStatus,
      cookiesPath: this.cookiesPath,
      cookiesUpdatedAt: this.cookiesUpdatedAt,
      ytDlpVersion: this.ytDlpVersion,
      adFree: true,
    };
  }

  setCookieStatus(status, customNote = '') {
    const allowed = ['none', 'valid_premium', 'expired'];
    if (!allowed.includes(status)) {
      throw new UserError(`Invalid cookie status: ${status}`);
    }
    this.cookieStatus = status;
    this.cookiesUpdatedAt = new Date().toLocaleTimeString('en-GB', { hour12: false });

    const labelMap = {
      none: 'No cookies.txt loaded (public ad-free stream, 128kbps Opus)',
      valid_premium: 'Valid YT Premium cookies.txt hot-reloaded (256kbps Opus, no bot checks)',
      expired: 'Expired cookies.txt detected (YouTube session requires refresh)',
    };

    this.eventBus.log(
      'cookies',
      `${labelMap[status]}${customNote ? ` — ${customNote}` : ''}`,
      status === 'expired' ? 'warn' : 'success'
    );
    return this.getStatus();
  }

  resolveQuery(query, requestedBy, origin = 'youtube') {
    const trimmed = String(query || '').trim();
    if (!trimmed) {
      throw new UserError('Query or URL cannot be empty.');
    }
    if (trimmed.includes('youtube.com/playlist?')) {
      return Object.assign(SAMPLE_CATALOG.map((song) => this.resolveQuery(song.title, requestedBy, origin)), { name: 'Songs from YouTube' });
    }

    if (this.cookieStatus === 'expired') {
      this.eventBus.log(
        'yt-dlp',
        `Warning: cookies.txt expired. Falling back to public ad-free stream for "${trimmed}".`,
        'warn'
      );
    }

    const lower = trimmed.toLowerCase();
    const matched = SAMPLE_CATALOG.find((item) =>
      item.keywords.some((kw) => lower.includes(kw))
    );

    const isYtUrl = lower.includes('youtube.com') || lower.includes('youtu.be');
    const bitrate =
      this.cookieStatus === 'valid_premium'
        ? '256kbps Opus (YT Premium)'
        : '128kbps Opus (Public)';

    const track = {
      id: crypto.randomUUID().slice(0, 8),
      title: matched
        ? matched.title
        : isYtUrl
          ? `YouTube Audio Stream (${trimmed.slice(-11)})`
          : this.#formatTitle(trimmed),
      artist: matched
        ? matched.artist
        : origin === 'spotify_matched'
          ? 'Matched via YouTube'
          : 'YouTube Audio',
      duration: matched ? matched.duration : 180 + Math.floor(Math.random() * 140),
      ...(matched && { thumbnail: `/covers/${matched.cover}.svg` }),
      elapsed: 0,
      requestedBy,
      origin, // 'youtube' | 'spotify_matched' | 'web_ui'
      streamInfo: {
        engine: 'yt-dlp + ffmpeg',
        bitrate,
        adFree: true,
        usedCookies: this.cookieStatus === 'valid_premium',
      },
    };

    this.eventBus.log(
      'yt-dlp',
      `Resolved "${track.title}" (${bitrate}, 0 ads) requested by ${requestedBy}`,
      'info'
    );

    return track;
  }

  /** A saved song (a favourite) as a track again. */
  savedTrack({ title, artist, duration, thumbnail, sourceUrl }, requestedBy) {
    return {
      id: crypto.randomUUID().slice(0, 8),
      title, artist, duration, thumbnail, sourceUrl,
      elapsed: 0,
      requestedBy,
      origin: 'favorite',
      streamInfo: { engine: 'yt-dlp + ffmpeg', bitrate: '256kbps Opus (YT Premium)', adFree: true, usedCookies: true },
    };
  }

  /** The made-up catalog as search results: what matches first, then the rest, as YouTube always finds something. */
  async search(query) {
    const words = query.toLowerCase().split(/\s+/);
    const matches = ({ title, artist, keywords }) => words.filter((w) => `${title} ${artist} ${keywords.join(' ')}`.toLowerCase().includes(w)).length;
    return [...SAMPLE_CATALOG]
      .sort((a, b) => matches(b) - matches(a))
      .map((song, i) => ({ title: song.title, artist: song.artist, duration: song.duration, thumbnail: `/covers/${song.cover}.svg`, ...(i === 0 && matches(song) && { studio: true }) }));
  }

  /** Songs "related" to `seed`: the rest of the made-up catalog, in a random order. */
  async related(seed) {
    return SAMPLE_CATALOG.filter((item) => item.title !== seed.title)
      .sort(() => Math.random() - 0.5)
      .map((item) => ({
        id: crypto.randomUUID().slice(0, 8),
        title: item.title,
        artist: item.artist,
        duration: item.duration,
        thumbnail: `/covers/${item.cover}.svg`,
        elapsed: 0,
        requestedBy: 'Autoplay',
        origin: 'autoplay',
        streamInfo: { engine: 'yt-dlp + ffmpeg', bitrate: '256kbps Opus (YT Premium)', adFree: true, usedCookies: true },
      }));
  }

  #formatTitle(input) {
    return input
      .replace(/^https?:\/\//, '')
      .split(/\s+/)
      .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
      .join(' ')
      .slice(0, 60);
  }
}
