import { UserError } from '../core/errors.js';
import { isSpotifyUrl, unavailableConnect } from './spotifyAdapter.js';

export const MAX_COLLECTION_TRACKS = 100;

/** { type, id } of a Spotify track/album/playlist link or URI, or null. */
export function spotifyRef(input) {
  const match =
    input.match(/^spotify:(track|album|playlist):([A-Za-z0-9]+)$/i) ??
    input.match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(track|album|playlist)\/([A-Za-z0-9]+)/i);
  return match ? { type: match[1].toLowerCase(), id: match[2] } : null;
}

/**
 * Name and tracks from Spotify's public embed page (its __NEXT_DATA__ JSON), the one
 * page that lists tracks with artists and durations without an account. Undocumented,
 * so everything is checked and a change on Spotify's side fails with a clear message.
 */
export function parseEmbed(html) {
  const json = html.match(/<script id="__NEXT_DATA__" type="application\/json">(.*?)<\/script>/s)?.[1];
  let entity;
  try {
    entity = json && JSON.parse(json)?.props?.pageProps?.state?.data?.entity;
  } catch {
    return null; // Spotify changed the page: the caller reports it clearly
  }
  if (!entity) return null;

  const images = entity.visualIdentity?.image ?? [];
  const cover = (images.find((i) => i.maxWidth === 300) ?? images[0])?.url;
  const toItem = (title, artist, durationMs) => ({
    title,
    artist,
    duration: Math.round(durationMs / 1000),
    query: `${artist.split(',')[0]} ${title}`,
    ...(cover && { thumbnail: cover }),
  });

  if (entity.type === 'track') {
    const artist = entity.artists?.map((a) => a.name).join(', ') ?? entity.subtitle;
    return artist && entity.duration ? { name: entity.name, items: [toItem(entity.name, artist, entity.duration)] } : null;
  }
  const items = (entity.trackList ?? [])
    .filter((t) => t.isPlayable !== false && t.title && t.subtitle && t.duration)
    .slice(0, MAX_COLLECTION_TRACKS)
    .map((t) => toItem(t.title, t.subtitle.replace(/\u00a0/g, ' '), t.duration));
  return { name: entity.name ?? entity.title, items };
}

/**
 * Live Spotify: reads public metadata so friends can share links without any Spotify
 * account (the audio is matched on YouTube), plus the Connect device if one is running.
 */
export class SpotifyLive {
  constructor(eventBus, connect = unavailableConnect('FleetSound')) {
    this.eventBus = eventBus;
    this.connect = connect;
  }

  isSpotifyUrl(input) {
    return isSpotifyUrl(input);
  }

  async extractMetadata(input, requestedBy) {
    const ref = spotifyRef(input);
    if (!ref) throw new UserError('That does not look like a Spotify track, album or playlist link.');

    let html;
    try {
      const res = await fetch(`https://open.spotify.com/embed/${ref.type}/${ref.id}`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(res.status === 404 ? 'not found or private' : `HTTP ${res.status}`);
      html = await res.text();
    } catch (err) {
      throw new UserError(`Could not read the Spotify link (${err.message}).`);
    }

    const meta = parseEmbed(html);
    if (!meta?.items.length) throw new UserError('Could not find any playable tracks behind that Spotify link.');
    this.eventBus.log('spotify-meta', `Spotify ${ref.type} "${meta.name}": ${meta.items.length} track(s) for ${requestedBy}.`, 'info');
    return { type: ref.type, name: meta.name, items: meta.items };
  }

  getSession() {
    return this.connect.status();
  }
}
