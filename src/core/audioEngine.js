import { AdminOnlyError, UserError } from './errors.js';
import { cleanTrack, plain, songName } from './titles.js';

export const HANDOVER_POLICIES = ['queue_priority', 'spotify_priority', 'strict_lock'];
export const LOOP_MODES = ['off', 'track', 'queue'];

const NOT_IN_VOICE = 'FleetSound is not in a voice channel. Bring it to yours first, or use /join in Discord.';
const MAX_HISTORY = 100;
// After FleetSound pauses Spotify itself, a "playing" event already on its way is stale.
const SPOTIFY_QUIET_MS = 3000;
export const AUTOPLAY = 'Autoplay'; // who "requested" the songs autoplay picks
// This many songs in a row that will not play: it is not the songs, so the queue waits.
const GIVE_UP_AFTER = 3;
// Autoplay's lookups for one song: a failed one is tried again, each time after a longer wait.
const LOOKUPS = 5;
const LOOK_AGAIN_MS = 10_000;
const LATELY = 30; // this many songs back, autoplay does not pick the same one again

/**
 * Where a new song by `requestedBy` goes in a fair queue: everyone's first song before
 * anyone's second. Rounds are counted per person, the song playing now as their first.
 */
export function fairIndex(queue, requestedBy, current = null) {
  const mine = (current?.requestedBy === requestedBy ? 1 : 0) + queue.filter((t) => t.requestedBy === requestedBy).length + 1;
  const rounds = new Map(current ? [[current.requestedBy, 1]] : []);
  const index = queue.findIndex((t) => {
    const round = (rounds.get(t.requestedBy) ?? 0) + 1;
    rounds.set(t.requestedBy, round);
    return round > mine;
  });
  return index === -1 ? queue.length : index;
}

/**
 * The state as `viewer` ({ id, name }) may see it. With the secret queue on, nobody sees who
 * picked the songs that are not over yet, but for their own; what played shows it again.
 */
export function veiled(state, viewer = {}) {
  if (!state.secret) return state;
  const veil = (t) => {
    const own = t?.requesterId ? t.requesterId === viewer.id : t?.requestedBy === viewer.name;
    if (!t || own || t.requestedBy === AUTOPLAY || t.origin === 'spotify_connect') return t;
    return { ...t, requestedBy: 'Secret', requesterId: null, secret: true };
  };
  return { ...state, currentTrack: veil(state.currentTrack), queue: state.queue.map(veil) };
}

