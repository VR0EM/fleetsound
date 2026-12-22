import test, { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { EventBus } from '../src/core/eventBus.js';
import { veiled } from '../src/core/audioEngine.js';
import { FEATURES, Features } from '../src/features.js';
import { Notes } from '../src/notes.js';

const people = {
  maya: { id: '1', name: 'Maya', admin: true },
  sam: { id: '2', name: 'Sam', admin: false },
  alex: { id: '3', name: 'Alex', admin: false },
};

describe('the extras, and their switches', () => {
  let app, base;
  const call = (as, url, body) =>
    fetch(base + url, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'x-as': as }, body: body && JSON.stringify(body) })
      .then(async (res) => ({ status: res.status, ...(await res.json()) }));

  before(async () => {
    const config = { ...loadConfig({}), seedSamples: false };
    app = await createApp(config);
    config.mode = 'production';
    app.auth.viewer = (req) => {
      const { id, name } = people[req.headers['x-as']];
      return { id, name };
    };
    app.auth.isAdmin = async (viewer) => viewer.id === '1';
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${app.server.address().port}`;
  });
  after(() => app.close());

  it('hides who picked a song until it is over, but not from whoever picked it', async () => {
    assert.equal((await call('sam', '/api/settings/secret', { on: true })).ok, true);
    await call('sam', '/api/queue/add', { query: 'lofi' });
    await call('alex', '/api/queue/add', { query: 'golden hour' });

    const seen = async (as) => {
      const { engine } = await call(as, '/api/state');
      return [engine.currentTrack.requestedBy, engine.queue[0]?.requestedBy];
    };
    assert.deepEqual(await seen('sam'), ['Sam', 'Secret']);
    assert.deepEqual(await seen('alex'), ['Secret', 'Alex']);
    assert.deepEqual(await seen('maya'), ['Secret', 'Secret'], 'not for admins either');
    assert.doesNotMatch(JSON.stringify((await call('maya', '/api/state')).engine), /"[23]"/, 'nor by their id');
    assert.match(app.discord.nowPlayingCard().fields[0].value, /Secret/);

    const next = await call('maya', '/api/player/control', { action: 'next' });
    assert.deepEqual(next, { status: 200, ok: true }, 'the answer gives nothing away');
    const { engine } = await call('maya', '/api/state');
    assert.equal(engine.recent[0].requestedBy, 'Sam', 'over: now it shows');
    assert.match(app.discord.nowPlayingCard().description, /The one before was Sam's/);
    await call('sam', '/api/settings/secret', { on: false });
    assert.deepEqual(await seen('maya'), ['Alex', undefined]);
  });

  it('keeps a note on a song: anyone leaves one, only its writer and admins change it', async () => {
    const note = (who, text) => app.discord.handleCommand(who.name, `/note ${text}`, who.id, who.admin);
    assert.match((await note(people.sam, ' the road  trip ')).reply, /Your note is on/);
    assert.match(app.discord.nowPlayingCard().description, /“the road trip” · Sam/);
    assert.match((await note(people.alex, 'mine now')).reply, /Sam's note/);
    assert.match((await note(people.alex, '')).reply, /Sam's note/);
    assert.match((await note(people.sam, 'x'.repeat(121))).reply, /at most 120/);
    assert.match((await note(people.maya, '')).reply, /No note/);
    assert.doesNotMatch(app.discord.nowPlayingCard().description, /road trip/);
  });

  it('only admins turn things off; off is gone from the page, from Discord and refused', async () => {
    assert.equal((await call('sam', '/api/settings/feature', { name: 'notes', on: false })).status, 403);
    assert.equal((await call('maya', '/api/settings/feature', { name: 'nope', on: false })).status, 400);
    await call('sam', '/api/settings/secret', { on: true });
    for (const { name } of FEATURES) assert.equal((await call('maya', '/api/settings/feature', { name, on: false })).ok, true);

    const snap = await call('sam', '/api/state');
    assert.ok(snap.features.every((f) => !f.on && !f.set));
    assert.equal(snap.engine.secret, false, 'the mode goes with its switch');
    assert.deepEqual(snap.commands.filter(([c]) => /recap|note|secret|outro/.test(c)), []);
    for (const [url, body] of [['/api/settings/secret', { on: true }], ['/api/profile/outro', { sound: 'wow' }], ['/api/stats?from=0&to=1'], ['/api/clip']]) {
      const res = await call('sam', url, body);
      assert.deepEqual([res.status, res.error], [400, 'That is turned off here.'], url);
    }
    assert.match((await app.discord.handleCommand('Sam', '/recap', '2')).reply, /turned off/);
    assert.deepEqual((await call('sam', '/api/played')).plays, []);
    for (const { name } of FEATURES) await call('maya', '/api/settings/feature', { name, on: true });
    assert.ok((await call('sam', '/api/state')).features.every((f) => f.on));
  });

  it('gives statistics to every member, and lets only admins erase the history', async () => {
    app.diary.restore([{ title: 'Hit', artist: 'Band', by: 'Sam', byId: '2', at: 5000, played: 100, duration: 100 }]);
    const stats = await call('sam', '/api/stats?from=0&to=10000&zone=Europe/Brussels');
    assert.deepEqual([stats.since, stats.songs, stats.topSongs[0].key], [5000, 1, 'band|hit']);
    assert.equal((await call('sam', '/api/stats?from=0&to=10000&zone=Mars/Base')).status, 400);
    assert.equal((await call('sam', '/api/stats?from=x')).status, 400);
    assert.equal((await call('sam', '/api/history/erase', {})).status, 403);
    assert.equal(app.diary.plays.length, 1);
    assert.equal((await call('maya', '/api/history/erase', {})).ok, true);
    assert.equal(app.diary.plays.length, 0);
  });

  it('plays an outro when someone leaves, not for the last one, and not on a shaky connection', async () => {
    const heard = [];
    app.eventBus.subscribe((event, payload) => event === 'sound' && heard.push(`${payload.by} ${payload.name}`));
    assert.equal((await call('sam', '/api/profile/outro', { sound: 'sad trombone' })).outro, 'sad trombone');
    const here = (...who) => app.engine.setVoiceListeners(who.map((p) => p.name), who.map((p) => p.id));
    here(people.sam, people.alex);
    here(people.alex);
    assert.deepEqual(heard, ['Sam sad trombone']);
    here(people.sam, people.alex);
    here(people.alex);
    assert.equal(heard.length, 1, 'back and gone again within five minutes');
    await call('alex', '/api/profile/outro', { sound: 'wow' });
    here();
    assert.equal(heard.length, 1, 'nobody is left to hear it');
  });

  it('has nothing to clip without the live bot', async () => {
    assert.match((await call('sam', '/api/clip')).error, /nothing to clip/i);
  });
});

test('switches are saved as what is off, so something new starts out on', () => {
  const features = new Features({ eventBus: new EventBus() });
  features.set('history', false, 'Maya');
  assert.deepEqual(features.persistent(), ['history']);
  const again = new Features({ eventBus: new EventBus() });
  again.restore(['history', 'gone in a later version', 5]);
  assert.deepEqual(again.persistent(), ['history']);
  assert.deepEqual([again.on('history'), again.on('people'), again.on('notes')], [false, false, true]);
  assert.equal(again.list().find((f) => f.name === 'people').set, true, 'its own switch stays where it was');
});

test('a secret queue leaves autoplay and Spotify as they are', () => {
  const state = { secret: true, currentTrack: { requestedBy: 'Spotify', origin: 'spotify_connect' }, queue: [{ requestedBy: 'Autoplay' }, { requestedBy: 'Sam' }] };
  const seen = veiled(state);
  assert.deepEqual([seen.currentTrack.requestedBy, ...seen.queue.map((t) => t.requestedBy)], ['Spotify', 'Autoplay', 'Secret']);
  assert.equal(veiled({ ...state, secret: false }).queue[1].requestedBy, 'Sam');
});

test('notes survive a restart, and a broken file does not', () => {
  const notes = new Notes({ eventBus: new EventBus() });
  notes.write({ title: 'Hit', artist: 'Band' }, 'yes', { id: '2', name: 'Sam' });
  const again = new Notes({ eventBus: new EventBus() });
  again.restore(JSON.parse(JSON.stringify({ ...notes.persistent(), bad: { text: 5 }, worse: null })));
  assert.deepEqual(again.persistent(), { 'band|hit': { text: 'yes', by: 'Sam', byId: '2' } });
  assert.throws(() => again.write(null, 'x', { name: 'Sam' }), /Nothing is playing/);
});

describe('playing a song right away', () => {
  const titles = (engine) => engine.queue.map((t) => t.title);
  const start = async () => {
    const app = await createApp({ ...loadConfig({}), seedSamples: false });
    for (const q of ['golden hour', 'midnight overpass', 'paper planes', 'lofi']) await app.engine.enqueue(q, 'Sam');
    return app;
  };

  it('takes a waiting song out of its place and leaves the rest as it was', async () => {
    const { engine, close } = await start();
    const [first, second, third] = engine.queue;
    const before = engine.currentTrack.title;
    engine.playNow(second.id, 'Alex');
    assert.equal(engine.currentTrack.id, second.id);
    assert.equal(engine.currentTrack.requestedBy, 'Sam', 'still the song of who asked for it');
    assert.deepEqual(titles(engine), [first.title, third.title]);
    assert.equal(engine.history.at(-1).title, before, 'the previous button brings back what played');
    assert.throws(() => engine.playNow(second.id, 'Alex'), /not in the queue anymore/);
    await close();
  });

  it('plays any other song without touching the queue, also when nothing plays', async () => {
    const { engine, close } = await start();
    const waiting = titles(engine);
    engine.playNow({ title: 'Old song', artist: 'Band', duration: 100 }, 'Alex', '3');
    assert.deepEqual([engine.currentTrack.title, engine.currentTrack.requestedBy, engine.currentTrack.requesterId], ['Old song', 'Alex', '3']);
    assert.deepEqual(titles(engine), waiting);
    engine.stop();
    engine.playNow({ title: 'Another', artist: 'Band', duration: 100 }, 'Alex');
    assert.equal(engine.currentTrack.title, 'Another');
    assert.ok(engine.isPlaying);
    assert.deepEqual(titles(engine), waiting);
    await close();
  });

  it('leaves Spotify alone where Spotify goes first', async () => {
    const { engine, close } = await start();
    engine.stop();
    engine.setHandoverPolicy('spotify_priority');
    engine.startSpotifyConnect();
    const waiting = titles(engine);
    assert.throws(() => engine.playNow(engine.queue[1].id, 'Alex'), /Spotify goes first/);
    assert.deepEqual(titles(engine), waiting);
    engine.setHandoverPolicy('queue_priority');
    const { id } = engine.queue[1];
    engine.playNow(id, 'Alex');
    assert.deepEqual([engine.activeSource, engine.currentTrack.id], ['QUEUE', id]);
    await close();
  });
});
