import { afterEach, beforeEach, it, mock } from 'node:test';
import assert from 'node:assert/strict';

import { EventBus } from '../src/core/eventBus.js';
import { AUTOPLAY, AudioEngine } from '../src/core/audioEngine.js';
import { SpotifyLive } from '../src/adapters/spotifyLive.js';

let engine;
beforeEach(() => mock.timers.enable({ apis: ['setInterval', 'Date'] }));
afterEach(() => {
  engine.destroy();
  mock.timers.reset();
});

const settled = () => new Promise((resolve) => setImmediate(resolve));
/** Lets `seconds` of the engine's clock pass. */
async function pass(seconds) {
  for (let i = 0; i < seconds; i += 1) {
    mock.timers.tick(1000);
    await settled();
  }
}

let made = 0;
const song = (title, requestedBy = 'Sam') => {
  made += 1;
  return { id: `t${made}`, title, artist: `artist ${title}`, duration: 200, elapsed: 0, requestedBy, sourceUrl: `https://y/${title}`, streamInfo: {} };
};

function setup({ related, refuse = () => false }) {
  const eventBus = new EventBus();
  const notices = [];
  eventBus.subscribe((event, payload) => event === 'notice' && notices.push(payload.text));
  const output = {
    live: true, onEnd(fn) { this.end = fn; }, playSpotify() {}, preload() {}, setVolume() {}, pause() {}, resume() {}, stop() {}, disconnect() {}, isAudible: () => true,
    async play(track) { if (refuse(track.title)) throw new Error('YouTube kept refusing the download'); },
  };
  const ytDlp = {
    lookups: [],
    getStatus: () => ({}),
    resolveQuery: async (query, by) => song(query, by),
    related: async (seed) => { ytDlp.lookups.push(seed.title); return related(seed, ytDlp.lookups.length); },
  };
  engine = new AudioEngine({ eventBus, ytDlp, spotify: new SpotifyLive(eventBus), output });
  engine.joinVoice('#music');
  engine.setAutoplay(true);
  return { ytDlp, output, notices };
}
const playing = () => engine.currentTrack?.title ?? null;
const waiting = () => engine.queue.map((t) => t.title).join(', ');

it('someone removes the pick: the next find takes its place, without another lookup', async () => {
  const { ytDlp } = setup({ related: async () => [song('one'), song('two')] });
  await engine.enqueue('seed');
  await pass(1);
  assert.equal(waiting(), 'one');
  engine.removeFromQueue(engine.queue[0].id);
  await pass(1);
  assert.equal(waiting(), 'two');
  assert.deepEqual(ytDlp.lookups, ['seed']);
});

it('YouTube refuses the pick: the music goes on with the next one, and nobody is bothered with it', async () => {
  const { output, notices } = setup({ related: async () => [song('bad'), song('fine')], refuse: (t) => t === 'bad' });
  await engine.enqueue('seed');
  await pass(1);
  output.end();
  await settled();
  assert.equal(playing(), 'fine');
  assert.deepEqual(notices, []);
});

it('YouTube refuses every pick: it stops after three, like any other song', async () => {
  const { output, notices, ytDlp } = setup({ related: async () => ['a1', 'b2', 'c3', 'd4'].map((t) => song(t)), refuse: (t) => t !== 'seed' });
  await engine.enqueue('seed');
  await pass(1);
  output.end();
  await settled();
  await pass(60);
  assert.equal(engine.activeSource, 'IDLE');
  assert.equal(waiting(), 'a1, b2, c3');
  assert.equal(notices.length, 1);
  assert.equal(ytDlp.lookups.length, 1);
});

it('a failed lookup is tried again: at an easy pace during the song, at once when it ends', async () => {
  let up = false;
  const { ytDlp, output } = setup({ related: async () => { if (!up) throw new Error('no network'); return [song('one')]; } });
  await engine.enqueue('seed');
  await pass(25);
  assert.equal(ytDlp.lookups.length, 2); // at 1 and 11 s
  await pass(400);
  assert.equal(ytDlp.lookups.length, 5, 'not for ever');
  up = true;
  output.end();
  await settled();
  assert.equal(playing(), 'one');
});

it('nothing new around this song: it looks around the one before', async () => {
  const { ytDlp } = setup({ related: async (seed) => (seed.title === 'second' ? [song('first')] : [song('fresh')]) });
  await engine.enqueue('first');
  await engine.enqueue('second');
  engine.skip();
  await pass(15);
  assert.deepEqual(ytDlp.lookups, ['second', 'first']);
  assert.equal(waiting(), 'fresh');
});

it('the last song is skipped during the lookup: the pick starts, unless someone stopped the music', async () => {
  for (const stopped of [false, true]) {
    let answer;
    setup({ related: () => new Promise((resolve) => (answer = resolve)) });
    await engine.enqueue('seed');
    await pass(1);
    engine.skip();
    if (stopped) engine.stop();
    answer([song('one')]);
    await pass(3);
    assert.equal(playing(), stopped ? null : 'one');
    if (!stopped) engine.destroy();
  }
});

it('a song someone adds goes after the others, wherever the pick is', async () => {
  setup({ related: async () => [] });
  for (const title of ['now', 'a', 'b']) await engine.enqueue(title);
  engine.queue.unshift(song('pick', AUTOPLAY)); // shuffled to the front
  await engine.enqueue('new');
  assert.equal(waiting(), 'pick, a, b, new');
});

it('after a restart it still knows what played', async () => {
  setup({ related: async () => [] });
  for (const title of ['a', 'b', 'c']) await engine.enqueue(title);
  engine.skip();
  engine.skip();
  const saved = JSON.parse(JSON.stringify(engine.persistent()));
  engine.destroy();

  const { ytDlp } = setup({ related: async () => [song('a'), song('b'), song('new')] });
  engine.restore({ ...saved, history: [...saved.history, null, { title: 'no id' }] });
  assert.deepEqual(engine.getState().recent.map((t) => t.title), ['b', 'a']);
  engine.resume();
  await pass(1);
  assert.deepEqual(ytDlp.lookups, ['c']);
  assert.equal(waiting(), 'new');
});
