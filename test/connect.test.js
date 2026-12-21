import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { EventBus } from '../src/core/eventBus.js';
import { AudioEngine } from '../src/core/audioEngine.js';
import { YtDlpAdapter } from '../src/adapters/ytDlpAdapter.js';
import { SpotifyLive } from '../src/adapters/spotifyLive.js';
import { YtDlpLive, isYouTubePlaylist } from '../src/adapters/ytDlpLive.js';
import { GoLibrespotConnect, goLibrespotConfig, trackFromMetadata } from '../src/adapters/spotifyConnect.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fleetsound-'));

/** A Connect device we drive by hand, the way people drive one from the Spotify app. */
function fakeConnect() {
  const calls = [];
  const device = {
    calls,
    available: true,
    connected: true,
    emit: null,
    onEvent(fn) { this.emit = fn; },
    status: () => ({ deviceName: 'FleetSound', available: true, connected: true, playing: false, currentTrack: null, pairing: null }),
  };
  for (const name of ['play', 'pause', 'next', 'previous', 'seek', 'disconnect', 'toggleJam']) {
    device[name] = (...args) => { calls.push([name, ...args]); return { ok: true }; };
  }
  return device;
}

function fakeOutput() {
  const calls = [];
  return {
    calls,
    live: true,
    onEnd() {},
    async play(track) { calls.push(['play', track.title]); },
    playSpotify(connect, opts) { calls.push(['playSpotify', opts.volume]); },
    preload() {},
    setVolume(volume) { calls.push(['setVolume', volume]); },
    pause() { calls.push(['pause']); },
    resume() { calls.push(['resume']); },
    stop() { calls.push(['stop']); },
    disconnect() { calls.push(['disconnect']); },
    isAudible: () => true,
  };
}

const song = (title) => ({ id: title, title, artist: 'Artist', duration: 200, elapsed: 0, requestedBy: 'Spotify', origin: 'spotify_connect', streamInfo: {} });

