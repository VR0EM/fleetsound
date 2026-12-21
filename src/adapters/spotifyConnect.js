import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** go-librespot writes raw PCM in this format into the FIFO. */
export const PCM = { format: 's16le', rate: 44100, channels: 2 };

/** go-librespot's config.yml: pipe output, pairing-code login, API on loopback only. */
export function goLibrespotConfig({ deviceName, fifoPath, port }) {
  return [
    `device_name: ${JSON.stringify(deviceName)}`,
    'device_type: speaker',
    'audio_backend: pipe',
    `audio_output_pipe: ${JSON.stringify(fifoPath)}`,
    `audio_output_pipe_format: ${PCM.format}`,
    'bitrate: 320',
    'zeroconf_enabled: false',
    'credentials:',
    '  type: device_auth',
    'server:',
    '  enabled: true',
    '  address: 127.0.0.1',
    `  port: ${port}`,
    '',
  ].join('\n');
}

/** A go-librespot websocket "metadata" payload as a FleetSound track. */
export function trackFromMetadata(data) {
  return {
    id: data.uri,
    title: data.name,
    artist: (data.artist_names ?? []).join(', ') || 'Spotify',
    duration: Math.round((data.duration ?? 0) / 1000),
    elapsed: Math.round((data.position ?? 0) / 1000),
    thumbnail: data.album_cover_url || undefined,
    requestedBy: 'Spotify',
    origin: 'spotify_connect',
    streamInfo: {
      engine: 'go-librespot',
      bitrate: data.bitrate ? `${data.bitrate}kbps ${data.codec}` : data.codec || 'spotify',
      adFree: true,
      usedCookies: false,
    },
  };
}

/**
 * A real Spotify Connect speaker: go-librespot as a child process. It logs in with a
 * pairing code (spotify.com/pair), writes PCM into a FIFO and is controlled through its
 * REST API on 127.0.0.1, which also streams what happens on the device over a websocket.
 *
 * go-librespot writes the FIFO as fast as it is read, so its playback is paced by
 * whoever reads: the Discord player while Spotify owns the audio. With no reader
 * attached the FIFO is drained, because a blocked write would also block its controls.
 */
export class GoLibrespotConnect {
  available = true;
  live = true;
  connected = false;
  playing = false;
  currentTrack = null;
  pairing = null;

  #emit = () => {};
  #process = null;
  #socket = null;
  #sink = null;
  #ws = null;
  #timers = new Set(); // pending retries and the poll, cleared on shutdown
  #stopping = false;

  constructor({ eventBus, deviceName, dataDir, binary = 'go-librespot', port = 3678 }) {
    this.eventBus = eventBus;
    this.deviceName = deviceName;
    this.dataDir = dataDir;
    this.binary = binary;
    this.port = port;
    this.fifoPath = path.join(dataDir, 'audio.fifo');
  }

  onEvent(fn) {
    this.#emit = fn;
  }

  status() {
    return {
      deviceName: this.deviceName,
      available: this.available,
      connected: this.connected,
      playing: this.playing,
      currentTrack: this.currentTrack,
      jamActive: false,
      jamUrl: null,
      jamParticipants: [],
      pairing: this.pairing,
    };
  }

  // --- lifecycle ----------------------------------------------------------------

  async launch() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    if (!fs.existsSync(this.fifoPath)) await run('mkfifo', [this.fifoPath]);
    fs.writeFileSync(path.join(this.dataDir, 'config.yml'), goLibrespotConfig(this));