/** A shuffled copy (Fisher-Yates: every order equally likely). */
export function shuffled(list) {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/** The same song, however it was found: by link, or by its name. */
const songKeys = (t) => [t.sourceUrl, songName(t)].filter(Boolean);

/**
 * Where audio goes. The simulation uses this silent stand-in; production passes a
 * VoiceOutput (src/adapters/voiceOutput.js) with the same shape.
 *  - live:       true when a real stream decides when a track ends
 *  - play():     start `track` at `offset` seconds (also to seek); a pause() right after it holds it there
 *  - playSpotify(connect): route the Spotify Connect device's audio instead
 *  - preload(track): keep the next track fetching, so it follows or skips without a gap
 *  - setVolume(volume): change the volume of whatever plays, at once
 *  - setSoundVolume(volume), optional: the soundboard's own volume, 0–200%
 *  - onEnd(fn):  called when the current queue stream finishes on its own
 *  - isAudible(): whether sound is actually coming out (the clock only runs then)
 *  - position(trackId), optional: seconds of that queue track heard so far, or null
 */
const SILENT_OUTPUT = {
  live: false,
  onEnd() {},
  async play() {},
  playSpotify() {},
  preload() {},
  setVolume() {},
  pause() {},
  resume() {},
  stop() {},
  disconnect() {},
  isAudible: () => true,
};

export class AudioEngine {
  #playToken = 0;
  #radio = null; // what autoplay found: { after: the song it follows, finds, back, lookups, nextAt }
  #offered = []; // autoplay's own picks lately, also those someone removed or YouTube refused
  #ranOut = null; // the play token when the queue ran out with autoplay on: it may go on by itself
  #refused = []; // the songs that would not play, since the last one that did
  #known = null; // who was in the voice channel at the last count ({ id, name }); null right after joining
  #spotifyQuietUntil = 0;

  constructor({ eventBus, ytDlp, spotify, output = SILENT_OUTPUT, config = {} }) {
    this.eventBus = eventBus;
    this.ytDlp = ytDlp;
    this.spotify = spotify;
    this.output = output;
    this.connect = spotify.connect; // the Spotify Connect device (simulated, real or unavailable)

    this.mode = config.mode || 'simulation';
    this.activeSource = 'IDLE'; // 'IDLE' | 'QUEUE' | 'SPOTIFY_CONNECT'
    this.handoverPolicy = config.handoverPolicy || 'queue_priority';
    this.isPlaying = false;
    this.volume = config.defaultVolume ?? 75;
    this.soundVolume = 100; // the soundboard's own volume, 0–200%
    this.loopMode = 'off';
    this.fairQueue = false; // take turns: everyone's first song before anyone's second
    this.autoplay = false; // when the queue runs out, keep going with related songs
    this.secret = false; // who picked a song stays hidden until it is over (see veiled)

    // The simulation starts in a pretend channel; a live bot starts outside any channel.
    this.voiceChannel = output.live
      ? { connected: false, name: null, listeners: [] }
      : { connected: true, name: '#music-lounge', listeners: ['You (Admin)', 'Alex', 'Sam'] };
    if (this.voiceChannel.connected) this.#known = this.voiceChannel.listeners.map((name) => ({ id: name, name }));

    output.onEnd(() => {
      if (this.activeSource !== 'QUEUE' || !this.currentTrack) return;
      this.#trackEnded();
      this.#broadcast();
    });

    this.connect.onEvent((event) => this.#onSpotifyEvent(event));

    this.autoDisconnectDefault = config.autoDisconnectSeconds ?? 300;
    this.autoDisconnectCountdown = null;

    this.currentTrack = null;
    this.queue = [];
    this.history = [];

    this.#startTicker();
  }

  destroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** A queue song's position, as heard: what the output actually played of it. */
  #syncClock() {
    const track = this.currentTrack;
    if (!track || this.activeSource !== 'QUEUE' || !this.output.position) return;
    const at = this.output.position(track.id);
    if (at !== null) track.elapsed = Math.min(track.duration, Math.round(at * 100) / 100);
  }

  /** A detached copy: callers can't mutate engine internals through it. */
  getState() {
    this.#syncClock();
    return structuredClone({
      mode: this.mode,
      activeSource: this.activeSource,
      handoverPolicy: this.handoverPolicy,
      isPlaying: this.isPlaying,
      volume: this.volume,
      soundVolume: this.soundVolume,
      loopMode: this.loopMode,
      fairQueue: this.fairQueue,
      autoplay: this.autoplay,
      secret: this.secret,
      voiceChannel: this.voiceChannel,
      autoDisconnectCountdown: this.autoDisconnectCountdown,
      currentTrack: this.currentTrack,
      queue: this.queue,
      historyCount: this.history.length,
      recent: this.history.slice(-5).reverse(),
      spotify: this.spotify.getSession(),
      ytDlp: this.ytDlp.getStatus(),
      pipeline: this.#getPipelineSummary(),
    });
  }

  /** What survives a restart: the settings, what played lately, and the queue with an interrupted song first. */
  persistent() {
    const queue = this.activeSource === 'QUEUE' && this.currentTrack ? [this.currentTrack, ...this.queue] : this.queue;
    const { volume, soundVolume, loopMode, handoverPolicy, fairQueue, autoplay, secret } = this;
    return structuredClone({ volume, soundVolume, loopMode, handoverPolicy, fairQueue, autoplay, secret, queue, history: this.history.slice(-LATELY) });
  }

  /** Takes back what persistent() gave, skipping anything that doesn't look right. */
  restore({ volume, soundVolume, loopMode, handoverPolicy, fairQueue, autoplay, secret, queue, history } = {}) {
    const songs = (list) => list.filter((t) => typeof t?.id === 'string' && typeof t.title === 'string');
    if (Number.isFinite(soundVolume)) {
      this.soundVolume = Math.max(0, Math.min(200, soundVolume));
      this.output.setSoundVolume?.(this.soundVolume);
    }
    if (typeof fairQueue === 'boolean') this.fairQueue = fairQueue;
    if (typeof autoplay === 'boolean') this.autoplay = autoplay;
    if (typeof secret === 'boolean') this.secret = secret;
    if (Number.isFinite(volume)) this.volume = Math.max(0, Math.min(100, volume));
    if (LOOP_MODES.includes(loopMode)) this.loopMode = loopMode;
    if (HANDOVER_POLICIES.includes(handoverPolicy)) this.handoverPolicy = handoverPolicy;
    if (Array.isArray(queue)) {
      this.queue = songs(queue);
      if (this.queue.length) this.eventBus.log('engine', `Restored ${this.queue.length} queued songs from before the restart.`, 'info');
    }
    if (Array.isArray(history)) this.history = songs(history);
    this.#broadcast();
  }

  #getPipelineSummary() {
    // Measured, not estimated: the resident memory of this process.
    const ramMb = Math.round(process.memoryUsage().rss / 1048576);
    if (!this.voiceChannel.connected) {
      return { input: 'None', codec: 'Disconnected', ramMb };
    }
    if (this.activeSource === 'QUEUE' && this.isPlaying) {
      return { input: 'yt-dlp → ffmpeg', codec: 'Opus 48kHz Stereo → Discord UDP', ramMb };
    }
    if (this.activeSource === 'SPOTIFY_CONNECT' && this.isPlaying) {
      return { input: 'go-librespot pipe → ffmpeg', codec: 'Opus 48kHz Stereo → Discord UDP', ramMb };
    }
    return { input: 'Standby (headless)', codec: 'Opus idle', ramMb };
  }

  setHandoverPolicy(policy) {
    if (!HANDOVER_POLICIES.includes(policy)) {
      throw new UserError(`Unknown handover policy: ${policy}`);
    }
    this.handoverPolicy = policy;
    this.eventBus.log('engine', `Handover policy set to "${policy}".`, 'info');
    this.#broadcast();
    return { ok: true, policy };
  }

  joinVoice(channelName = '#music-lounge') {
    if (this.voiceChannel.connected && this.voiceChannel.name === channelName) return { ok: true };
    this.#known = null; // who is already there did not just arrive
    this.voiceChannel.connected = true;
    this.voiceChannel.name = channelName;
    if (this.output.live) this.#forgetListeners(); // counted anew once Discord says who is there
    if (!this.output.live && this.voiceChannel.listeners.length === 0) {
      this.voiceChannel.listeners = ['You (Admin)'];
    }
    this.autoDisconnectCountdown = null;
    this.eventBus.log('discord', `Connected to voice channel ${channelName}.`, 'success');
    this.#broadcast();
    return { ok: true };
  }

  #forgetListeners() {
    this.voiceChannel.listeners = [];
    this.voiceChannel.avatars = [];
  }

  leaveVoice(reason = 'Manual disconnect') {
    // Keep an interrupted queue track at the front so the next /play resumes it.
    if (this.activeSource === 'QUEUE' && this.currentTrack) {
      this.queue.unshift(this.currentTrack);
    }
    if (this.activeSource === 'SPOTIFY_CONNECT') this.#pauseSpotify();
    this.#playToken += 1;
    this.#refused = [];
    this.currentTrack = null;
    this.output.disconnect();
    this.#known = null;
    this.voiceChannel.connected = false;
    if (this.output.live) {
      this.voiceChannel.name = null;
      this.#forgetListeners();
    }
    this.isPlaying = false;
    this.activeSource = 'IDLE';
    this.autoDisconnectCountdown = null;
    this.eventBus.log('discord', `Left voice channel (${reason}).`, 'warn');
    this.#broadcast();
    return { ok: true };
  }

  /**
   * Who is in the voice channel now (names, their Discord ids, or the names again in the simulation, and avatars); newcomers
   * are announced as 'arrived' { id, name }, for intros, and who went as 'left', for outros.
   */
  setVoiceListeners(listeners, ids = listeners, avatars = []) {
    const known = this.#known;
    const people = ids.map((id, i) => ({ id, name: listeners[i] }));
    this.#known = this.voiceChannel.connected ? people : null;
    if (known) {
      const others = (list) => ({ id }) => !list.some((p) => p.id === id);
      for (const person of people.filter(others(known))) this.eventBus.emit('arrived', person);
      // Nobody would hear the last one's.
      if (people.length) for (const person of known.filter(others(people))) this.eventBus.emit('left', person);
    }
    this.voiceChannel.listeners = listeners;
    this.voiceChannel.avatars = avatars; // their pictures (https), in the same order
    if (this.voiceChannel.connected && listeners.length === 0) {
      this.autoDisconnectCountdown = this.autoDisconnectDefault;
      this.eventBus.log(
        'discord',
        `Voice channel is empty — auto-disconnect in ${this.autoDisconnectCountdown}s.`,
        'warn'
      );
    } else if (listeners.length > 0 && this.autoDisconnectCountdown !== null) {
      this.autoDisconnectCountdown = null;
      this.eventBus.log('discord', 'Listener returned — auto-disconnect cancelled.', 'info');
    }
    this.#broadcast();
  }

  /** `requesterId`: the Discord id of who asks, when known; their songs stay theirs under a new nickname. */
  async enqueue(input, requestedBy = 'Alex', sourceHint = 'discord', requesterId = null) {
    if (typeof input !== 'string' || !input.trim()) {
      throw new UserError('Query or URL cannot be empty.');
    }
    this.#needVoice();
    const { tracks } = await this.lookUp(input, requestedBy, { origin: sourceHint === 'web_ui' ? 'web_ui' : 'youtube' });
    return this.#queueUp(tracks, requestedBy, requesterId);
  }

  /**
   * The songs behind a search or a link, without queueing them: { tracks, name }, with the
   * name of the playlist or album when it is one. `max` songs of a YouTube playlist, if given.
   */
  async lookUp(input, requestedBy, { origin = 'youtube', max } = {}) {
    input = input.trim();
    if (!this.spotify.isSpotifyUrl(input)) {
      const found = await this.ytDlp.resolveQuery(input, requestedBy, origin, max);
      return { tracks: [].concat(found), name: Array.isArray(found) ? found.name : null };
    }
    const meta = await this.spotify.extractMetadata(input, requestedBy);
    const tracks = [];
    for (const item of meta.items) {
      // Known duration (live Spotify metadata): search YouTube only when it plays.
      if (item.duration && this.ytDlp.searchTrack) {
        tracks.push(this.ytDlp.searchTrack(item, requestedBy));
        continue;
      }
      const track = await this.ytDlp.resolveQuery(item.query, requestedBy, 'spotify_matched');
      track.title = item.title;
      track.artist = item.artist;
      tracks.push(track);
    }
    return { tracks, name: meta.type === 'track' ? null : meta.name };
  }

  /** Songs already known (favourites, search results): queued as they are, without looking them up again. `next`: they play first. */
  enqueueSaved(saved, requestedBy, requesterId = null, { next = false } = {}) {
    this.#needVoice();
    return this.#queueUp(saved.map((s) => this.ytDlp.savedTrack(s, requestedBy)), requestedBy, requesterId, next);
  }

  /** The simulation joins by itself. A live bot can only join the channel of whoever asks, which the Discord gateway handles. */
  #needVoice() {
    if (this.voiceChannel.connected) return;
    if (this.output.live) throw new UserError(NOT_IN_VOICE);
    this.joinVoice();
  }

  /**
   * Plays a song right away: one that waits (its id), or any known song. The song that plays
   * is over, as with a skip, and the rest of the queue stays as it is.
   */
  playNow(song, actor, actorId = null) {
    this.#needVoice();
    const onSpotify = this.activeSource === 'SPOTIFY_CONNECT';
    if (onSpotify && (this.handoverPolicy === 'strict_lock' || (this.isPlaying && this.handoverPolicy === 'spotify_priority'))) {
      throw new UserError('Spotify goes first here: the queue waits until it is done.');
    }
    const track = typeof song === 'string' ? this.queue.find((t) => t.id === song) : this.ytDlp.savedTrack(song, actor);
    if (!track) throw new UserError('That song is not in the queue anymore.');
    if (typeof song !== 'string' && actorId) track.requesterId = actorId;
    this.queue = [track, ...this.queue.filter((t) => t !== track)];
    if (!onSpotify) return this.skip(actor, actorId);
    if (this.isPlaying) this.#pauseSpotify();
    this.#startNextQueueTrack();
    this.#broadcast();
    return { ok: true, currentTrack: this.currentTrack };
  }

  #queueUp(addedTracks, requestedBy, requesterId, next = false) {
    if (this.activeSource === 'IDLE') this.#refused = []; // a new start: what would not play before stays gone
    for (const track of addedTracks) {
      if (requesterId) track.requesterId = requesterId;
      this.#add(track);
    }
    if (next) this.#playNext(addedTracks);

    if (this.activeSource === 'SPOTIFY_CONNECT' && !this.isPlaying && this.handoverPolicy !== 'strict_lock') {
      // Spotify is paused: nothing to interrupt, so the queue starts.
      this.eventBus.log('engine', `Spotify is paused — Queue starts for ${requestedBy}.`, 'info');
      this.#startNextQueueTrack();
    } else if (this.activeSource === 'SPOTIFY_CONNECT' && this.isPlaying) {
      if (this.handoverPolicy === 'queue_priority') {
        this.#pauseSpotify();
        this.eventBus.log(
          'engine',
          `Handover (queue_priority): paused Spotify Connect — Queue taking over for ${requestedBy}.`,
          'warn'
        );
        this.#startNextQueueTrack();
      } else if (this.handoverPolicy === 'spotify_priority') {
        this.eventBus.log(
          'engine',
          `Spotify Connect has priority: queued "${addedTracks[0].title}" without interrupting.`,
          'info'
        );
      } else {
        this.eventBus.log(
          'engine',
          'Strict lock active: Spotify Connect not interrupted. Track added to queue.',
          'warn'
        );
      }
    } else if ((this.activeSource === 'IDLE' || !this.currentTrack) && this.voiceChannel.connected) {
      this.#startNextQueueTrack();
    }

    this.#broadcast();
    return {
      ok: true,
      added: addedTracks,
      activeSource: this.activeSource,
    };
  }

  // --- Spotify Connect --------------------------------------------------------
  // Commands go to the device; what actually happens comes back as device events,
  // because people also control it from the Spotify app.

  #strictLockBlocks() {
    return this.activeSource === 'QUEUE' && this.isPlaying && this.handoverPolicy === 'strict_lock';
  }

  startSpotifyConnect() {
    if (!this.connect.available) return this.connect.play();
    this.#spotifyQuietUntil = 0; // asked for here, so its "playing" event is wanted
    if (this.#strictLockBlocks()) {
      this.eventBus.log('spotify', 'Takeover blocked by strict_lock: stop the active Queue session first.', 'warn');
      this.#broadcast();
      return { ok: false, reason: 'strict_lock: Queue is currently playing. Stop playback or change handover policy first.' };
    }
    return this.connect.play();
  }

  nextSpotifyTrack() {
    return this.connect.next();
  }

  stopSpotifyConnect() {
    return this.connect.disconnect();
  }

  toggleSpotifyJam(startedBy = 'You (Admin)') {
    if (!this.connect.available) return this.connect.toggleJam(startedBy);
    if (!this.connect.status().connected) {
      const res = this.startSpotifyConnect();
      if (!res.ok) return res;
    }
    const res = this.connect.toggleJam(startedBy);
    if (res.ok) {
      this.eventBus.log('spotify-jam', res.jamActive ? `Spotify Jam started by ${startedBy}: ${res.jamUrl}` : 'Spotify Jam ended.', 'info');
      this.#broadcast();
    }
    return res;
  }

  /** Pause Spotify from FleetSound's side, and ignore a "playing" event that crosses it. */
  #pauseSpotify() {
    this.#spotifyQuietUntil = Date.now() + SPOTIFY_QUIET_MS;
    this.connect.pause();
  }

  #onSpotifyEvent({ type, track }) {
    const active = this.activeSource === 'SPOTIFY_CONNECT';
    if (type === 'playing') {
      if (!active && Date.now() < this.#spotifyQuietUntil) return; // stale: we just paused it
      if (!active) {
        if (!this.voiceChannel.connected) {
          if (this.output.live) {
            this.#pauseSpotify();
            this.eventBus.log('spotify', 'Spotify started, but FleetSound is not in a voice channel: use /join first.', 'warn');
            return this.#broadcast();
          }
          this.joinVoice();
        }
        if (this.#strictLockBlocks()) {
          this.#pauseSpotify();
          this.eventBus.log('spotify', 'strict_lock: Spotify paused, the Queue keeps playing.', 'warn');
          return this.#broadcast();
        }
        if (this.activeSource === 'QUEUE' && this.currentTrack) {
          this.queue.unshift(this.currentTrack);
          this.eventBus.log('engine', `Handover: Queue paused ("${this.currentTrack.title}" kept at the front) → Spotify Connect.`, 'warn');
        }
        this.#playToken += 1;
        this.activeSource = 'SPOTIFY_CONNECT';
        this.output.playSpotify(this.connect, { volume: this.volume });
      }
      this.currentTrack = track ?? (active ? this.currentTrack : null);
      if (!this.isPlaying || !active) {
        this.eventBus.log('spotify', `Spotify Connect: ${this.currentTrack?.artist} - ${this.currentTrack?.title}`, 'success');
      }
      this.isPlaying = true;
      this.output.resume();
    } else if (type === 'paused' && active) {
      this.isPlaying = false;
      this.output.pause();
    } else if (type === 'track' && active) {
      this.currentTrack = track;
      this.eventBus.log('spotify', `Next on Spotify: ${track.artist} - ${track.title}`, 'info');
    } else if (type === 'stopped' && active) {
      this.output.stop();
      this.currentTrack = null;
      this.isPlaying = false;
      this.activeSource = 'IDLE';
      this.eventBus.log('spotify', 'Spotify Connect session ended.', 'info');
      if (this.queue.length > 0) {
        this.eventBus.log('engine', 'Tracks waiting in queue — resuming Queue automatically.', 'info');
        this.#startNextQueueTrack();
      }
    }
    this.#broadcast();
  }

  togglePause(actor = 'Web UI') {
    return this.#setPlaying(!(this.isPlaying && this.currentTrack), actor);
  }

  pause(actor = 'Web UI') {
    return this.#setPlaying(false, actor);
  }

  resume(actor = 'Web UI') {
    return this.#setPlaying(true, actor);
  }

  #setPlaying(playing, actor) {
    if (playing && this.#notInVoice()) return { ok: false, reason: NOT_IN_VOICE };
    if (!this.currentTrack) {
      if (playing && this.queue.length > 0) {
        this.#startNextQueueTrack();
        this.#broadcast();
        return { ok: true, isPlaying: true };
      }
      return { ok: false, reason: 'Nothing is currently playing.' };
    }
    if (this.isPlaying === playing) {
      return { ok: true, isPlaying: playing, unchanged: true };
    }
    if (this.activeSource === 'SPOTIFY_CONNECT') {
      const res = playing ? this.connect.play() : this.connect.pause();
      if (!res.ok) return playing && this.#queueOverPausedSpotify(actor) ? { ok: true, isPlaying: true } : res;
    }
    this.isPlaying = playing;
    if (this.activeSource !== 'SPOTIFY_CONNECT') {
      if (playing) this.output.resume();
      else this.output.pause();
    }
    this.eventBus.log('engine', `${playing ? 'Resumed' : 'Paused'} by ${actor}.`, 'info');
    this.#broadcast();
    return { ok: true, isPlaying: playing };
  }

  /** Spotify is paused and only its own app can resume it: play and skip go to the waiting queue. */
  #queueOverPausedSpotify(actor) {
    if (this.isPlaying || !this.queue.length || this.handoverPolicy === 'strict_lock') return false;
    this.eventBus.log('engine', `Spotify is paused — Queue starts for ${actor}.`, 'info');
    this.#startNextQueueTrack();
    this.#broadcast();
    return true;
  }

  /** `actorId`: their Discord id, when known. */
  skip(actor = 'Web UI', actorId = null) {
    if (this.activeSource === 'SPOTIFY_CONNECT') {
      const res = this.connect.next();
      if (!res.ok) return this.#queueOverPausedSpotify(actor) ? { ok: true, currentTrack: this.currentTrack } : res;
      // A live device answers with an event later; until then the new track is unknown.
      return { ok: true, currentTrack: this.output.live ? null : this.currentTrack, pending: this.output.live };
    }
    if (this.#notInVoice()) return { ok: false, reason: NOT_IN_VOICE };
    if (this.currentTrack) {
      this.eventBus.log('engine', `Skipped "${this.currentTrack.title}" (${actor}).`, 'info');
      this.eventBus.emit('skipped', { track: this.currentTrack.id, by: { id: actorId, name: actor } });
      this.#retire(this.currentTrack); // a skip moves on, even when the song is on repeat
    }
    this.#startNextQueueTrack();
    this.#broadcast();
    return { ok: true, currentTrack: this.currentTrack };
  }

  previous(actor = 'Web UI') {
    if (this.activeSource === 'SPOTIFY_CONNECT') {
      const res = this.connect.previous();
      if (!res.ok) return res;
      this.eventBus.log('spotify', `Previous track (${actor}).`, 'info');
      this.#broadcast();
      return { ok: true };
    }
    if (this.#notInVoice()) return { ok: false, reason: NOT_IN_VOICE };
    if (this.history.length === 0) {
      if (this.currentTrack) {
        this.currentTrack.elapsed = 0;
        this.#playCurrent();
      }
      this.#broadcast();
      return { ok: true };
    }
    const prev = this.history.pop();
    prev.elapsed = 0;
    if (this.currentTrack) {
      this.queue.unshift(this.currentTrack);
    }
    this.currentTrack = prev;
    this.activeSource = 'QUEUE';
    this.isPlaying = true;
    this.#playCurrent();
    this.eventBus.log('engine', `Returned to "${prev.title}" (${actor}).`, 'info');
    this.#broadcast();
    return { ok: true };
  }

  stop(actor = 'Web UI') {
    if (this.activeSource === 'SPOTIFY_CONNECT') this.#pauseSpotify();
    this.#playToken += 1;
    this.#refused = [];
    this.output.stop();
    this.currentTrack = null;
    this.isPlaying = false;
    this.activeSource = 'IDLE';
    this.eventBus.log('engine', `Playback stopped by ${actor}.`, 'warn');
    this.#broadcast();
    return { ok: true };
  }

  setVolume(value, actor = 'Web UI') {
    const clamped = Math.max(0, Math.min(100, Number(value)));
    this.volume = Number.isNaN(clamped) ? this.volume : clamped;
    this.output.setVolume(this.volume);
    this.eventBus.log('ffmpeg', `Volume set to ${this.volume}% by ${actor}.`, 'info');
    this.#broadcast();
    return { ok: true, volume: this.volume };
  }

  /** The soundboard's own volume, 0–200% (sounds are evened out, music is often louder). */
  setSoundVolume(value, actor = 'Web UI') {
    const clamped = Math.round(Math.max(0, Math.min(200, Number(value))));
    if (Number.isNaN(clamped)) return { ok: false, reason: 'The volume must be a number.' };
    this.soundVolume = clamped;
    this.output.setSoundVolume?.(clamped);
    this.eventBus.log('sounds', `Soundboard volume set to ${clamped}% by ${actor}.`, 'info');
    this.#broadcast();
    return { ok: true, soundVolume: clamped };
  }

  seek(seconds, actor = 'Web UI') {
    if (!this.currentTrack) {
      return { ok: false, reason: 'Nothing is currently playing.' };
    }
    const target = Math.max(0, Math.min(this.currentTrack.duration - 1, Math.floor(Number(seconds))));
    if (Number.isNaN(target)) return { ok: false };
    if (this.activeSource === 'SPOTIFY_CONNECT') {
      const res = this.connect.seek(target);
      if (!res.ok) return res;
    }
    this.currentTrack.elapsed = target;
    if (this.activeSource !== 'SPOTIFY_CONNECT') this.#playCurrent();
    this.eventBus.log('engine', `Seeked to ${target}s (${actor}).`, 'info');
    this.#broadcast();
    return { ok: true, elapsed: target };
  }

  shuffleQueue(actor = 'Web UI') {
    this.queue = shuffled(this.queue);
    this.eventBus.log('engine', `Queue shuffled by ${actor} (${this.queue.length} tracks).`, 'info');
    this.#broadcast();
    return { ok: true };
  }

  /** off → track → queue → off, or a given mode. */
  setLoop(mode, actor = 'Web UI') {
    const next = mode ?? LOOP_MODES[(LOOP_MODES.indexOf(this.loopMode) + 1) % LOOP_MODES.length];
    if (!LOOP_MODES.includes(next)) throw new UserError(`Loop mode must be one of: ${LOOP_MODES.join(', ')}.`);
    this.loopMode = next;
    this.eventBus.log('engine', `Repeat ${next === 'off' ? 'off' : `this ${next}`} (${actor}).`, 'info');
    this.#broadcast();
    return { ok: true, loopMode: next };
  }

  clearQueue(actor = 'Web UI') {
    const cleared = this.queue.map((track, index) => ({ track, index }));
    this.queue = [];
    this.#refused = [];
    this.eventBus.log('engine', `Queue cleared by ${actor} (${cleared.length} tracks).`, 'info');
    this.#broadcast();
    return { ok: true, removed: cleared.length, cleared };
  }

  /** Undo: puts removed songs ({ track, index }) back where they were. */
  putBack(items, actor = 'Web UI') {
    for (const { track, index } of items) this.queue.splice(Math.min(index, this.queue.length), 0, track);
    this.eventBus.log('engine', `Put back ${items.length} removed tracks (${actor}).`, 'info');
    this.#broadcast();
    return { ok: true };
  }

  /** Remove by 1-based position in the queue, as people see it in /queue. */
  removeAt(position, actor = 'Web UI', by = undefined) {
    const track = this.queue[position - 1];
    if (!track) return { ok: false, reason: `There is no song number ${position} in the queue.` };
    this.removeFromQueue(track.id, actor, by);
    return { ok: true, removed: track };
  }

  /** `by` ({ id, name, admin }): admins remove any song, everyone else only their own. */
  removeFromQueue(trackId, actor = 'Web UI', by = { admin: true }) {
    const idx = this.queue.findIndex((t) => t.id === trackId);
    if (idx === -1) return { ok: false };
    const { requesterId, requestedBy } = this.queue[idx];
    const own = requesterId ? requesterId === by.id : requestedBy === by.name;
    if (!by.admin && !own) throw new AdminOnlyError('You can only remove your own songs; admins can remove any.');
    const [removed] = this.queue.splice(idx, 1);
    this.eventBus.log('engine', `Removed "${removed.title}" from queue (${actor}).`, 'info');
    this.#broadcast();
    return { ok: true, cleared: [{ track: removed, index: idx }] };
  }

  /** Moves a song to a 0-based place in the queue (dragged there in the Web UI). */
  moveInQueue(trackId, to) {
    const idx = this.queue.findIndex((t) => t.id === trackId);
    if (idx === -1 || !Number.isInteger(to)) return { ok: false };
    const [track] = this.queue.splice(idx, 1);
    this.queue.splice(Math.max(0, Math.min(this.queue.length, to)), 0, track);
    this.#broadcast();
    return { ok: true };
  }

  setFairQueue(on, actor = 'Web UI') {
    this.fairQueue = Boolean(on);
    this.eventBus.log('engine', `Taking turns ${this.fairQueue ? 'on' : 'off'} (${actor}).`, 'info');
    this.#broadcast();
    return { ok: true, fairQueue: this.fairQueue };
  }

  setAutoplay(on, actor = 'Web UI') {
    this.autoplay = Boolean(on);
    if (!this.autoplay) this.queue = this.queue.filter((t) => t.requestedBy !== AUTOPLAY);
    this.eventBus.log('engine', `Autoplay ${this.autoplay ? 'on' : 'off'} (${actor}).`, 'info');
    this.#broadcast();
    return { ok: true, autoplay: this.autoplay };
  }

  setSecret(on, actor = 'Web UI') {
    this.secret = Boolean(on);
    this.eventBus.log('engine', `Secret queue ${this.secret ? 'on' : 'off'} (${actor}).`, 'info');
    this.#broadcast();
    return { ok: true, secret: this.secret };
  }

  /** A song people asked for: after theirs but before autoplay's pick, and in turn when the queue is fair. */
  #add(track) {
    const people = this.queue.slice(0, this.queue.findLastIndex((t) => t.requestedBy !== AUTOPLAY) + 1);
    const index = this.fairQueue ? fairIndex(people, track.requestedBy, this.currentTrack) : people.length;
    this.queue.splice(index, 0, track);
  }

  /** Songs just added go first. When people take turns: only before the other songs of whoever asked. */
  #playNext(tracks) {
    const rest = this.queue.filter((t) => !tracks.includes(t));
    if (!this.fairQueue) this.queue = [...tracks, ...rest];
    else {
      const mine = (t) => t.requestedBy === tracks[0].requestedBy;
      const own = [...tracks, ...rest.filter(mine)];
      this.queue = this.queue.map((t) => (mine(t) ? own.shift() : t));
    }
  }

  /**
   * Autoplay: once the last song people asked for plays, find one related to it, so it shows
   * as up next and preloads like any other. The other finds are kept, for when someone removes
   * the pick or YouTube refuses it. When the queue ran out before there was a pick, it starts
   * as soon as there is one; after a stop it does not.
   */
  #autofill() {
    const ranOut = this.#ranOut === this.#playToken;
    if (!this.autoplay || this.queue.length || !this.ytDlp.related) return;
    if (!ranOut && !(this.activeSource === 'QUEUE' && this.currentTrack?.elapsed > 0)) return; // not for a song that may still be refused
    const lately = [this.currentTrack, ...this.history.slice(-LATELY).reverse()].filter(Boolean);
    if (!lately.length) return;
    if (this.#radio?.after !== lately[0].id) this.#radio = { after: lately[0].id, finds: [], back: 0, lookups: 0, nextAt: 0 };
    const radio = this.#radio;

    const pick = radio.finds.shift();
    if (pick) {
      this.#offered = [...this.#offered, pick].slice(-LATELY);
      this.queue.push({ ...pick, requestedBy: AUTOPLAY, origin: 'autoplay' });
      this.eventBus.log('engine', `Autoplay picked "${pick.title}".`, 'info');
      if (ranOut) this.#startNextQueueTrack();
      this.#broadcast();
      return;
    }

    const seed = lately[radio.back];
    if (!seed || radio.lookups === LOOKUPS || Date.now() < radio.nextAt) return;
    radio.lookups += 1;
    radio.nextAt = Infinity; // one at a time
    this.ytDlp
      .related(seed)
      .then((tracks) => {
        radio.finds = this.#unplayed(tracks, seed, [...lately, ...this.#offered]);
        if (!radio.finds.length) radio.back += 1; // nothing new around this song: next time from the one before
      })
      .catch((err) => this.eventBus.log('engine', `Autoplay found nothing: ${err.message}`, 'warn'))
      .then(() => {
        radio.nextAt = Date.now() + LOOK_AGAIN_MS * 2 ** (radio.lookups - 1);
        this.#autofill();
      });
  }

  /** The `tracks` that are none of the songs played `lately`, those by another artist than `seed` first. */
  #unplayed(tracks, seed, lately) {
    const played = new Set(lately.flatMap(songKeys));
    // Another upload, a cover or a remix of a recent song is the same song here.
    const names = lately.map((t) => plain(cleanTrack(t).title)).filter((n) => n.length >= 4);
    const artist = plain(cleanTrack(seed).artist);
    const has = (t, words) => ` ${plain(`${t.title} ${t.artist}`)} `.includes(` ${words} `);
    const fresh = tracks.filter((t) => !songKeys(t).some((k) => played.has(k)) && !names.some((n) => has(t, n)));
    // Another artist when there is one, so the radio wanders a little.
    const same = (t) => Boolean(artist) && has(t, artist);
    return [...fresh.filter((t) => !same(t)), ...fresh.filter(same)];
  }

  /** A live bot outside a voice channel: starting a track would fail, and skip the queue away. */
  #notInVoice() {
    return this.output.live && !this.voiceChannel.connected;
  }

  /** A queue track played to its end: repeat it, or move on (keeping it for queue repeat). */
  #trackEnded() {
    // A track that "ends" within seconds failed; repeating it would loop on the failure.
    if (this.loopMode === 'track' && this.currentTrack.elapsed >= 3) {
      this.currentTrack.elapsed = 0;
      this.#playCurrent(); // the output still holds this track's audio: no new download
      return;
    }
    this.#retire(this.currentTrack);
    this.#startNextQueueTrack();
  }

  /** Where a finished or skipped track goes: back of the queue on queue repeat, else history. */
  #retire(track) {
    if (this.loopMode === 'queue') {
      this.queue.push({ ...track, elapsed: 0 });
    } else {
      this.history.push(track);
      if (this.history.length > MAX_HISTORY) this.history.shift();
    }
  }

  /** (Re)starts the current queue track at its elapsed position, keeping pause state. */
  #playCurrent() {
    const track = this.currentTrack;
    if (!track || this.activeSource !== 'QUEUE') return;
    const token = ++this.#playToken; // only the newest play() may act on its outcome
    const started = this.output.play(track, { offset: track.elapsed, volume: this.volume });
    if (!this.isPlaying) this.output.pause(); // a seek while paused: ready there, without a sound
    started
      .then(() => {
        if (token === this.#playToken) this.#refused = [];
      })
      .catch((err) => {
        if (token !== this.#playToken) return;
        this.eventBus.log('ffmpeg', `Could not play "${track.title}": ${err.message}`, 'error');
        if (this.#notInVoice()) return; // lost the channel: keep the queue for later
        this.#refused.push(track);
        if (this.#refused.length >= GIVE_UP_AFTER) this.#giveUp(err);
        else {
          // Whoever asked for it should know where it went; autoplay just takes another.
          if (track.requestedBy !== AUTOPLAY) this.eventBus.emit('notice', { text: `Could not play "${track.title}", so it was passed over: ${err.message}.` });
          this.#startNextQueueTrack();
        }
        this.#broadcast();
      });
  }

  /** YouTube refuses everything, or the network is down: stop, with every song back in the queue. */
  #giveUp(err) {
    this.queue.unshift(...this.#refused);
    this.#refused = [];
    this.output.stop();
    this.currentTrack = null;
    this.isPlaying = false;
    this.activeSource = 'IDLE';
    this.eventBus.log('engine', `Stopped: ${GIVE_UP_AFTER} songs in a row would not play (${err.message}). The queue is kept; play tries again.`, 'error');
    this.eventBus.emit('notice', { text: `Stopped: ${GIVE_UP_AFTER} songs in a row would not play. They are back in the queue; play tries again.` });
  }

  #startNextQueueTrack() {
    this.#playToken += 1;
    if (this.#notInVoice()) {
      // Nowhere to play: stand by and keep the queue intact.
      this.output.stop();
      this.currentTrack = null;
      this.isPlaying = false;
      this.activeSource = 'IDLE';
      return;
    }
    if (this.queue.length === 0) {
      this.output.stop();
      this.currentTrack = null;
      this.isPlaying = false;
      this.activeSource = 'IDLE';
      this.eventBus.log('engine', 'Queue finished → IDLE.', 'info');
      if (this.autoplay) this.#ranOut = this.#playToken;
      // It is silent now: no more waiting after a failed lookup.
      if (this.#radio && this.#radio.nextAt !== Infinity) Object.assign(this.#radio, { lookups: 0, nextAt: 0 });
      this.#autofill();
      return;
    }
    const next = this.queue.shift();
    this.currentTrack = next;
    this.activeSource = 'QUEUE';
    this.isPlaying = true;
    this.#playCurrent();
    this.eventBus.log(
      'ffmpeg',
      `Streaming "${next.title}" (${next.streamInfo.bitrate}) → Discord Voice.`,
      'success'
    );
  }

  #startTicker() {
    this.timer = setInterval(() => {
      let dirty = false; // something changed besides the clock: everyone gets the whole state
      const playing = this.currentTrack?.id;

      if (this.isPlaying && this.currentTrack) {
        // Keep the next track ready (the output skips the work when it already is).
        // Null when the queue emptied (/clear, /remove): the output drops what it preloaded.
        if (this.output.live && this.activeSource === 'QUEUE') this.output.preload(this.queue[0] ?? null);
        if (this.output.position && this.activeSource === 'QUEUE') {
          this.#syncClock(); // the output knows exactly how much of the song was played
        } else if (this.output.isAudible()) {
          this.currentTrack.elapsed += 1;
          if (this.output.live) {
            // The Spotify device reports the end; the clock only displays.
            this.currentTrack.elapsed = Math.min(this.currentTrack.elapsed, this.currentTrack.duration);
          } else if (this.currentTrack.elapsed >= this.currentTrack.duration) {
            if (this.activeSource === 'SPOTIFY_CONNECT') this.connect.next();
            else this.#trackEnded();
          }
        }
      }
      if (this.currentTrack?.id !== playing) dirty = true;

      this.#autofill();

      if (this.autoDisconnectCountdown !== null) {
        this.autoDisconnectCountdown -= 1;
        dirty = true;
        if (this.autoDisconnectCountdown <= 0) {
          this.leaveVoice('Auto-disconnect: channel empty');
        }
      }

      if (dirty) this.#broadcast();
      // Only the clock moved: a small tick instead of the whole state (with its queue).
      else if (this.currentTrack && this.isPlaying) this.eventBus.emit('tick', { id: this.currentTrack.id, elapsed: this.currentTrack.elapsed, isPlaying: this.isPlaying });
    }, 1000);
    this.timer.unref?.();
  }

  #broadcast() {
    // Every change may change what plays next: keep it downloading (a no-op when it already is).
    if (this.output.live && this.activeSource === 'QUEUE' && this.currentTrack) this.output.preload(this.queue[0] ?? null);
    this.eventBus.emit('state', this.getState());
  }
}
