import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { loadConfig } from '../src/config.js';
import { EventBus } from '../src/core/eventBus.js';
import { YtDlpAdapter } from '../src/adapters/ytDlpAdapter.js';
import { SpotifyAdapter } from '../src/adapters/spotifyAdapter.js';
import { AudioEngine } from '../src/core/audioEngine.js';
import { DiscordAdapter } from '../src/adapters/discordAdapter.js';

function createFixture(overrides = {}) {
  const eventBus = new EventBus();
  const ytDlp = new YtDlpAdapter(eventBus);
  const spotify = new SpotifyAdapter(eventBus);
  const engine = new AudioEngine({
    eventBus,
    ytDlp,
    spotify,
    config: { autoDisconnectSeconds: 10, ...overrides },
  });
  const discord = new DiscordAdapter({ engine, eventBus });
  return { eventBus, ytDlp, spotify, engine, discord };
}

describe('FleetSound Config', async () => {
  it('applies safe defaults and validates invalid values', async () => {
    const cfg = loadConfig({
      PORT: 'not-a-port',
      DEFAULT_VOLUME: '250',
    });
    assert.equal(cfg.port, 3080);
    assert.equal(cfg.defaultVolume, 100);
    assert.equal(cfg.mode, 'simulation');
  });
});

describe('FleetSound AudioEngine & Adapters', async () => {
  let activeEngine = null;

  afterEach(() => {
    activeEngine?.destroy();
    activeEngine = null;
  });

  it('matches Spotify playlist links via public metadata', async () => {
    const { engine, discord } = createFixture();
    activeEngine = engine;

    const res = await discord.handleCommand('Alex', '/play https://open.spotify.com/playlist/chill');
    const state = engine.getState();

    assert.equal(res.ok, true);
    assert.equal(state.activeSource, 'QUEUE');
    assert.equal(state.currentTrack.origin, 'spotify_matched');
    assert.equal(state.queue.length, 2);
  });

  it('hot-reloads YouTube cookie status and adjusts bitrate metadata', async () => {
    const { engine, ytDlp } = createFixture();
    activeEngine = engine;

    ytDlp.setCookieStatus('none');
    const pub = await engine.enqueue('lofi', 'Alex');
    assert.match(pub.added[0].streamInfo.bitrate, /128kbps/);
    assert.equal(pub.added[0].streamInfo.adFree, true);

    ytDlp.setCookieStatus('valid_premium');
    const prem = await engine.enqueue('synthwave', 'Alex');
    assert.match(prem.added[0].streamInfo.bitrate, /256kbps/);
    assert.equal(prem.added[0].streamInfo.usedCookies, true);
  });

  it('starts and cancels auto-disconnect countdown when voice listeners change', async () => {
    const { engine } = createFixture({ autoDisconnectSeconds: 20 });
    activeEngine = engine;

    engine.setVoiceListeners([]);
    assert.equal(engine.getState().autoDisconnectCountdown, 20);

    engine.setVoiceListeners(['Alex']);
    assert.equal(engine.getState().autoDisconnectCountdown, null);
  });

  it('seeks safely within current track bounds', async () => {
    const { engine } = createFixture();
    activeEngine = engine;

    assert.equal(engine.seek(30).ok, false);
    await engine.enqueue('lofi chill beats', 'Alex');
    const res = engine.seek(45, 'Web UI');
    assert.equal(res.ok, true);
    assert.equal(engine.getState().currentTrack.elapsed, 45);
  });

  it('treats /pause and /resume as explicit, idempotent commands', async () => {
    const { engine, discord } = createFixture();
    activeEngine = engine;
    await engine.enqueue('lofi', 'Alex');

    assert.equal((await discord.handleCommand('Sam', '/resume')).reply, 'Already playing.');
    assert.equal(engine.isPlaying, true);
    assert.match((await discord.handleCommand('Sam', '/pause')).reply, /^Paused/);
    assert.equal((await discord.handleCommand('Sam', '/pause')).reply, 'Already paused.');
    assert.equal(engine.isPlaying, false);
    assert.match((await discord.handleCommand('Sam', '/resume')).reply, /^Resumed/);
  });

  it('keeps the interrupted track when leaving voice and resumes it on the next /play', async () => {
    const { engine } = createFixture();
    activeEngine = engine;
    await engine.enqueue('lofi', 'Alex');
    const interrupted = engine.getState().currentTrack.id;

    engine.leaveVoice();
    assert.equal(engine.getState().currentTrack, null);
    await engine.enqueue('synthwave', 'Sam');
    assert.equal(engine.getState().currentTrack.id, interrupted);
  });

  it('returns a detached state copy', async () => {
    const { engine } = createFixture();
    activeEngine = engine;
    await engine.enqueue('lofi', 'Alex');

    engine.getState().queue.push({ id: 'intruder' });
    engine.getState().currentTrack.title = 'changed';
    assert.equal(engine.getState().queue.length, 0);
    assert.notEqual(engine.getState().currentTrack.title, 'changed');
  });

  it('expands Spotify album links like playlists', async () => {
    const { engine } = createFixture();
    activeEngine = engine;
    const res = await engine.enqueue('https://open.spotify.com/album/xyz', 'Alex');
    assert.equal(res.added.length, 3);
  });
});
