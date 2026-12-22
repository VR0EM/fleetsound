import { spawn } from 'node:child_process';
import { PassThrough, getDefaultHighWaterMark, setDefaultHighWaterMark } from 'node:stream';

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

import { Broadcast } from './broadcast.js';
import { Download } from './download.js';
import { Meter } from './meter.js';
import { FRAME_BYTES, Mixer } from './mixer.js';
import { PCM } from './spotifyConnect.js';

/**
 * ffmpeg reads stdin (yt-dlp's download, or raw PCM from Spotify Connect), applies the
 * seek, and emits 48 kHz stereo PCM. The mixer applies the volume and lays soundboard
 * sounds on top; @discordjs/voice encodes Opus with opusscript (WebAssembly, no build step).
 * With `clip` it makes an mp3 of that many seconds instead.
 */
export function ffmpegArgs({ offset = 0, pcm = null, clip = null } = {}) {
  const input = pcm
    ? ['-f', pcm.format, '-ar', String(pcm.rate), '-ac', String(pcm.channels)]
    : ['-ss', String(Math.max(0, Math.floor(offset)))];
  return [
    '-loglevel', 'error',
    ...input,
    '-i', 'pipe:0',
    '-vn',
    ...(clip ? ['-t', String(clip), '-f', 'mp3', '-b:a', '192k'] : ['-f', 's16le']),
    '-ar', '48000', '-ac', '2', 'pipe:1',
  ];
}

const BYTES_PER_SECOND = 48000 * 2 * 2;
// A queue track is read up to 10 s ahead (rides out network hiccups) and only starts
// once 1 s is buffered (no stutter while yt-dlp and ffmpeg warm up).
const BUFFER_BYTES = 10 * BYTES_PER_SECOND;
const START_BYTES = BYTES_PER_SECOND / 2; // half a second ahead: rides out a slow start
// Mixed audio still on its way to Discord: the encoder's small buffers (withSmallBuffers).
const HEARD_AFTER_S = 0.14;
const CLIP_TIMEOUT_MS = 20_000;
const PRELOAD_MAX_SECONDS = 30 * 60;
// Long enough for yt-dlp's three tries when YouTube refuses (about 3.5 s each).
const START_TIMEOUT_MS = 30_000;
// A lost voice connection is asked for again this often, for this long.
const RETRY_MS = 5000;
const RECONNECT_MS = 10 * 60_000;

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
    // A paused stream announces new data only once, so look often (only while buffering).
    const timer = setInterval(check, 10);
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

/**
 * @discordjs/voice's Opus encoder keeps its stream defaults: about 0.7 s of audio waiting
 * behind the mixer, so a sound would come in late over music. Its streams are made with
 * small buffers instead (three packets out, two frames in): about 0.1 s.
 */
function withSmallBuffers(make) {
  const defaults = [getDefaultHighWaterMark(true), getDefaultHighWaterMark(false)];
  setDefaultHighWaterMark(true, 3);
  setDefaultHighWaterMark(false, FRAME_BYTES * 2);
  try {
    return make();
  } finally {
    setDefaultHighWaterMark(true, defaults[0]);
    setDefaultHighWaterMark(false, defaults[1]);
  }
}

/**
 * Plays into one Discord voice channel. One mixer stream plays for as long as FleetSound
 * runs: the music (yt-dlp | ffmpeg, or Spotify Connect PCM | ffmpeg) goes into it, and
 * soundboard sounds are mixed on top.
 */
export class VoiceOutput {
  live = true;
  #connection = null;
  #mixer = null;
  #resource = null;
  #processes = []; // the ffmpeg of the current music
  #spotify = null; // the Connect device whose audio is routed, if any
  #current = null; // { id, download } of the queue track playing now (reused to seek)
  #heard = null; // { id, offset } of the queue track the mixer is playing: for position()
  #preloaded = null; // { id, download } of the next queue track, already downloading
  #ticket = 0; // the newest play()/stop() wins when calls overlap
  #volume = 100;
  #soundVolume = 100;
  #bitrate = 64_000;
  #clipping = false; // one clip at a time
  #paused = false; // asked to pause since the last play()
  #pending = null; // AbortController of a play() still buffering
  #onEnd = () => {};
  #onDisconnect = () => {};

