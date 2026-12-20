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

const CONNECT_PRESETS = [
  { title: 'City Bloom', artist: 'Glass Avenue', duration: 243, thumbnail: '/covers/7.svg' },
  { title: 'Slow Tide', artist: 'Harbor Lights', duration: 212, thumbnail: '/covers/8.svg' },
  { title: 'Afterglow', artist: 'Neon Harbor', duration: 345, thumbnail: '/covers/2.svg' },
  { title: 'Breathe Out', artist: 'Quiet Fields', duration: 279, thumbnail: '/covers/4.svg' },
];

/** Spotify links share this test; true for track, album and playlist links and URIs. */
export function isSpotifyUrl(input) {
  return (
    /open\.spotify\.com\/(intl-[a-z-]+\/)?(track|playlist|album)\//i.test(input) ||
    /^spotify:(track|playlist|album):/i.test(input)
  );
}

/**
 * A Spotify Connect device, as the engine sees it. SimConnect (below) fakes one;
 * GoLibrespotConnect (spotifyConnect.js) is the real one. Both report what happens on
 * the device through onEvent: { type: 'playing' | 'paused' | 'track' | 'stopped', track }.
 */
export function unavailableConnect(deviceName, reason = 'Spotify Connect is turned off (ENABLE_SPOTIFY_CONNECT=false).') {
  const no = () => ({ ok: false, reason });
  return {
    available: false,
    onEvent() {},
    status: () => ({ deviceName, available: false, connected: false, playing: false, currentTrack: null, jamActive: false, jamUrl: null, jamParticipants: [], pairing: null }),
    play: no, pause: no, next: no, previous: no, seek: no, disconnect: no, toggleJam: no,
  };
}

export class SimConnect {
  available = true;
  #emit = () => {};
  #index = 0;

  constructor(deviceName) {
    this.deviceName = deviceName;
    this.connected = false;
    this.playing = false;
    this.currentTrack = null;
    this.jam = { active: false, url: null, participants: [] };
  }

  onEvent(fn) {
    this.#emit = fn;
  }

  status() {
    return {
      deviceName: this.deviceName,
      available: true,
      connected: this.connected,
      playing: this.playing,
      currentTrack: this.currentTrack,
      jamActive: this.jam.active,
      jamUrl: this.jam.url,
      jamParticipants: this.jam.participants,
      pairing: null,
    };
  }

  #nextPreset() {
    const preset = CONNECT_PRESETS[this.#index % CONNECT_PRESETS.length];
    this.#index += 1;
    return {
      id: `sp-${Date.now().toString(36)}-${this.#index}`,
      title: preset.title,
      artist: preset.artist,
      duration: preset.duration,
      thumbnail: preset.thumbnail,
      elapsed: 0,
      requestedBy: this.jam.active ? 'Spotify Jam' : 'You (Spotify App)',
      origin: 'spotify_connect',
      streamInfo: { engine: 'go-librespot (simulated)', bitrate: '320kbps vorbis', adFree: true, usedCookies: false },
    };
  }

  /** Like pressing play on this device in the Spotify app. */
  play() {
    if (!this.connected) {
      this.connected = true;
      this.currentTrack = this.#nextPreset();
    }
    this.playing = true;
    this.#emit({ type: 'playing', track: this.currentTrack });
    return { ok: true, track: this.currentTrack };
  }

  pause() {
    this.playing = false;
    this.#emit({ type: 'paused' });
    return { ok: true };
  }

  next() {
    if (!this.connected) return this.play();
    this.currentTrack = this.#nextPreset();
    this.playing = true;
    this.#emit({ type: 'track', track: this.currentTrack });
    return { ok: true, track: this.currentTrack };
  }

  previous() {
    if (this.currentTrack) this.currentTrack.elapsed = 0;
    this.#emit({ type: 'track', track: this.currentTrack });
    return { ok: true };
  }

  seek(seconds) {
    if (this.currentTrack) this.currentTrack.elapsed = seconds;
    return { ok: true };
  }

  disconnect() {
    this.connected = false;
    this.playing = false;
    this.currentTrack = null;
    this.jam = { active: false, url: null, participants: [] };
    this.#emit({ type: 'stopped' });
    return { ok: true };
  }

  toggleJam(startedBy) {
    if (!this.connected) this.play();
    this.jam = this.jam.active
      ? { active: false, url: null, participants: [] }
      : { active: true, url: `https://spotify.link/jam-${Math.random().toString(36).slice(2, 8)}`, participants: [startedBy, 'Alex'] };
    return { ok: true, jamActive: this.jam.active, jamUrl: this.jam.url };
  }
}

/** Simulated Spotify: canned link metadata and a fake Connect device. */
export class SpotifyAdapter {
  constructor(eventBus, deviceName = 'FleetSound Discord Bot', { connect = true } = {}) {
    this.eventBus = eventBus;
    this.deviceName = deviceName;
    this.connect = connect ? new SimConnect(deviceName) : unavailableConnect(deviceName);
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

  getSession() {
    return this.connect.status();
  }
}
