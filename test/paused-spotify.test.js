import { afterEach, it } from 'node:test';
import assert from 'node:assert/strict';

import { EventBus } from '../src/core/eventBus.js';
import { AudioEngine } from '../src/core/audioEngine.js';
import { YtDlpAdapter } from '../src/adapters/ytDlpAdapter.js';
import { SpotifyLive } from '../src/adapters/spotifyLive.js';

let engine;
afterEach(() => engine.destroy());

/** A queue interrupted by Spotify, which was then paused in its own app. */
async function setup(handoverPolicy = 'queue_priority') {
  const eventBus = new EventBus();
  const appOnly = () => ({ ok: false, reason: 'Spotify is controlled from the Spotify app.' }); // as the real device answers
  const connect = { available: true, onEvent(fn) { this.emit = fn; }, status: () => ({ connected: true }), play: appOnly, next: appOnly, pause: () => ({ ok: true }) };
  const output = { live: true, onEnd() {}, async play() {}, playSpotify() {}, preload() {}, setVolume() {}, pause() {}, resume() {}, stop() {}, disconnect() {}, isAudible: () => true };
  engine = new AudioEngine({ eventBus, ytDlp: new YtDlpAdapter(eventBus), spotify: new SpotifyLive(eventBus, connect), output, config: { handoverPolicy: 'queue_priority' } });
  engine.joinVoice('#music');
  await engine.enqueue('lofi', 'Sam');
  const waiting = engine.currentTrack.title;
  connect.emit({ type: 'playing', track: { id: 's', title: 'Golden', artist: 'A', duration: 200, elapsed: 0, streamInfo: {} } });
  engine.handoverPolicy = handoverPolicy;
  return { connect, waiting };
}

for (const action of ['resume', 'togglePause', 'skip']) {
  it(`${action} starts the waiting queue when Spotify is paused`, async () => {
    const { connect, waiting } = await setup();
    assert.equal(engine.skip('Sam').ok, false, 'never over Spotify while it plays');
    connect.emit({ type: 'paused' });
    assert.equal(engine[action]('Sam').ok, true);
    assert.equal(engine.activeSource, 'QUEUE');
    assert.equal(engine.currentTrack.title, waiting);
    assert.equal(engine.isPlaying, true);
  });
}

it('not under strict_lock, and not with an empty queue', async () => {
  const { connect } = await setup('strict_lock');
  connect.emit({ type: 'paused' });
  assert.equal(engine.resume('Sam').ok, false);
  engine.handoverPolicy = 'queue_priority';
  engine.clearQueue();
  assert.match(engine.resume('Sam').reason, /Spotify app/);
  assert.equal(engine.activeSource, 'SPOTIFY_CONNECT');
});
