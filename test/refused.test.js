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
  const notices = [];
  eventBus.subscribe((event, payload) => event === 'notice' && notices.push(payload.text));
  const output = {
    live: true, onEnd() {}, playSpotify() {}, preload() {}, setVolume() {}, pause() {}, resume() {}, stop() {}, disconnect() {}, isAudible: () => true,
    async play(track) { played.push(track.id); if (!works(track)) throw new Error('YouTube kept refusing the download'); },
  };
  const ytDlp = new YtDlpAdapter(eventBus);
  engine = new AudioEngine({ eventBus, ytDlp, spotify: new SpotifyLive(eventBus), output });
  engine.joinVoice('#music');
  engine.queue = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, title: id, artist: 'x', duration: 200, elapsed: 0, requestedBy: 'Sam', streamInfo: {} }));
  return { eventBus, played, notices };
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

it('a single song that is gone is passed over, and people are told', async () => {
  const { notices } = await setup((t) => !'ac'.includes(t.id));
  engine.resume('Sam');
  await settled();
  assert.equal(engine.currentTrack.id, 'b');
  assert.deepEqual(notices, ['Could not play "a", so it was passed over: YouTube kept refusing the download.']);
  engine.skip('Sam');
  await settled();
  assert.equal(engine.currentTrack.id, 'd');
  assert.equal(waiting(), 'e');
});

it('songs that would not play stay gone after a stop, a clear or leaving', async () => {
  for (const end of ['stop', 'clearQueue', 'leaveVoice']) {
    await setup((t) => !'abx'.includes(t.id)); // two refusals, then "c" waits to be heard
    engine.queue = engine.queue.slice(0, 2);
    engine.resume('Sam');
    await settled();
    engine[end]();
    engine.joinVoice('#music');
    engine.queue = [{ ...engine.queue[0], id: 'x', title: 'x', duration: 200, elapsed: 0, requestedBy: 'Sam', streamInfo: {} }];
    engine.resume('Sam');
    await settled();
    assert.equal(waiting(), '', `${end}: "a" and "b" came back`);
    if (end !== 'leaveVoice') engine.destroy();
  }
});
