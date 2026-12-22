import { spawn } from 'node:child_process';

/**
 * Listen along in a browser: the PCM that goes to Discord is also encoded once to MP3
 * and sent to everyone who opened /api/listen. ffmpeg only runs while someone listens.
 * While nothing plays (paused, between songs) silence keeps the stream going, so
 * browsers don't give up on it.
 *
 * Audio reaches us in bursts (a third of a second at a time, whenever Discord's player
 * has room), so a short gap means nothing: silence only starts after 0.75 s without any
 * audio. Browsers start playing with almost nothing buffered, so each listener gets a
 * head start: the first one 1.5 s of silence, later ones the last 2 s of the stream.
 */

const BYTES_PER_SECOND = 48000 * 2 * 2;
const TICK_MS = 100;
const RESTART_MS = 1000; // a crashed encoder comes back after this, if anyone still listens
const SILENCE = Buffer.alloc((BYTES_PER_SECOND * TICK_MS) / 1000);
const PREROLL = Buffer.alloc(BYTES_PER_SECOND * 1.5);
const MP3_BITRATE = 320_000; // the most MP3 has: what YouTube sent loses next to nothing
const BACKLOG_BYTES = (MP3_BITRATE / 8) * 2;
// A listener whose connection can't keep up (a sleeping phone) is dropped before its buffer grows.
const MAX_BUFFERED_BYTES = 1024 * 1024;

export function encoderArgs() {
  return [
    '-loglevel', 'error',
    '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', 'pipe:0',
    '-c:a', 'libmp3lame', '-b:a', `${MP3_BITRATE / 1000}k`, '-f', 'mp3', 'pipe:1',
  ];
}

export class Broadcast {
  #listeners = new Set();
  #encoder = null;
  #timer = null;
  #lastAudio = 0;
  #backlog = []; // the last few seconds of MP3, for whoever tunes in next

  constructor({ eventBus, ffmpegPath = 'ffmpeg', spawnEncoder = () => spawn(ffmpegPath, encoderArgs()), idleMs = 750 } = {}) {
    this.eventBus = eventBus;
    this.spawnEncoder = spawnEncoder;
    this.idleMs = idleMs;
  }

  get listeners() {
    return this.#listeners.size;
  }

  /** PCM as it is played into Discord. Ignored while nobody listens. */
  write(pcm) {
    if (!this.#encoder) return;
    this.#lastAudio = Date.now();
    this.#encoder.stdin.write(pcm);
  }

  /** Streams to an HTTP response until it closes. */
  attach(req, res) {
    res.writeHead(200, {
      'Content-Type': 'audio/mpeg',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') return res.end();
    if (this.#backlog.length) res.write(Buffer.concat(this.#backlog));
    this.#listeners.add(res);
    this.#start();
    this.#changed();
    const detach = () => {
      if (!this.#listeners.delete(res)) return;
      if (this.#listeners.size === 0) this.#stop();
      this.#changed();
    };
    req.on('close', detach);
    res.on('error', detach);
  }

  close() {
    for (const res of this.#listeners) res.end();
    this.#listeners.clear();
    this.#stop();
  }

  #changed() {
    this.eventBus?.emit('listeners', this.#listeners.size);
  }

  #start() {
    if (this.#encoder) return;
    const encoder = this.spawnEncoder();
    this.#encoder = encoder;
    encoder.stdin.on('error', () => {}); // EPIPE once it is stopped
    encoder.stderr?.on('data', (chunk) => this.eventBus?.log('ffmpeg', `Listen stream: ${String(chunk).trim().slice(0, 300)}`, 'warn'));
    encoder.on('error', (err) => this.eventBus?.log('ffmpeg', `Listen stream failed to start: ${err.message}`, 'error'));
    // An encoder that dies while people listen is replaced, so their streams carry on.
    encoder.on('close', () => {
      if (this.#encoder !== encoder) return; // stopped on purpose
      this.#stop();
      if (!this.#listeners.size) return;
      this.eventBus?.log('ffmpeg', 'The listen stream stopped; starting it again.', 'warn');
      setTimeout(() => this.#listeners.size && this.#start(), RESTART_MS).unref?.();
    });
    encoder.stdout.on('data', (mp3) => {
      this.#backlog.push(mp3);
      let size = this.#backlog.reduce((sum, c) => sum + c.length, 0);
      while (size - this.#backlog[0].length >= BACKLOG_BYTES) size -= this.#backlog.shift().length;
      for (const res of this.#listeners) {
        if (res.writableLength > MAX_BUFFERED_BYTES) res.destroy();
        else res.write(mp3);
      }
    });
    encoder.stdin.write(PREROLL);
    this.#lastAudio = Date.now();
    this.#timer = setInterval(() => {
      if (Date.now() - this.#lastAudio > this.idleMs) encoder.stdin.write(SILENCE);
    }, TICK_MS);
    this.#timer.unref?.();
  }

  #stop() {
    clearInterval(this.#timer);
    this.#timer = null;
    const encoder = this.#encoder;
    this.#encoder = null; // first, so its "close" reads as stopped on purpose
    encoder?.kill('SIGKILL');
    this.#backlog = [];
  }
}
