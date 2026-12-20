import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';

import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} from '@discordjs/voice';

import { Download } from './download.js';
import { Meter } from './meter.js';
import { PCM } from './spotifyConnect.js';

/**
 * ffmpeg reads stdin (yt-dlp's download, or raw PCM from Spotify Connect), applies the
 * seek, and emits 48 kHz stereo PCM. Volume is applied in Node (inline, so changing it is
 * instant) and @discordjs/voice encodes Opus with opusscript (WebAssembly, no build step).
 */
export function ffmpegArgs({ offset = 0, pcm = null } = {}) {
  const input = pcm
    ? ['-f', pcm.format, '-ar', String(pcm.rate), '-ac', String(pcm.channels)]
    : ['-ss', String(Math.max(0, Math.floor(offset)))];
  return [
    '-loglevel', 'error',
    ...input,
    '-i', 'pipe:0',
    '-vn',
    '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1',
  ];
}

const BYTES_PER_SECOND = 48000 * 2 * 2;
// A queue track is read up to 10 s ahead (rides out network hiccups) and only starts
// once 1 s is buffered (no stutter while yt-dlp and ffmpeg warm up).
const BUFFER_BYTES = 10 * BYTES_PER_SECOND;
const START_BYTES = 1 * BYTES_PER_SECOND;
// Long enough for yt-dlp's three tries when YouTube refuses (about 3.5 s each).
const START_TIMEOUT_MS = 30_000;

/** Resolves once `stream` holds `bytes`, has ended, the timeout passes, or `signal` aborts. */
export function bufferReady(stream, bytes = START_BYTES, timeoutMs = START_TIMEOUT_MS, signal = null) {
  return new Promise((resolve) => {
    const started = Date.now();
    const check = () => {
      const done = stream.readableLength >= bytes || stream.readableEnded || stream.writableEnded || stream.destroyed;
      if (done || signal?.aborted || Date.now() - started > timeoutMs) {
        clearInterval(timer);
        stream.off('end', check);
        stream.off('finish', check);
        signal?.removeEventListener('abort', check);
        resolve();
      }
    };
    const timer = setInterval(check, 50);
    stream.on('end', check);
    stream.on('finish', check); // the writing side ended: no more audio is coming
    signal?.addEventListener('abort', check);
    check();
  });
}

const ignore = () => {};
/** A stream we only read from: a late error after we stopped it must not crash the process. */
const quiet = (stream) => stream.on('error', ignore);

const OPUS_SET_BITRATE = 4002;

/**
 * Encode at the voice channel's own bitrate: Discord forwards our packets as they are, so
 * this is the best quality listeners can get (64 kbps by default, up to 384 kbps with
 * server boosts). prism-media caps its setBitrate at 128 kbps, hence the raw control.
 */
export function setOpusBitrate(resource, bitrate) {
  const opus = resource?.encoder?.encoder;
  opus?.encoderCTL?.(OPUS_SET_BITRATE, Math.max(16_000, Math.min(510_000, bitrate)));
}

// Frames (20 ms) without audio before the player gives up: 5 s of network trouble for a
// queue track; never for Spotify, which simply sends nothing while it is paused.
const QUEUE_MISSED_FRAMES = 250;

/** Plays into one Discord voice channel: yt-dlp | ffmpeg, or Spotify Connect PCM | ffmpeg. */
export class VoiceOutput {
  live = true;
  #connection = null;
  #resource = null;
  #processes = []; // the ffmpeg of the current stream
  #spotify = null; // the Connect device whose audio is routed, if any
  #current = null; // { id, download } of the queue track playing now (reused to seek)
  #preloaded = null; // { id, download } of the next queue track, already downloading
  #ticket = 0; // the newest play()/stop() wins when calls overlap
  #volume = 100;
  #bitrate = 64_000;
  #pending = null; // AbortController of a play() still buffering
  #onEnd = () => {};
  #onDisconnect = () => {};

