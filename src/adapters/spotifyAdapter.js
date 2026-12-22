const SPOTIFY_MOCK_TRACKS = [
  {
    match: 'playlist',
    isPlaylist: true,
    name: 'Late Night Coding & Chill',
    tracks: [
      { query: 'Neon Harbor Golden Hour', title: 'Golden Hour', artist: 'Neon Harbor' },
      { query: 'Velvet Circuit Midnight Overpass', title: 'Midnight Overpass', artist: 'Velvet Circuit' },
      { query: 'Coastline Paper Planes in July', title: 'Paper Planes in July', artist: 'Coastline' },
    ],
  },
  { match: 'golden', title: 'Golden Hour', artist: 'Neon Harbor', query: 'Neon Harbor Golden Hour' },
  { match: 'overpass', title: 'Midnight Overpass', artist: 'Velvet Circuit', query: 'Velvet Circuit Midnight Overpass' },
];

/** Spotify links share this test; true for track, album and playlist links and URIs. */
export function isSpotifyUrl(input) {
  return (
    /open\.spotify\.com\/(intl-[a-z-]+\/)?(track|playlist|album)\//i.test(input) ||
    /^spotify:(track|playlist|album):/i.test(input)
  );
}

/** Simulated Spotify links: canned metadata. */
export class SpotifyAdapter {
  constructor(eventBus) {
    this.eventBus = eventBus;
  }

  isSpotifyUrl(input) {
    return isSpotifyUrl(input);
  }

  #isCollection(lower) {
    return /\/(playlist|album)\/|^spotify:(playlist|album):/.test(lower);
  }

  /**
   * Reads public metadata only so friends can share Spotify links
   * without touching the host's personal Spotify account or listening history.
   */
  extractMetadata(url, requestedBy) {
    const lower = url.toLowerCase();
    const matched = SPOTIFY_MOCK_TRACKS.find((entry) => lower.includes(entry.match));

    if (matched?.isPlaylist || this.#isCollection(lower)) {
      const playlist = SPOTIFY_MOCK_TRACKS[0];
      this.eventBus.log(
        'spotify-meta',
        `Extracted playlist "${playlist.name}" (${playlist.tracks.length} tracks) via public metadata for ${requestedBy}.`,
        'info'
      );
      return { type: 'playlist', name: playlist.name, items: playlist.tracks };
    }

    const item = matched || SPOTIFY_MOCK_TRACKS[1];
    this.eventBus.log('spotify-meta', `Detected Spotify link (${item.artist} - ${item.title}) for ${requestedBy}.`, 'info');
    return { type: 'track', items: [item] };
  }
}
