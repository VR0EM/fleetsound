import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';

import { EventBus } from '../src/core/eventBus.js';
import { YtDlpAdapter } from '../src/adapters/ytDlpAdapter.js';
import { SpotifyAdapter } from '../src/adapters/spotifyAdapter.js';
import { AudioEngine, fairIndex, MAX_QUEUE } from '../src/core/audioEngine.js';

function engine() {
  const eventBus = new EventBus();
  const e = new AudioEngine({ eventBus, ytDlp: new YtDlpAdapter(eventBus), spotify: new SpotifyAdapter(eventBus) });
  test.after(() => e.destroy());
  return e;
}

const by = (...names) => names.map((requestedBy, i) => ({ id: String(i), requestedBy }));
const who = (queue) => queue.map((t) => t.requestedBy).join(' ');

test('a fair queue takes turns: everyone\'s first song before anyone\'s second', () => {
  assert.equal(fairIndex(by('A', 'A', 'A'), 'B'), 1);
  assert.equal(fairIndex(by('A', 'B', 'A', 'A'), 'B'), 3);
  assert.equal(fairIndex(by('A', 'B', 'A', 'B', 'A'), 'C'), 2);
  // The song playing now counts as its requester's first.
  assert.equal(fairIndex(by('A'), 'B', { requestedBy: 'A' }), 0);
  assert.equal(fairIndex([], 'B'), 0);
});

test('with taking turns on, a playlist dump does not lock everyone else out', async () => {
  const e = engine();
  e.setFairQueue(true);
  await e.enqueue('lofi', 'Sam'); // plays now
  for (const q of ['house', 'synthwave', 'ambient']) await e.enqueue(q, 'Sam');
  await e.enqueue('tavern', 'Alex');
  await e.enqueue('indie', 'Alex');
  assert.equal(who(e.queue), 'Alex Sam Alex Sam Sam');
  assert.equal(e.persistent().fairQueue, true);
});

test('moves a song to any place in the queue', async () => {
  const e = engine();
  for (const q of ['lofi', 'house', 'synthwave', 'ambient']) await e.enqueue(q, 'Sam');
  const titles = () => e.queue.map((t) => t.title);
  const [first, , third] = e.queue;
  assert.equal(e.moveInQueue(third.id, 0).ok, true);
  assert.deepEqual(titles(), ['Pines at Dawn', 'Golden Hour', 'Midnight Overpass']);
  e.moveInQueue(first.id, 99);
  assert.deepEqual(titles(), ['Pines at Dawn', 'Midnight Overpass', 'Golden Hour']);
  assert.equal(e.moveInQueue('nope', 0).ok, false);
});

test('autoplay keeps going with an unplayed related song, after what people asked for', async () => {
  const e = engine();
  e.setAutoplay(true);
  await e.enqueue('lofi', 'Sam');
  await wait(1200); // the engine's one-second tick looks for a follow-up
  assert.equal(e.queue.length, 1);
  const [pick] = e.queue;
  assert.equal(pick.requestedBy, 'Autoplay');
  assert.notEqual(pick.title, 'Rain on the Window');

  await e.enqueue('tavern', 'Alex');
  assert.equal(who(e.queue), 'Alex Autoplay', 'people go before autoplay');

  e.setAutoplay(false);
  assert.equal(who(e.queue), 'Alex', 'turning it off drops its picks');
});

test('autoplay skips other uploads, covers and remixes of what just played', async () => {
  const e = engine();
  const song = (title, artist) => ({ id: title, title, artist, duration: 200, elapsed: 0, requestedBy: 'x', streamInfo: { bitrate: '' } });
  e.ytDlp.related = async () => [
    song('Golden Brown - The Stranglers (lyrics)', 'air lyrics'),
    song('Golden Brown X Love Story (slowed) Remix', 'FantasyCore'),
    song('The Stranglers - Always the Sun', 'The Stranglers'),
    song('The Doors - People Are Strange (Official Audio)', 'The Doors'),
  ];
  e.setAutoplay(true);
  e.joinVoice();
  e.queue.push({ ...song('The Stranglers - Golden Brown', 'stranglersofficial'), sourceUrl: 'https://www.youtube.com/watch?v=x' });
  e.skip();
  await wait(1200);
  assert.equal(e.queue[0]?.title, 'The Doors - People Are Strange (Official Audio)', 'another artist first');
});

test('a full queue takes no more, and says how much room there is', async () => {
  const engine = new AudioEngine({ eventBus: new EventBus(), ytDlp: new YtDlpAdapter(new EventBus()), spotify: new SpotifyAdapter(new EventBus()), config: { mode: 'simulation', autoDisconnectSeconds: 60 } });
  try {
    const songs = (n) => Array.from({ length: n }, (_, i) => ({ title: `Song ${i}`, artist: 'x', duration: 100 }));
    engine.enqueueSaved(songs(100), 'Sam'); // one of them plays
    engine.enqueueSaved(songs(100), 'Sam');
    engine.enqueueSaved(songs(90), 'Sam');
    assert.throws(() => engine.enqueueSaved(songs(20), 'Sam'), /room for 11 more/);
    engine.enqueueSaved(songs(11), 'Sam');
    assert.equal(engine.queue.length, MAX_QUEUE);
    await assert.rejects(engine.enqueue('lofi', 'Sam'), /queue is full/);
    engine.skip('Sam');
    await engine.enqueue('lofi', 'Sam');
  } finally {
    engine.destroy();
  }
});

test('knows what the voice channel is set to, for the tip in the settings', () => {
  const engine = new AudioEngine({ eventBus: new EventBus(), ytDlp: new YtDlpAdapter(new EventBus()), spotify: new SpotifyAdapter(new EventBus()), config: { mode: 'simulation', autoDisconnectSeconds: 60 } });
  engine.setBitrate(64_000, 96_000);
  const { bitrate, maxBitrate } = engine.getState().voiceChannel;
  assert.deepEqual([bitrate, maxBitrate], [64_000, 96_000]);
  engine.destroy();
});
