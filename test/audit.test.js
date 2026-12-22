// Regression tests for issues found in code review.
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import net from 'node:net';

import { EventBus } from '../src/core/eventBus.js';
import { AudioEngine } from '../src/core/audioEngine.js';
import { YtDlpAdapter } from '../src/adapters/ytDlpAdapter.js';
import { SpotifyLive } from '../src/adapters/spotifyLive.js';
import { YtDlpLive } from '../src/adapters/ytDlpLive.js';
import { Download, MAX_DOWNLOAD_BYTES } from '../src/adapters/download.js';
import { bufferReady } from '../src/adapters/voiceOutput.js';
import { DiscordAdapter } from '../src/adapters/discordAdapter.js';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function liveOutput() {
  const calls = [];
  return {
    calls, live: true, onEnd() {}, async play(t) { calls.push(['play', t.title]); },
    preload() {}, setVolume() {}, pause() {}, resume() {}, stop() {}, disconnect() {}, isAudible: () => true,
  };
}
describe('Engine: no queue loss', () => {
  let engine;
  afterEach(() => engine?.destroy());

  function setup() {
    const eventBus = new EventBus();
    engine = new AudioEngine({ eventBus, ytDlp: new YtDlpAdapter(eventBus), spotify: new SpotifyLive(eventBus), output: liveOutput(), config: {} });
  }

  it('refuses play, skip and previous outside a voice channel instead of draining the queue', async () => {
    setup();
    engine.joinVoice('#music');
    await engine.enqueue('lofi', 'Sam');
    await engine.enqueue('synthwave', 'Sam');
    engine.leaveVoice(); // the interrupted track goes back to the front
    assert.equal(engine.queue.length, 2);
    for (const result of [engine.resume('Sam'), engine.togglePause('Sam'), engine.skip('Sam'), engine.previous('Sam')]) {
      assert.equal(result.ok, false);
      assert.match(result.reason, /not in a voice channel/);
    }
    assert.equal(engine.queue.length, 2, 'nothing was skipped away');
  });

  it('does not repeat a track that "ended" right away (a failed stream)', async () => {
    const eventBus = new EventBus();
    let end;
    const output = { ...liveOutput(), onEnd(fn) { end = fn; } };
    engine = new AudioEngine({ eventBus, ytDlp: new YtDlpAdapter(eventBus), spotify: new SpotifyLive(eventBus), output, config: {} });
    engine.joinVoice('#music');
    await engine.enqueue('lofi', 'Sam');
    await engine.enqueue('synthwave', 'Sam');
    engine.setLoop('track');
    end(); // elapsed is 0: a failure, not a finished song
    assert.equal(engine.currentTrack.title, 'Midnight Overpass');
  });

  it('keeps at most 100 tracks of history', async () => {
    const eventBus = new EventBus();
    engine = new AudioEngine({ eventBus, ytDlp: new YtDlpAdapter(eventBus), spotify: new SpotifyLive(eventBus), output: liveOutput(), config: {} });
    engine.joinVoice('#music');
    for (let i = 0; i < 105; i++) {
      await engine.enqueue('lofi', 'Sam');
      engine.skip('Sam');
    }
    assert.equal(engine.getState().historyCount, 100);
  });
});

describe('Streams and downloads', () => {
  it('stops buffering at once when a play is superseded', async () => {
    const controller = new AbortController();
    const t = Date.now();
    setTimeout(() => controller.abort(), 50);
    await bufferReady(new PassThrough(), 1000, 10_000, controller.signal);
    assert.ok(Date.now() - t < 500);
  });

  it('caps a download and stops its source', async () => {
    const stdout = new PassThrough();
    let killed = false;
    const download = new Download({ stdout, kill() { killed = true; } });
    stdout.write(Buffer.alloc(MAX_DOWNLOAD_BYTES + 1));
    await sleep(10);
    assert.equal(killed, true);
    assert.equal(download.ended, true);
  });

  it('ends the stream when yt-dlp cannot even start', async () => {
    const source = new YtDlpLive(new EventBus(), '/nonexistent/cookies.txt', '/nonexistent/yt-dlp').stream({ title: 'x', sourceUrl: 'ytsearch5:x' }, 1);
    let ended = false;
    source.stdout.on('end', () => (ended = true)).resume();
    await sleep(300);
    assert.equal(ended, true);
  });

  it('survives a cookies.txt that disappears', () => {
    const yt = new YtDlpLive(new EventBus(), path.join(os.tmpdir(), `missing-${Date.now()}.txt`));
    assert.equal(yt.getStatus().cookieStatus, 'none');
  });
});

describe('Discord text safety', () => {
  it('escapes markdown in titles so they cannot become links', async () => {
    const eventBus = new EventBus();
    const engine = new AudioEngine({ eventBus, ytDlp: new YtDlpAdapter(eventBus), spotify: new SpotifyLive(eventBus), config: {} });
    const discord = new DiscordAdapter({ engine, eventBus });
    await engine.enqueue('lofi', 'Sam');
    engine.currentTrack.title = '[click](https://evil.example)';
    const card = discord.nowPlayingCard();
    assert.doesNotMatch(card.description, /(?<!\\)\[click\]\(/);
    engine.destroy();
  });
});

describe('HTTP hardening', () => {
  async function start(env = {}) {
    const app = await createApp({ ...loadConfig(env), seedSamples: false });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    return { app, port: app.server.address().port };
  }
  const raw = (port, request) =>
    new Promise((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => socket.end(request));
      let data = '';
      socket.on('data', (c) => (data += c)).on('close', () => resolve(data)).on('error', () => resolve(data));
    });

  it('answers an unparsable request target with 400 instead of crashing', async () => {
    const { app, port } = await start();
    const reply = await raw(port, 'GET http://[ HTTP/1.1\r\nHost: x\r\n\r\n');
    assert.match(reply, /^HTTP\/1\.1 400/);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 200, 'still alive');
    await app.close();
  });

  it('treats a mangled token cookie as no cookie, and never redirects off-site', async () => {
    const { app, port } = await start({ ACCESS_TOKEN: 's3cret' });
    assert.equal((await fetch(`http://127.0.0.1:${port}/`, { headers: { cookie: 'fleetsound_token=%E0%A4%A' } })).status, 401);
    const login = await raw(port, 'GET /\\evil.example/?token=s3cret HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    assert.match(login, /\r\nLocation: \/\r\n/);
    await app.close();
  });

  it('sends security headers with the page and the API', async () => {
    const { app, port } = await start();
    const page = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    await app.close();
  });
});