describe('AudioEngine with a live Spotify Connect device', () => {
  let engine;
  afterEach(() => engine?.destroy());

  function setup(handoverPolicy = 'queue_priority') {
    const eventBus = new EventBus();
    const connect = fakeConnect();
    const output = fakeOutput();
    engine = new AudioEngine({
      eventBus,
      ytDlp: new YtDlpAdapter(eventBus),
      spotify: new SpotifyLive(eventBus, connect),
      output,
      config: { handoverPolicy, defaultVolume: 70 },
    });
    engine.joinVoice('#music');
    return { connect, output, eventBus };
  }

  it('takes over when someone presses play in the Spotify app, keeping the queue track', async () => {
    const { connect, output } = setup();
    await engine.enqueue('lofi', 'Sam');
    connect.emit({ type: 'playing', track: song('Midnight City') });

    const state = engine.getState();
    assert.equal(state.activeSource, 'SPOTIFY_CONNECT');
    assert.equal(state.currentTrack.title, 'Midnight City');
    assert.equal(state.queue[0].title, 'Rain on the Window');
    assert.deepEqual(output.calls.find((c) => c[0] === 'playSpotify'), ['playSpotify', 70]);
  });

  it('shows the track before playback starts and follows track changes', () => {
    const { connect } = setup();
    connect.emit({ type: 'playing', track: null });
    assert.equal(engine.getState().currentTrack, null);
    connect.emit({ type: 'track', track: song('Resonance') });
    assert.equal(engine.getState().currentTrack.title, 'Resonance');
  });

  it('pauses the device, not the Discord player, and resumes through the device', () => {
    const { connect } = setup();
    connect.emit({ type: 'playing', track: song('A') });
    engine.pause('Sam');
    engine.resume('Sam');
    engine.skip('Sam');
    engine.seek(42);
    assert.deepEqual(connect.calls, [['pause'], ['play'], ['next'], ['seek', 42]]);
  });

  it('says a skip is pending instead of naming the old track', () => {
    const { connect } = setup();
    connect.emit({ type: 'playing', track: song('A') });
    assert.deepEqual(engine.skip('Sam'), { ok: true, currentTrack: null, pending: true });
  });

  it('queue_priority: /play pauses Spotify and the queue takes over', async () => {
    const { connect } = setup('queue_priority');
    connect.emit({ type: 'playing', track: song('A') });
    await engine.enqueue('lofi', 'Sam');
    assert.deepEqual(connect.calls, [['pause']]);
    assert.equal(engine.getState().activeSource, 'QUEUE');
    connect.emit({ type: 'paused' }); // arrives late: must not touch the queue
    assert.equal(engine.getState().isPlaying, true);
  });

  it('strict_lock: Spotify starting during the queue is paused again', async () => {
    const { connect } = setup('strict_lock');
    await engine.enqueue('lofi', 'Sam');
    connect.emit({ type: 'playing', track: song('A') });
    assert.equal(engine.getState().activeSource, 'QUEUE');
    assert.deepEqual(connect.calls, [['pause']]);
  });

  it('pauses Spotify when FleetSound is not in a voice channel', () => {
    const { connect } = setup();
    engine.leaveVoice();
    connect.emit({ type: 'playing', track: song('A') });
    assert.equal(engine.getState().activeSource, 'IDLE');
    assert.deepEqual(connect.calls.at(-1), ['pause']);
  });

  it('resumes the waiting queue when the Spotify session ends', async () => {
    const { connect, output } = setup();
    await engine.enqueue('lofi', 'Sam');
    connect.emit({ type: 'playing', track: song('A') });
    connect.emit({ type: 'stopped' });
    assert.equal(engine.getState().activeSource, 'QUEUE');
    assert.deepEqual(output.calls.at(-1), ['play', 'Rain on the Window']);
  });

  it('never lets FleetSound start or skip the owner\'s Spotify; only pause it', async () => {
    const { connect } = setup();
    const refuse = (name) => () => { connect.calls.push([name]); return { ok: false, reason: 'Spotify is controlled from the Spotify app.' }; };
    connect.play = refuse('play');
    connect.next = refuse('next');
    connect.seek = refuse('seek');
    const { DiscordAdapter } = await import('../src/adapters/discordAdapter.js');
    const discord = new DiscordAdapter({ engine, eventBus: new EventBus() });

    connect.emit({ type: 'playing', track: song('A') });
    assert.equal((await discord.handleCommand('Sam', '/skip')).reply, 'Spotify is controlled from the Spotify app.');
    assert.equal(engine.seek(30).ok, false);
    assert.equal(engine.getState().currentTrack.elapsed, 0, 'a refused seek changes nothing');

    assert.equal((await discord.handleCommand('Sam', '/pause')).reply, 'Paused by Sam.');
    connect.emit({ type: 'paused' });
    assert.equal((await discord.handleCommand('Sam', '/resume')).reply, 'Spotify is controlled from the Spotify app.');
    assert.equal(engine.getState().isPlaying, false);
  });

  it('changes the Spotify volume without restarting the stream', () => {
    const { connect, output } = setup();
    connect.emit({ type: 'playing', track: song('A') });
    engine.setVolume(40);
    assert.deepEqual(output.calls.at(-1), ['setVolume', 40]);
    assert.equal(output.calls.filter((c) => c[0] === 'playSpotify').length, 1);
  });
});