  constructor({ ytDlp, eventBus, ffmpegPath = 'ffmpeg' }) {
    this.ytDlp = ytDlp;
    this.eventBus = eventBus;
    this.ffmpegPath = ffmpegPath;
    this.player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause, maxMissedFrames: QUEUE_MISSED_FRAMES } });

    this.player.on('stateChange', (before, after) => {
      // Only a stream that ran out by itself counts as the end of a track; replaced or
      // stopped streams were already detached from #resource.
      if (after.status === AudioPlayerStatus.Idle && before.resource && before.resource === this.#resource) {
        this.#resource = null;
        this.#onEnd();
      }
    });
    this.player.on('error', (err) => this.eventBus.log('voice', `Player error: ${err.message}`, 'error'));
  }

  onEnd(fn) {
    this.#onEnd = fn;
  }

  /** Called when the voice connection is lost for good (not on a deliberate disconnect). */
  onDisconnect(fn) {
    this.#onDisconnect = fn;
  }

  isAudible() {
    return this.player.state.status === AudioPlayerStatus.Playing;
  }

  get connectedChannelId() {
    return this.#connection?.joinConfig.channelId ?? null;
  }

  async connect(channel) {
    if (this.connectedChannelId === channel.id) return;
    this.#connection?.destroy();
    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: true,
    });
    this.#connection = connection;
    // Subscribe at once: the player holds its audio until the connection is ready, so a
    // song can be fetched while FleetSound is still joining.
    connection.subscribe(this.player);

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        // Moved between channels or a brief network drop: Discord reconnects by itself.
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5000),
        ]);
      } catch {
        if (this.#connection !== connection) return; // replaced or disconnected on purpose
        this.#connection = null;
        if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
        this.eventBus.log('voice', 'Lost the voice connection.', 'warn');
        this.#onDisconnect();
      }
    });

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
    } catch {
      if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
      if (this.#connection === connection) this.#connection = null;
      throw new Error(`Could not connect to voice channel ${channel.name}.`);
    }
    this.setBitrate(channel.bitrate);
  }

  setBitrate(bitrate) {
    if (!bitrate) return;
    this.#bitrate = bitrate;
    setOpusBitrate(this.#resource, bitrate);
    this.eventBus.log('voice', `Encoding Opus at ${Math.round(bitrate / 1000)} kbps (the channel's bitrate).`, 'info');
  }

  disconnect() {
    this.stop();
    this.#connection?.destroy();
    this.#connection = null;
  }

  #ffmpeg(options) {
    const ffmpeg = spawn(this.ffmpegPath, ffmpegArgs(options), { stdio: ['pipe', 'pipe', 'pipe'] });
    ffmpeg.stdin.on('error', () => {}); // EPIPE when a stream is replaced mid-way
    ffmpeg.stderr.on('data', (chunk) => this.eventBus.log('ffmpeg', String(chunk).trim().slice(0, 300), 'warn'));
    ffmpeg.on('error', (err) => this.eventBus.log('ffmpeg', `ffmpeg failed to start: ${err.message}`, 'error'));
    return ffmpeg;
  }

  /** The download for `track`: the one playing (a seek), the preloaded one, or a new one. */
  #downloadFor(track) {
    if (this.#current?.id === track.id && !this.#current.download.failed) return this.#current.download;
    if (this.#preloaded?.id === track.id && !this.#preloaded.download.failed) {
      const { download } = this.#preloaded;
      this.#preloaded = null;
      return download;
    }
    return new Download(this.ytDlp.stream(track));
  }

  /** Stop a download nobody holds any more. */
  #release(download) {
    if (download && download !== this.#current?.download && download !== this.#preloaded?.download) download.kill();
  }

  #discardPreload() {
    const old = this.#preloaded;
    this.#preloaded = null;
    this.#release(old?.download);
  }

  /** Keep the next track downloading, so it plays at once when its turn comes or on a skip. */
  preload(track) {
    if (!track) return this.#discardPreload(); // the queue emptied
    if (!this.#connection || this.#current?.id === track.id) return;
    const next = this.#preloaded;
    if (next?.id === track.id && !next.download.failed) return;
    this.#discardPreload();
    this.#preloaded = { id: track.id, download: new Download(this.ytDlp.stream(track)) };
  }

  /** Swap in a new stream; the old one is detached first so its end doesn't count. */
  #start(processes, audio) {
    const previous = this.#processes;
    // The meter reads along at playback pace, for the Web UI's live bars.
    const metered = audio.pipe(quiet(new Meter((levels) => this.eventBus.emit('levels', levels))));
    const resource = createAudioResource(metered, { inputType: StreamType.Raw, inlineVolume: true });
    resource.volume.setVolumeLogarithmic(this.#volume / 100);
    setOpusBitrate(resource, this.#bitrate);
    this.#resource = resource;
    this.#processes = processes;
    this.player.play(resource);
    for (const child of previous) child.kill('SIGKILL');
  }

  setVolume(volume) {
    this.#volume = volume;
    this.#resource?.volume?.setVolumeLogarithmic(volume / 100);
  }

  #releaseSpotify() {
    this.#spotify?.detachAudio();
    this.#spotify = null;
    this.player.behaviors.maxMissedFrames = QUEUE_MISSED_FRAMES;
  }

  /** Cancel a play() that is still buffering: its processes go at once, not when it wakes. */
  #abortPending() {
    this.#pending?.abort();
    this.#pending = null;
  }

  async play(track, { offset = 0, volume = this.#volume } = {}) {
    if (!this.#connection) throw new Error('not connected to a voice channel');
    this.#releaseSpotify();
    this.#volume = volume;
    this.#abortPending();
    const ticket = ++this.#ticket;
    const pending = new AbortController();
    this.#pending = pending;
    // From here on the outgoing stream's end is no longer "the track ended": it may run out
    // while the new one buffers (a seek near the end), and must not skip the new one.
    this.#resource = null;

    const download = this.#downloadFor(track);
    const ffmpeg = this.#ffmpeg({ offset });
    const reader = quiet(download.reader());
    reader.pipe(ffmpeg.stdin);
    const audio = quiet(new PassThrough({ highWaterMark: BUFFER_BYTES }));
    quiet(ffmpeg.stdout).pipe(audio);
    const processes = [ffmpeg, { kill: () => reader.destroy() }];
    const discard = () => {
      for (const child of processes) child.kill('SIGKILL');
      this.#release(download);
    };
    pending.signal.addEventListener('abort', discard);

    await bufferReady(audio, START_BYTES, START_TIMEOUT_MS, pending.signal);
    if (ticket !== this.#ticket || pending.signal.aborted) return;
    pending.signal.removeEventListener('abort', discard);
    this.#pending = null;

    if (audio.readableLength === 0) {
      for (const child of processes) child.kill('SIGKILL');
      this.#release(download);
      throw new Error(download.failed ? 'YouTube kept refusing the download' : 'no audio arrived in time');
    }
    const previous = this.#current?.download;
    this.#current = { id: track.id, download };
    this.#release(previous);
    this.#start(processes, audio);
  }

  // Spotify gets no read-ahead buffer: go-librespot is paced by this reader, so buffered
  // audio would make pausing and skipping in the Spotify app lag behind.
  playSpotify(connect, { volume = this.#volume } = {}) {
    if (!this.#connection) return;
    this.#abortPending();
    this.#ticket += 1;
    this.#dropDownloads();
    this.#spotify?.detachAudio();
    this.#volume = volume;
    const ffmpeg = this.#ffmpeg({ pcm: PCM });
    this.#spotify = connect;
    this.player.behaviors.maxMissedFrames = Infinity;
    connect.attachAudio(ffmpeg.stdin);
    this.#start([ffmpeg], quiet(ffmpeg.stdout));
  }

  // With Spotify, pausing happens at the device: pausing the player here would stall
  // the FIFO, and go-librespot cannot take commands while its write is blocked.
  pause() {
    if (!this.#spotify) this.player.pause(true);
  }

  resume() {
    if (!this.#spotify) this.player.unpause();
  }

  #dropDownloads() {
    const downloads = [this.#current?.download, this.#preloaded?.download];
    this.#current = null;
    this.#preloaded = null;
    for (const download of downloads) download?.kill();
  }

  stop() {
    this.#abortPending();
    this.#ticket += 1;
    this.#dropDownloads();
    this.#releaseSpotify();
    this.#resource = null;
    this.player.stop(true);
    for (const child of this.#processes) child.kill('SIGKILL');
    this.#processes = [];
  }
}
