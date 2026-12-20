import { UserError } from './errors.js';

export const HANDOVER_POLICIES = ['queue_priority', 'spotify_priority', 'strict_lock'];
export const LOOP_MODES = ['off', 'track', 'queue'];

const NOT_IN_VOICE = 'FleetSound is not in a voice channel. Use /join first.';
const MAX_HISTORY = 100;
// After FleetSound pauses Spotify itself, a "playing" event already on its way is stale.
const SPOTIFY_QUIET_MS = 3000;


/**
 * Where audio goes. The simulation uses this silent stand-in; production passes a
 * VoiceOutput (src/adapters/voiceOutput.js) with the same shape.
 *  - live:       true when a real stream decides when a track ends
 *  - play():     start `track` at `offset` seconds (also used to seek or change volume)
 *  - playSpotify(connect): route the Spotify Connect device's audio instead
 *  - preload(track): keep the next track fetching, so it follows or skips without a gap
 *  - setVolume(volume): change the volume of whatever plays, at once
 *  - onEnd(fn):  called when the current queue stream finishes on its own
 *  - isAudible(): whether sound is actually coming out (the clock only runs then)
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
    this.loopMode = 'off';

    // The simulation starts in a pretend channel; a live bot starts outside any channel.
    this.voiceChannel = output.live
      ? { connected: false, name: null, listeners: [] }
      : { connected: true, name: '#music-lounge', listeners: ['You (Admin)', 'Alex', 'Sam'] };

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

  /** A detached copy: callers can't mutate engine internals through it. */
  getState() {
    return structuredClone({
      mode: this.mode,
      activeSource: this.activeSource,
      handoverPolicy: this.handoverPolicy,
      isPlaying: this.isPlaying,
      volume: this.volume,
      loopMode: this.loopMode,
      voiceChannel: this.voiceChannel,
      autoDisconnectCountdown: this.autoDisconnectCountdown,
      currentTrack: this.currentTrack,
      queue: this.queue,
      historyCount: this.history.length,
      spotify: this.spotify.getSession(),
      ytDlp: this.ytDlp.getStatus(),
      pipeline: this.#getPipelineSummary(),
    });
  }

  /** What survives a restart: the settings, and the queue with an interrupted song first. */
  persistent() {
    const queue = this.activeSource === 'QUEUE' && this.currentTrack ? [this.currentTrack, ...this.queue] : this.queue;
    return structuredClone({ volume: this.volume, loopMode: this.loopMode, handoverPolicy: this.handoverPolicy, queue });
  }

  /** Takes back what persistent() gave, skipping anything that doesn't look right. */
  restore({ volume, loopMode, handoverPolicy, queue } = {}) {
    if (Number.isFinite(volume)) this.volume = Math.max(0, Math.min(100, volume));
    if (LOOP_MODES.includes(loopMode)) this.loopMode = loopMode;
    if (HANDOVER_POLICIES.includes(handoverPolicy)) this.handoverPolicy = handoverPolicy;
    if (Array.isArray(queue)) {
      this.queue = queue.filter((t) => typeof t?.id === 'string' && typeof t.title === 'string');
      if (this.queue.length) this.eventBus.log('engine', `Restored ${this.queue.length} queued songs from before the restart.`, 'info');
    }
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
    this.voiceChannel.connected = true;
    this.voiceChannel.name = channelName;
    if (!this.output.live && this.voiceChannel.listeners.length === 0) {
      this.voiceChannel.listeners = ['You (Admin)'];
    }
    this.autoDisconnectCountdown = null;
    this.eventBus.log('discord', `Connected to voice channel ${channelName}.`, 'success');
    this.#broadcast();
    return { ok: true };
  }

  leaveVoice(reason = 'Manual disconnect') {
    // Keep an interrupted queue track at the front so the next /play resumes it.
    if (this.activeSource === 'QUEUE' && this.currentTrack) {
      this.queue.unshift(this.currentTrack);
    }
    if (this.activeSource === 'SPOTIFY_CONNECT') this.#pauseSpotify();
    this.#playToken += 1;
    this.currentTrack = null;
    this.output.disconnect();
    this.voiceChannel.connected = false;
    this.isPlaying = false;
    this.activeSource = 'IDLE';
    this.autoDisconnectCountdown = null;
    this.eventBus.log('discord', `Left voice channel (${reason}).`, 'warn');
    this.#broadcast();
    return { ok: true };
  }

  setVoiceListeners(listeners) {
    this.voiceChannel.listeners = listeners;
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

  async enqueue(input, requestedBy = 'Alex', sourceHint = 'discord') {
    if (typeof input !== 'string' || !input.trim()) {
      throw new UserError('Query or URL cannot be empty.');
    }
    input = input.trim();
    if (!this.voiceChannel.connected) {
      // A live bot can only join the channel of whoever asks, which the Discord gateway handles.
      if (this.output.live) throw new UserError('FleetSound is not in a voice channel. Use /play or /join in Discord.');
      this.joinVoice();
    }

    const addedTracks = [];

    if (this.spotify.isSpotifyUrl(input)) {
      const meta = await this.spotify.extractMetadata(input, requestedBy);
      for (const item of meta.items) {
        // Known duration (live Spotify metadata): search YouTube only when it plays.
        if (item.duration && this.ytDlp.searchTrack) {
          addedTracks.push(this.ytDlp.searchTrack(item, requestedBy));
          continue;
        }
        const track = await this.ytDlp.resolveQuery(item.query, requestedBy, 'spotify_matched');
        track.title = item.title;
        track.artist = item.artist;
        addedTracks.push(track);
      }
    } else {
      const origin = sourceHint === 'web_ui' ? 'web_ui' : 'youtube';
      addedTracks.push(...[].concat(await this.ytDlp.resolveQuery(input, requestedBy, origin)));
    }

    this.queue.push(...addedTracks);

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
      if (!res.ok) return res;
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

  skip(actor = 'Web UI') {
    if (this.activeSource === 'SPOTIFY_CONNECT') {
      const res = this.connect.next();
      if (!res.ok) return res;
      // A live device answers with an event later; until then the new track is unknown.
      return { ok: true, currentTrack: this.output.live ? null : this.currentTrack, pending: this.output.live };
    }
    if (this.#notInVoice()) return { ok: false, reason: NOT_IN_VOICE };
    if (this.currentTrack) {
      this.eventBus.log('engine', `Skipped "${this.currentTrack.title}" (${actor}).`, 'info');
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
    for (let i = this.queue.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.queue[i], this.queue[j]] = [this.queue[j], this.queue[i]];
    }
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
    const count = this.queue.length;
    this.queue = [];
    this.eventBus.log('engine', `Queue cleared by ${actor} (${count} tracks).`, 'info');
    this.#broadcast();
    return { ok: true, removed: count };
  }

  /** Remove by 1-based position in the queue, as people see it in /queue. */
  removeAt(position, actor = 'Web UI') {
    const track = this.queue[position - 1];
    if (!track) return { ok: false, reason: `There is no song number ${position} in the queue.` };
    this.removeFromQueue(track.id, actor);
    return { ok: true, removed: track };
  }

  removeFromQueue(trackId, actor = 'Web UI') {
    const idx = this.queue.findIndex((t) => t.id === trackId);
    if (idx === -1) return { ok: false };
    const [removed] = this.queue.splice(idx, 1);
    this.eventBus.log('engine', `Removed "${removed.title}" from queue (${actor}).`, 'info');
    this.#broadcast();
    return { ok: true };
  }

  moveInQueue(trackId, direction) {
    const idx = this.queue.findIndex((t) => t.id === trackId);
    if (idx === -1) return { ok: false };
    const target = direction === 'up' ? idx - 1 : idx + 1;
    if (target < 0 || target >= this.queue.length) return { ok: false };
    [this.queue[idx], this.queue[target]] = [this.queue[target], this.queue[idx]];
    this.#broadcast();
    return { ok: true };
  }

  /** A queue track played to its end: repeat it, or move on (keeping it for queue repeat). */
  /** A live bot outside a voice channel: starting a track would fail, and skip the queue away. */
  #notInVoice() {
    return this.output.live && !this.voiceChannel.connected;
  }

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
    this.output
      .play(track, { offset: track.elapsed, volume: this.volume })
      .then(() => {
        if (token === this.#playToken && !this.isPlaying) this.output.pause();
      })
      .catch((err) => {
        if (token !== this.#playToken) return;
        this.eventBus.log('ffmpeg', `Could not play "${track.title}": ${err.message}`, 'error');
        if (this.#notInVoice()) return; // lost the channel: keep the queue for later
        this.#startNextQueueTrack();
        this.#broadcast();
      });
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
      let dirty = false;

      if (this.isPlaying && this.currentTrack && this.output.isAudible()) {
        this.currentTrack.elapsed += 1;
        dirty = true;
        if (this.output.live) {
          // The stream or the Spotify device reports the end; the clock only displays.
          this.currentTrack.elapsed = Math.min(this.currentTrack.elapsed, this.currentTrack.duration);
          // Keep the next track ready (the output skips the work when it already is).
          // Null when the queue emptied (/clear, /remove): the output drops what it preloaded.
          if (this.activeSource === 'QUEUE') this.output.preload(this.queue[0] ?? null);
        } else if (this.currentTrack.elapsed >= this.currentTrack.duration) {
          if (this.activeSource === 'SPOTIFY_CONNECT') this.connect.next();
          else this.#trackEnded();
        }
      }

      if (this.autoDisconnectCountdown !== null) {
        this.autoDisconnectCountdown -= 1;
        dirty = true;
        if (this.autoDisconnectCountdown <= 0) {
          this.leaveVoice('Auto-disconnect: channel empty');
        }
      }

      if (dirty) {
        this.#broadcast();
      }
    }, 1000);
    this.timer.unref?.();
  }

  #broadcast() {
    this.eventBus.emit('state', this.getState());
  }
}