describe('go-librespot integration helpers', () => {
  it('writes a config with pipe output, pairing-code login and a loopback-only API', () => {
    const yml = goLibrespotConfig({ deviceName: 'Fleet "Sound"', fifoPath: '/data/spotify/audio.fifo', port: 3678 });
    assert.match(yml, /^device_name: "Fleet \\"Sound\\""$/m);
    assert.match(yml, /^audio_backend: pipe$/m);
    assert.match(yml, /^ {2}type: device_auth$/m);
    assert.match(yml, /^ {2}address: 127\.0\.0\.1$/m);
    assert.match(yml, /^zeroconf_enabled: false$/m);
  });

  it('maps device metadata to a track', () => {
    const track = trackFromMetadata({ uri: 'spotify:track:1', name: 'Afterglow', artist_names: ['Neon Harbor'], duration: 345000, position: 12400, bitrate: 320, codec: 'vorbis' });
    assert.deepEqual(
      { title: track.title, artist: track.artist, duration: track.duration, elapsed: track.elapsed, bitrate: track.streamInfo.bitrate },
      { title: 'Afterglow', artist: 'Neon Harbor', duration: 345, elapsed: 12, bitrate: '320kbps vorbis' }
    );
  });

  it('passes FIFO audio on with backpressure, and drains it when nothing is attached', async () => {
    const dataDir = tmpDir();
    // `true` stands in for go-librespot: it exits at once, the FIFO side is what we test.
    const connect = new GoLibrespotConnect({ eventBus: new EventBus(), deviceName: 'x', dataDir, binary: 'true', port: 1 });
    await connect.launch();
    try {
      const writer = fs.openSync(connect.fifoPath, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
      const sink = new PassThrough();
      let received = 0;
      sink.on('data', (c) => (received += c.length));
      connect.attachAudio(sink);
      fs.writeSync(writer, Buffer.alloc(4096, 1));
      await sleep(100);
      assert.equal(received, 4096);

      connect.detachAudio();
      // 256 KB, far more than a pipe buffer (8 KB on macOS, 64 KB on Linux): only fits if drained.
      for (let i = 0; i < 64; i++) {
        fs.writeSync(writer, Buffer.alloc(4096));
        await sleep(2);
      }
      await sleep(100);
      assert.equal(received, 4096);
      fs.closeSync(writer);
    } finally {
      connect.shutdown();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('leaves starting, skipping and seeking to the Spotify app, even mid-session', () => {
    const connect = new GoLibrespotConnect({ eventBus: new EventBus(), deviceName: 'FleetSound', dataDir: tmpDir() });
    connect.connected = true; // the owner is playing on it
    for (const command of ['play', 'next', 'previous', 'seek']) {
      assert.match(connect[command](10).reason, /controlled from the Spotify app/, command);
    }
    connect.pairing = { url: 'https://spotify.com/pair?code=AB12', code: 'AB12' };
    // Not the link itself: whoever opens it logs their account in, so only admins see it.
    assert.match(connect.play().reason, /not paired yet/);
    assert.doesNotMatch(connect.play().reason, /AB12/);
    assert.equal(connect.toggleJam().ok, false);
  });
});

describe('yt-dlp streaming', () => {
  it('recognizes playlist pages but keeps a video inside a playlist a single video', () => {
    assert.equal(isYouTubePlaylist('https://www.youtube.com/playlist?list=PL123'), true);
    assert.equal(isYouTubePlaylist('https://www.youtube.com/watch?v=abc&list=PL123'), false);
    assert.equal(isYouTubePlaylist('https://example.com/playlist?list=PL123'), false);
  });

  it('retries a download that YouTube refuses before any audio arrives', async () => {
    const dir = tmpDir();
    const counter = path.join(dir, 'runs');
    const fake = path.join(dir, 'yt-dlp');
    // Fails with a 403 on the first run, then streams "audio".
    fs.writeFileSync(fake, `#!/bin/sh\necho x >> "${counter}"\nif [ "$(wc -l < "${counter}")" -lt 2 ]; then echo "ERROR: HTTP Error 403: Forbidden" >&2; exit 1; fi\nprintf audio\n`, { mode: 0o755 });

    const eventBus = new EventBus();
    const source = new YtDlpLive(eventBus, path.join(dir, 'no-cookies.txt'), fake).stream({ title: 'Song', sourceUrl: 'ytsearch1:song' });
    let out = '';
    for await (const chunk of source.stdout) out += chunk;

    assert.equal(out, 'audio');
    assert.equal(fs.readFileSync(counter, 'utf8').trim().split('\n').length, 2);
    assert.match(eventBus.logs.find((l) => l.level === 'warn').message, /403.*retrying "Song"/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