    // Read+write open: never blocks, never sees EOF when go-librespot closes its end.
    const fd = fs.openSync(this.fifoPath, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
    this.#socket = new net.Socket({ fd, readable: true, writable: false });
    this.#socket.on('error', (err) => this.eventBus.log('go-librespot', `Audio pipe error: ${err.message}`, 'error'));
    this.#socket.on('data', (chunk) => {
      if (this.#sink && !this.#sink.write(chunk)) {
        this.#socket.pause();
        this.#sink.once('drain', () => this.#socket?.resume());
      }
    });

    this.#spawn();
    this.#timers.add(setInterval(() => this.#poll(), 5000));
    this.#poll();
  }

  #spawn() {
    const child = spawn(this.binary, ['--config_dir', this.dataDir], { stdio: ['ignore', 'pipe', 'pipe'] });
    this.#process = child;
    const relay = (chunk) => {
      for (const line of String(chunk).split('\n')) {
        const level = line.match(/level=(\w+)/)?.[1];
        if (level === 'error' || level === 'warning' || level === 'fatal') {
          this.eventBus.log('go-librespot', line.replace(/^.*?msg=/, '').slice(0, 300), level === 'warning' ? 'warn' : 'error');
        }
      }
    };
    child.stdout.on('data', relay);
    child.stderr.on('data', relay);
    child.on('error', (err) => {
      this.available = false;
      this.eventBus.log('go-librespot', `Could not start go-librespot: ${err.message}. Spotify Connect is off.`, 'error');
    });
    child.on('exit', (code) => {
      if (this.#stopping || !this.available) return;
      this.eventBus.log('go-librespot', `go-librespot exited (${code}); restarting in 5 s.`, 'warn');
      this.#setDisconnected();
      this.#later(() => this.#spawn(), 5000);
    });
    this.#later(() => this.#openEvents(), 1000);
  }

  #openEvents() {
    if (this.#stopping || !this.available) return;
    // One socket at a time: after a restart both the old socket's retry and #spawn() land here.
    const previous = this.#ws;
    this.#ws = null;
    previous?.close();
    const ws = new WebSocket(`ws://127.0.0.1:${this.port}/events`);
    this.#ws = ws;
    ws.addEventListener('message', (message) => {
      try {
        const { type, data } = JSON.parse(message.data);
        this.#onDeviceEvent(type, data ?? {});
      } catch (err) {
        this.eventBus.log('go-librespot', `Unreadable event: ${err.message}`, 'warn');
      }
    });
    ws.addEventListener('close', () => {
      if (this.#ws === ws) this.#later(() => this.#openEvents(), 2000);
    });
    ws.addEventListener('error', () => {}); // "close" follows and retries
  }

  /** A retry that forgets itself once it ran, so hours of retrying keep nothing around. */
  #later(fn, ms) {
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      fn();
    }, ms);
    this.#timers.add(timer);
  }

  shutdown() {
    this.#stopping = true;
    this.#timers.forEach(clearTimeout);
    this.#timers.clear();
    this.#ws?.close();
    this.#ws = null;
    this.#socket?.destroy();
    this.#process?.kill();
  }

  // --- device state -------------------------------------------------------------

  #setDisconnected() {
    const wasActive = this.connected;
    this.connected = false;
    this.playing = false;
    this.currentTrack = null;
    if (wasActive) this.#emit({ type: 'stopped' });
  }

  /** Session and pairing state, polled until someone has logged in. */
  async #poll() {
    if (this.connected || !this.available) return;
    const pairing = await this.#get('/auth/code');
    const fresh = pairing ? { url: pairing.url, code: pairing.code } : null;
    if (JSON.stringify(fresh) !== JSON.stringify(this.pairing)) {
      this.pairing = fresh;
      // Not the link itself: the log is for everyone, and whoever opens it logs their account in.
      if (fresh) this.eventBus.log('spotify', 'Spotify Connect is not paired yet: an admin can pair it in the System tab.', 'warn');
      this.#emit({ type: 'status' });
    }
  }

  #onDeviceEvent(type, data) {
    switch (type) {
      case 'active':
        this.connected = true;
        this.pairing = null;
        this.#emit({ type: 'status' });
        break;
      case 'inactive':
        this.#setDisconnected();
        break;
      case 'metadata':
        this.currentTrack = trackFromMetadata(data);
        this.#emit({ type: 'track', track: this.currentTrack });
        break;
      case 'playing':
        this.connected = true;
        this.playing = true;
        this.#emit({ type: 'playing', track: this.currentTrack });
        break;
      case 'paused':
        this.playing = false;
        this.#emit({ type: 'paused' });
        break;
      case 'stopped':
        this.playing = false;
        this.#emit({ type: 'stopped' });
        break;
      case 'seek':
        if (this.currentTrack) this.currentTrack.elapsed = Math.round(data.position / 1000);
        this.#emit({ type: 'status' });
        break;
      case 'playback_error':
        this.eventBus.log('go-librespot', `Playback failed (${data.stage}): ${data.message}`, 'error');
        break;
      default:
        break;
    }
  }

  // --- audio --------------------------------------------------------------------

  /** Send the device's PCM to `writable` (ffmpeg's stdin), respecting its backpressure. */
  attachAudio(writable) {
    this.#sink = writable;
    // If ffmpeg dies, its stdin never drains: go back to draining, or go-librespot blocks.
    const lost = () => {
      if (this.#sink === writable) this.detachAudio();
    };
    writable.once('close', lost);
    writable.once('error', lost);
    this.#socket?.resume();
  }

  detachAudio() {
    this.#sink = null;
    this.#socket?.resume(); // drain again
  }

  // --- commands (fire and forget; the device answers with events) ----------------
  // The device is logged in to the owner's Spotify account. Anyone can use FleetSound,
  // so FleetSound never starts, resumes, skips or seeks it: that stays in the Spotify app
  // (the owner, or friends the owner lets into a Jam). It only ever pauses or stops it.

  async #get(route) {
    try {
      const res = await fetch(`http://127.0.0.1:${this.port}${route}`, { signal: AbortSignal.timeout(3000) });
      return res.status === 200 ? await res.json() : null;
    } catch {
      return null;
    }
  }

  #post(route, body) {
    fetch(`http://127.0.0.1:${this.port}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(5000),
    }).catch((err) => this.eventBus.log('go-librespot', `${route} failed: ${err.message}`, 'error'));
    return { ok: true };
  }

  #appOnly() {
    if (!this.available) return { ok: false, reason: 'Spotify Connect is not running (see the engine log).' };
    if (this.pairing) return { ok: false, reason: 'Spotify Connect is not paired yet: an admin can pair it in the System tab.' };
    return { ok: false, reason: `Spotify is controlled from the Spotify app: pick "${this.deviceName}" under "Connect to a device" there.` };
  }

  play() {
    return this.#appOnly();
  }

  next() {
    return this.#appOnly();
  }

  previous() {
    return this.#appOnly();
  }

  seek() {
    return this.#appOnly();
  }

  pause() {
    return this.connected ? this.#post('/player/pause') : { ok: true };
  }

  disconnect() {
    return this.connected ? this.#post('/player/stop') : { ok: true };
  }

  toggleJam() {
    return { ok: false, reason: `Start a Jam in the Spotify app while it plays on "${this.deviceName}".` };
  }
}
