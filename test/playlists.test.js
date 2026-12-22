import test, { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { EventBus } from '../src/core/eventBus.js';
import { MAX_SONGS, Playlists } from '../src/playlists.js';

const people = {
  maya: { id: '1', name: 'Maya' },
  sam: { id: '2', name: 'Sam' },
  alex: { id: '3', name: 'Alex' },
};
const SPOTIFY = 'https://open.spotify.com/playlist/abc';

describe('playlists', () => {
  let app, base;
  const call = (as, url, body) =>
    fetch(base + url, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'x-as': as }, body: body && JSON.stringify(body) })
      .then(async (res) => ({ status: res.status, ...(await res.json()) }));
  const titles = async (id) => (await call('alex', `/api/playlists?id=${id}`)).items.map((s) => s.title);

  before(async () => {
    const config = { ...loadConfig({}), seedSamples: false };
    app = await createApp(config);
    config.mode = 'production';
    app.auth.viewer = (req) => ({ ...people[req.headers['x-as']] });
    app.auth.isAdmin = async (viewer) => viewer.id === '1';
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${app.server.address().port}`;
  });
  after(() => app.close());

  it('makes one from a name, and adds songs by search, by link and by key, each once', async () => {
    const { id, ok } = await call('sam', '/api/playlists/add', { query: '  Road   trip ' });
    assert.ok(ok);
    assert.equal((await call('sam', '/api/playlists/add', { id, query: 'golden hour' })).added, 1);
    assert.equal((await call('sam', '/api/playlists/add', { id, query: SPOTIFY })).added, 2, 'the third was there already');
    assert.equal((await call('sam', '/api/playlists/song', { id })).status, 400, 'nothing plays');
    assert.equal((await call('sam', '/api/playlists/song', { id, key: 'neon harbor|golden hour' })).added, 0);
    assert.deepEqual(await titles(id), ['Golden Hour', 'Midnight Overpass', 'Paper Planes in July']);
    const [list] = (await call('alex', '/api/playlists')).playlists;
    assert.deepEqual([list.name, list.by, list.songs, list.mine], ['Road trip', 'Sam', 3, false]);
    assert.doesNotMatch(JSON.stringify(list), /byId/, "nobody's id leaves the server");
  });

  it('imports a playlist from a link, under its own name; a single song is not one', async () => {
    const made = await call('alex', '/api/playlists/add', { query: SPOTIFY });
    assert.deepEqual([made.name, made.added], ['Late Night Coding & Chill', 3]);
    assert.match((await call('alex', '/api/playlists/add', { query: SPOTIFY })).error, /already have/);
    // The link of a video that plays in a playlist brings the playlist.
    const video = await call('alex', '/api/playlists/add', { query: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123&index=2' });
    assert.equal(video.name, 'Songs from YouTube');
    assert.ok(video.added > 5);
    assert.ok((await call('alex', '/api/playlists/remove', { id: video.id })).ok);
    assert.match((await call('alex', '/api/playlists/add', { query: 'https://open.spotify.com/track/golden' })).error, /one song/);
  });

  it('is changed by whoever made it and by admins, and what is removed can come back', async () => {
    const { id } = (await call('sam', '/api/playlists')).playlists.find((l) => l.by === 'Sam');
    for (const [url, body] of [['add', { query: 'lofi' }], ['song', { key: 'neon harbor|golden hour' }], ['rename', { name: 'Mine' }], ['remove', { key: 'neon harbor|golden hour' }], ['remove', {}]]) {
      assert.equal((await call('alex', `/api/playlists/${url}`, { id, ...body })).status, 403, url);
    }
    assert.equal((await call('maya', '/api/playlists/rename', { id, name: 'Trip' })).name, 'Trip');
    const song = await call('sam', '/api/playlists/remove', { id, key: 'velvet circuit|midnight overpass' });
    assert.deepEqual(await titles(id), ['Golden Hour', 'Paper Planes in July']);
    await call('sam', '/api/undo', { token: song.undo });
    assert.deepEqual(await titles(id), ['Golden Hour', 'Midnight Overpass', 'Paper Planes in July'], 'where it was');
    const all = await call('sam', '/api/playlists/remove', { id });
    assert.equal((await call('sam', `/api/playlists?id=${id}`)).status, 400);
    await call('sam', '/api/undo', { token: all.undo });
    assert.equal((await titles(id)).length, 3);
  });

  it('plays for everyone, from the web and from Discord', async () => {
    const { id } = (await call('sam', '/api/playlists')).playlists.find((l) => l.by === 'Sam');
    const played = await call('alex', '/api/playlists/play', { id });
    assert.deepEqual(played.added.map((t) => [t.title, t.requestedBy]), [['Golden Hour', 'Alex'], ['Midnight Overpass', 'Alex'], ['Paper Planes in July', 'Alex']]);
    const mixed = await call('alex', '/api/playlists/play', { id, shuffle: true });
    assert.deepEqual([mixed.added.length, mixed.of], [3, 3]);
    const waiting = app.engine.queue.map((t) => t.id);
    assert.equal((await call('alex', '/api/queue/play', { key: 'neon harbor|golden hour' })).title, 'Golden Hour');
    assert.equal(app.engine.currentTrack.requestedBy, 'Alex');
    assert.deepEqual(app.engine.queue.map((t) => t.id), waiting, 'one song from it, right away: the queue stays as it is');
    assert.equal((await call('sam', '/api/queue/play', { id: waiting[1] })).ok, true);
    assert.deepEqual(app.engine.queue.map((t) => t.id), waiting.toSpliced(1, 1));
    assert.equal((await call('sam', '/api/queue/play', { id: waiting[1] })).status, 400);
    for (const asked of [id, 'TRIP', 'late night']) {
      assert.match((await app.discord.handleCommand('Alex', `/playlist ${asked}`, '3')).reply, /^Queued 3 songs from/, asked);
    }
    assert.equal((await app.discord.handleCommand('Alex', '/playlist nope', '3')).ok, false);
  });

  it('goes with its switch', async () => {
    await call('maya', '/api/settings/feature', { name: 'playlists', on: false });
    assert.equal((await call('sam', '/api/playlists')).status, 400);
    assert.equal((await call('sam', '/api/playlists/add', { query: 'New' })).status, 400);
    assert.match((await app.discord.handleCommand('Alex', '/playlist trip', '3')).reply, /turned off/);
    await call('maya', '/api/settings/feature', { name: 'playlists', on: true });
    assert.equal((await call('sam', '/api/playlists')).playlists.length, 2, 'they are still there');
  });
});

test('playlists survive a restart, and have an end', () => {
  const eventBus = new EventBus();
  const sam = { id: '2', name: 'Sam' };
  const song = (i) => ({ title: `Song ${i}`, artist: 'Band', duration: 200, requestedBy: 'Sam', elapsed: 3 });
  const first = new Playlists({ eventBus });
  const { id, added } = first.create('Long', Array.from({ length: MAX_SONGS + 5 }, (_, i) => song(i)), sam);
  assert.equal(added, MAX_SONGS);
  assert.throws(() => first.add(id, [song('new')], sam), /is full/);
  assert.equal(first.add(id, [song(1)], sam).added, 0, 'what is there already is no reason to complain');
  assert.throws(() => first.create('  ', [], sam), /needs a name/);

  const again = new Playlists({ eventBus });
  again.restore(JSON.parse(JSON.stringify([...first.persistent(), null, { id: 'x' }])));
  assert.equal(again.all().length, 1);
  assert.deepEqual(again.get(id).songs[0], { title: 'Song 0', artist: 'Band', duration: 200 }, 'only what is needed to play it again');
  assert.equal(again.mayChange(again.get(id), { id: '3', name: 'Sam' }), false, 'a nickname opens nothing');
});