  levelsWanted = () => true; // the app says whether any Web UI is open to show them

  constructor({ ytDlp, eventBus, ffmpegPath = 'ffmpeg', retryMs = RETRY_MS }) {
    this.ytDlp = ytDlp;
    this.retryMs = retryMs;
    this.eventBus = eventBus;
    this.ffmpegPath = ffmpegPath;
    this.broadcast = new Broadcast({ eventBus, ffmpegPath });
    // The mixer sends nothing when there is nothing to play, so the player must never
    // give up on missing frames.
    this.player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause, maxMissedFrames: Infinity } });
    this.player.on('error', (err) => this.eventBus.log('voice', `Player error: ${err.message}`, 'error'));
    this.#ensureResource();
  }

  /** (Re)creates the mixer stream if the player isn't playing it (only after an error). */
  #ensureResource() {
    if (this.#resource && this.player.state.status !== AudioPlayerStatus.Idle) return;
    this.#mixer?.destroy();
    const mixer = new Mixer();
    mixer.setVolume(this.#volume);
    mixer.setSoundVolume(this.#soundVolume);
    // The meter reads along at playback pace, for the Web UI's live bars and listen stream.
    const meter = new Meter(
      (levels) => this.eventBus.emit('levels', levels),
      (pcm) => this.broadcast.write(pcm),
      () => this.levelsWanted()
    );
    const resource = withSmallBuffers(() => createAudioResource(mixer.pipe(quiet(meter)), { inputType: StreamType.Raw }));
    setOpusBitrate(resource, this.#bitrate);
    this.#mixer = mixer;
    this.#resource = resource;
    this.player.play(resource);
  }

  onEnd(fn) {
    this.#onEnd = fn;
  }

  /** Called when the voice connection is lost for good (not on a deliberate disconnect). */
  onDisconnect(fn) {
    this.#onDisconnect = fn;
  }

  isAudible() {
    return this.#mixer.musicAudible();
  }

  get connectedChannelId() {
    return this.#connection?.joinConfig.channelId ?? null;
  }

  /**
   * Whether FleetSound is still on its way into its channel. "You left" from Discord is then
   * about the old channel; a connection Discord closed itself (4014) was kicked, or moved.
   */
  get connecting() {
    const { status, closeCode } = this.#connection?.state ?? {};
    const closedByDiscord = status === VoiceConnectionStatus.Disconnected && closeCode === 4014;
    return Boolean(status) && status !== VoiceConnectionStatus.Ready && !closedByDiscord;
  }

  async connect(channel) {
    if (this.connectedChannelId === channel.id) return;
    this.#connection?.destroy();
    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: (methods) => this.#unhurried(channel.guild.voiceAdapterCreator(methods)),
      selfDeaf: true,
    });
    this.#connection = connection;
    // Subscribe at once: the player holds its audio until the connection is ready, so a
    // song can be fetched while FleetSound is still joining.
    connection.subscribe(this.player);

    // A voice server that goes away, or a failed reconnect: without a listener, Node ends the
    // whole process on it. The connection's state says what comes next.
    connection.on('error', (err) => this.eventBus.log('voice', `Voice connection: ${err.message}`, 'warn'));

    // Replaced or left meanwhile: stop waiting at once, not after the whole 20 s.
    const giveUp = new AbortController();
    const timer = setTimeout(() => giveUp.abort(), 20_000);
    connection.once(VoiceConnectionStatus.Destroyed, () => giveUp.abort());
    try {
      await entersState(connection, VoiceConnectionStatus.Ready, giveUp.signal);
    } catch {
      if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
      if (this.#connection === connection) this.#connection = null;
      throw new Error(`Could not connect to voice channel ${channel.name}.`);
    } finally {
      clearTimeout(timer);
    }
    this.setBitrate(channel.bitrate);
    this.#keepConnected(connection);
  }

  /**
   * Brings a lost connection back. After a short drop it returns by itself, but while Discord
   * is out of reach the library's one request to join again gets lost, and it would wait for
   * the answer for ever. The song waits meanwhile, and goes on where it was.
   */
  #keepConnected(connection) {
    let lostAt = null;
    const timer = setInterval(() => {
      const { status } = connection.state;
      if (status === VoiceConnectionStatus.Destroyed) return clearInterval(timer); // left, or replaced
      if (status === VoiceConnectionStatus.Ready) {
        lostAt = null;
      } else if (lostAt === null) {
        lostAt = Date.now(); // a move or a short drop: that takes care of itself until the next look
      } else if (Date.now() - lostAt < RECONNECT_MS) {
        connection.rejoin();
      } else {
        clearInterval(timer);
        this.#connection = null;
        connection.destroy();
        this.eventBus.log('voice', 'Lost the voice connection.', 'warn');
        this.#onDisconnect();
      }
    }, this.retryMs);
    timer.unref();
  }

  /**
   * The library asks to join again the moment a try fails: over a hundred times a second when
   * a voice server is gone. Here at most once per retry; #keepConnected asks again in time.
   */
  #unhurried(adapter) {
    let askedAt = -Infinity;
    return {
      ...adapter,
      sendPayload: (payload) => {
        if (payload.d.channel_id) {
          if (performance.now() - askedAt < this.retryMs * 0.9) return true;
          askedAt = performance.now();
        }
        return adapter.sendPayload(payload);
      },
    };
  }

  setBitrate(bitrate) {
    if (!bitrate || bitrate === this.#bitrate) return;
    this.#bitrate = bitrate;
    setOpusBitrate(this.#resource, bitrate);
    this.eventBus.log('voice', `Encoding Opus at ${Math.round(bitrate / 1000)} kbps (the channel's bitrate).`, 'info');
  }

  disconnect() {
    this.stop();
    this.#mixer.stopSounds();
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
    // Two long mixes in memory at once (up to 200 MB each) would crowd the 512 MB container:
    // a song over half an hour is fetched when its turn comes.
    if (track.duration > PRELOAD_MAX_SECONDS) return this.#discardPreload();
    if (!this.#connection || this.#current?.id === track.id) return;
    // One that failed is kept too, and tried again when its turn comes: this runs every
    // second, and would otherwise start yt-dlp over and over for a song YouTube refuses.
    if (this.#preloaded?.id === track.id) return;
    this.#discardPreload();
    this.#preloaded = { id: track.id, download: new Download(this.ytDlp.stream(track)) };
  }

  /** Swap in new music; the processes of the old music go once the new one plays. */
  #start(processes, audio, { live = false, paused = false } = {}) {
    this.#ensureResource();
    const previous = this.#processes;
    this.#processes = processes;
    // Only queue music that runs out by itself is the end of a track.
    this.#mixer.setMusic(audio, { live, paused, onEnd: live ? null : () => this.#onEnd() });
    for (const child of previous) child.kill('SIGKILL');
  }

  setVolume(volume) {
    this.#volume = volume;
    this.#mixer.setVolume(volume);
  }

  /** The soundboard's own volume, 0–200%, apart from the music's. */
  setSoundVolume(volume) {
    this.#soundVolume = volume;
    this.#mixer.setSoundVolume(volume);
  }

  #releaseSpotify() {
    this.#spotify?.detachAudio();
    this.#spotify = null;
  }

  /** Cancel a play() that is still buffering: its processes go at once, not when it wakes. */
  #abortPending() {
    this.#pending?.abort();
    this.#pending = null;
  }

  async play(track, { offset = 0, volume = this.#volume } = {}) {
    if (!this.#connection) throw new Error('not connected to a voice channel');
    this.#releaseSpotify();
    this.setVolume(volume);
    this.#paused = false;
    this.#abortPending();
    const ticket = ++this.#ticket;
    const pending = new AbortController();
    this.#pending = pending;
    // A skip or seek is heard at once: the outgoing music stops now, not once the new one
    // has buffered (and its end is then no longer "the track ended").
    this.#mixer.clearMusic();
    this.#heard = null;

    const download = this.#downloadFor(track);
    const ffmpeg = this.#ffmpeg({ offset });
    const reader = quiet(download.reader());
    reader.pipe(ffmpeg.stdin);
    const audio = quiet(new PassThrough({ highWaterMark: BUFFER_BYTES }));
    quiet(ffmpeg.stdout).pipe(audio);
    // Also close ffmpeg's output: killing ffmpeg is not enough. Nobody reads that pipe any
    // more, so it would stay open and keep its read-ahead (some 4 MB) in memory for good.
    const processes = [ffmpeg, { kill: () => { reader.destroy(); ffmpeg.stdout.destroy(); } }];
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
    this.#start(processes, audio, { paused: this.#paused });
    this.#heard = { id: track.id, offset };
  }

  // Spotify gets no read-ahead buffer: go-librespot is paced by this reader, so buffered
  // audio would make pausing and skipping in the Spotify app lag behind.
  playSpotify(connect, { volume = this.#volume } = {}) {
    if (!this.#connection) return;
    this.#abortPending();
    this.#ticket += 1;
    this.#dropDownloads();
    this.#spotify?.detachAudio();
    this.setVolume(volume);
    const ffmpeg = this.#ffmpeg({ pcm: PCM });
    this.#heard = null;
    this.#spotify = connect;
    connect.attachAudio(ffmpeg.stdin);
    this.#start([ffmpeg], quiet(ffmpeg.stdout), { live: true });
  }

  // With Spotify, pausing happens at the device (the mixer keeps reading it): leaving it
  // unread would stall the FIFO, and go-librespot cannot take commands while blocked.
  pause() {
    this.#paused = true;
    this.#mixer.pauseMusic();
  }

  resume() {
    this.#paused = false;
    this.#mixer.resumeMusic();
  }

  /** Mix a soundboard sound (any file ffmpeg reads) over whatever plays. */
  playSound(file) {
    if (!this.#connection) throw new Error('not connected to a voice channel');
    this.#ensureResource();
    const ffmpeg = spawn(this.ffmpegPath, ['-loglevel', 'error', '-i', file, '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1']);
    ffmpeg.on('error', (err) => this.eventBus.log('ffmpeg', `Could not play the sound: ${err.message}`, 'error'));
    ffmpeg.stderr.on('data', (chunk) => this.eventBus.log('ffmpeg', String(chunk).trim().slice(0, 300), 'warn'));
    const pcm = quiet(new PassThrough({ highWaterMark: FRAME_BYTES * 25 }));
    quiet(ffmpeg.stdout).pipe(pcm);
    // Its output too, for a sound that is cut off: nobody reads that pipe any more (see play).
    pcm.once('close', () => {
      ffmpeg.kill('SIGKILL');
      ffmpeg.stdout.destroy();
    });
    this.#mixer.addSound(pcm);
  }

  stopSounds() {
    this.#mixer.stopSounds();
  }

  #dropDownloads() {
    const downloads = [this.#current?.download, this.#preloaded?.download];
    this.#current = null;
    this.#preloaded = null;
    for (const download of downloads) download?.kill();
  }

  /**
   * Where `trackId` is, as heard: its start offset plus what the mixer played of it, less
   * what still waits behind the mixer. Null until its audio started (while it buffers).
   */
  position(trackId) {
    if (this.#heard?.id !== trackId) return null;
    return this.#heard.offset + Math.max(0, this.#mixer.musicSeconds - HEARD_AFTER_S);
  }

  /** The last seconds of the queue song that plays, as an mp3: its download is still here. Null without one. */
  async clip(seconds = 30) {
    const at = this.#current && this.position(this.#current.id);
    if (!at || at < 1 || this.#clipping) return null;
    this.#clipping = true;
    const start = Math.floor(Math.max(0, at - seconds));
    const reader = quiet(this.#current.download.reader());
    const ffmpeg = this.#ffmpeg({ offset: start, clip: at - start });
    const tooLong = setTimeout(() => ffmpeg.kill('SIGKILL'), CLIP_TIMEOUT_MS);
    try {
      reader.pipe(ffmpeg.stdin);
      return Buffer.concat(await quiet(ffmpeg.stdout).toArray());
    } finally {
      clearTimeout(tooLong);
      reader.destroy();
      ffmpeg.kill('SIGKILL');
      this.#clipping = false;
    }
  }

  stop() {
    this.#heard = null;
    this.#abortPending();
    this.#ticket += 1;
    this.#dropDownloads();
    this.#releaseSpotify();
    this.#mixer.clearMusic();
    for (const child of this.#processes) child.kill('SIGKILL');
    this.#processes = [];
  }
}
