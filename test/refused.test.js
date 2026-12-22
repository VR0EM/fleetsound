import { afterEach, it } from 'node:test';
import assert from 'node:assert/strict';

import { EventBus } from '../src/core/eventBus.js';
import { AudioEngine } from '../src/core/audioEngine.js';
import { YtDlpAdapter } from '../src/adapters/ytDlpAdapter.js';
import { SpotifyLive } from '../src/adapters/spotifyLive.js';

let engine;
afterEach(() => engine.destroy());
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

async function setup(works) {
  const eventBus = new EventBus();
  const played = [];
  const output = {
    live: true, onEnd() {}, playSpotify() {}, preload() {}, setVolume() {}, pause() {}, resume() {}, stop() {}, disconnect() {}, isAudible: () => true,
    async play(track) { played.push(track.id); if (!works(track)) throw new Error('YouTube kept refusing the download'); },
  };
  const ytDlp = new YtDlpAdapter(eventBus);
  engine = new AudioEngine({ eventBus, ytDlp, spotify: new SpotifyLive(eventBus), output });
  engine.joinVoice('#music');
  engine.queue = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, title: id, artist: 'x', duration: 200, elapsed: 0, requestedBy: 'Sam', streamInfo: {} }));
  return { eventBus, played };
}
const waiting = () => engine.queue.map((t) => t.id).join('');

it('three refusals in a row stop the music with the queue whole, and play tries again', async () => {
  let up = false;
  const { eventBus, played } = await setup(() => up);
  engine.resume('Sam');
  await settled();
  assert.equal(played.join(''), 'abc');
  assert.equal(engine.activeSource, 'IDLE');
  assert.equal(waiting(), 'abcde');
  assert.match(eventBus.logs.find((l) => l.level === 'error').message, /queue is kept/);

  up = true;
  engine.resume('Sam');
  await settled();
  assert.equal(engine.currentTrack.id, 'a');
  assert.equal(waiting(), 'bcde');
});

it('a single song that is gone is passed over', async () => {
  await setup((t) => !'ac'.includes(t.id));
  engine.resume('Sam');
  await settled();
  assert.equal(engine.currentTrack.id, 'b');
  engine.skip('Sam');
  await settled();
  assert.equal(engine.currentTrack.id, 'd');
  assert.equal(waiting(), 'e');
});
