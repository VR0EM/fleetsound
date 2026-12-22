import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { EventBus } from '../src/core/eventBus.js';
import { Search } from '../src/search.js';
import { coverOf, Diary } from '../src/recap.js';
import { YtDlpLive } from '../src/adapters/ytDlpLive.js';

async function start(t, env = {}) {
  const app = await createApp({ ...loadConfig(env), seedSamples: false });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const get = (path) => fetch(base + path).then((r) => r.json());
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  return { app, base, get, post };
}
const titles = (list) => list.map((s) => s.title);

describe('choosing a song', () => {
  it('finds songs, and queues the chosen one as it was found', async (t) => {
    const { app, get, post } = await start(t);
    const res = await get('/api/search?q=golden%20hour');
    assert.equal(res.found[0].title, 'Golden Hour');
    assert.ok(res.found.length > 1, 'more than one to choose from');
    assert.deepEqual(res.known, []);
    const added = await post('/api/queue/song', { key: res.found[1].key, user: 'Maya' });
    assert.equal(added.added[0].title, res.found[1].title);
    assert.equal(added.added[0].requestedBy, 'Maya');
    assert.equal(app.engine.currentTrack.title, res.found[1].title);
  });

  it('refuses a key it never gave', async (t) => {
    const { post } = await start(t);
    const res = await post('/api/queue/song', { key: 'https://evil.example/song' });
    assert.equal(res.ok, false);
    assert.match(res.error, /no longer knows/);
  });

  it('"play next" goes before what waits; when people take turns, only before their own', async (t) => {
    const { app, get, post } = await start(t);
    const { found } = await get('/api/search?q=golden');
    const add = (i, user, next) => post('/api/queue/song', { key: found[i].key, user, next });
    await add(0, 'Sam'); // plays
    await add(1, 'Alex');
    await add(2, 'Sam');
    await add(3, 'Maya', true);
    assert.deepEqual(titles(app.engine.queue), [3, 1, 2].map((i) => found[i].title));
    await post('/api/settings/fair', { on: true });
    await add(4, 'Sam', true);
    assert.deepEqual(titles(app.engine.queue), [3, 1, 4, 2].map((i) => found[i].title), 'before Sam\'s other song, not before Maya and Alex');
  });

  it('likes any song it knows, not only the one that plays', async (t) => {
    const { app, get, post } = await start(t);
    const { found } = await get('/api/search?q=pines');
    const who = 'You (Admin)';
    assert.equal((await post('/api/profile/like', { key: found[0].key, user: who })).liked, true);
    assert.equal((await get('/api/search?q=pines')).known[0].kind, 'favorite');
    assert.equal((await post('/api/profile/like', { key: found[0].key, user: who })).liked, false);
    assert.equal(app.engine.currentTrack, null);
  });

  it('asks YouTube once for the same search, and again when it failed', async () => {
    let calls = 0;
    let fails = true;
    const search = new Search({ ytDlp: { search: async (q) => { calls += 1; if (fails) throw new Error('refused'); return [{ title: q, artist: 'x' }]; } } });
    await assert.rejects(search.for('lofi'));
    fails = false;
    await Promise.all([search.for('lofi'), search.for('LoFi ')]);
    assert.equal(calls, 2);
    assert.equal((await search.find('x|lofi')).title, 'lofi');
    assert.equal(await search.find('x|other'), undefined);
  });
});

it('a YouTube search is one listing, without livestreams and hours-long videos', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetsound-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const entry = (id, more) => ({ id, title: id, channel: 'Someone', duration: 200.4, thumbnails: [{ url: 'https://i.ytimg.com/s.jpg' }, { url: 'https://i.ytimg.com/l.jpg' }], ...more });
  const listing = { entries: [entry('abcdefghijk'), entry('live', { live_status: 'is_live', duration: null }), entry('long', { duration: 9000 })] };
  fs.writeFileSync(path.join(dir, 'answer.json'), JSON.stringify(listing));
  const binary = path.join(dir, 'yt-dlp');
  fs.writeFileSync(binary, `#!/bin/sh\ncase "$*" in *music.youtube.com*) exit 0;; esac\nprintf '%s\\n' "$@" > "${dir}/args"\ncat "${dir}/answer.json"\n`, { mode: 0o755 });
  const songs = await new YtDlpLive(new EventBus(), path.join(dir, 'none'), binary).search('--exec rm');
  assert.deepEqual(songs, [{ title: 'abcdefghijk', artist: 'Someone', duration: 200, thumbnail: 'https://i.ytimg.com/l.jpg', sourceUrl: 'https://www.youtube.com/watch?v=abcdefghijk' }]);
  const args = fs.readFileSync(path.join(dir, 'args'), 'utf8').trim().split('\n');
  assert.ok(args.includes('--flat-playlist'));
  assert.deepEqual(args.slice(-2), ['--', 'ytsearch12:--exec rm']);
});

it('a search has the song itself first, and its video once', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetsound-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const song = { title: 'Hit', artist: 'Band', duration: 200, webpage_url: 'https://www.youtube.com/watch?v=studiostudi' };
  const videos = { entries: ['videovideov', 'studiostudi'].map((id) => ({ id, title: 'Band - Hit', channel: 'Band', duration: 250 })) };
  const binary = path.join(dir, 'yt-dlp');
  fs.writeFileSync(binary, `#!/bin/sh\ncase "$*" in *music.youtube.com*) echo '${JSON.stringify(song)}';; *) echo '${JSON.stringify(videos)}';; esac\n`, { mode: 0o755 });
  const ytDlp = new YtDlpLive(new EventBus(), path.join(dir, 'none'), binary);
  const ids = async (query) => (await ytDlp.search(query, 'Sam')).map((s) => [s.sourceUrl.slice(-11), Boolean(s.studio)]);
  assert.deepEqual(await ids('band hit'), [['studiostudi', true], ['videovideov', false]]);
  assert.deepEqual(await ids('band hit live'), [['videovideov', false], ['studiostudi', false]], 'not when it is not what was asked');
});

describe('what played', () => {
  const play = (title, at, more = {}) => ({ title, artist: 'x', by: 'Sam', at, played: 200, duration: 200, ...more });

  it('is listed newest first, and an evening plays again without what was skipped', async (t) => {
    const { app, get, post } = await start(t);
    app.diary.restore([play('old', 1000), play('one', 5000), play('two', 6000, { skipped: true }), play('three', 7000), play('one', 8000)]);
    const res = await get('/api/played');
    assert.deepEqual(titles(res.plays), ['one', 'three', 'two', 'one', 'old']);
    assert.equal(res.more, false);
    assert.deepEqual(titles((await get('/api/played?before=6000')).plays), ['one', 'old']);
    const again = await post('/api/queue/again', { from: 5000, to: 8000 });
    assert.deepEqual(titles(again.added), ['one', 'three'], 'each song once');
  });

  it('keeps the link, whose it was, and a cover that the link does not give', () => {
    let now = 1_000_000;
    const diary = new Diary({ eventBus: new EventBus(), now: () => now });
    const state = (currentTrack) => ({ currentTrack, voiceChannel: { connected: true, name: 'lounge' } });
    const track = { artist: 'a', requestedBy: 'Sam', requesterId: '42', duration: 100, elapsed: 60 };
    diary.observe(state({ ...track, id: '1', title: 'video', sourceUrl: 'https://www.youtube.com/watch?v=abcdefghijk', thumbnail: 'https://i.ytimg.com/big.jpg' }));
    diary.observe(state({ ...track, id: '2', title: 'spotify', sourceUrl: 'ytsearch5:a spotify', thumbnail: 'https://i.scdn.co/x' }));
    diary.observe(state(null));
    const [video, spotify] = diary.plays;
    assert.equal(video.byId, '42');
    assert.equal(video.thumbnail, undefined);
    assert.equal(coverOf(video), 'https://i.ytimg.com/vi/abcdefghijk/mqdefault.jpg');
    assert.equal(spotify.sourceUrl, undefined, 'a search is not a link');
    assert.equal(coverOf(spotify), 'https://i.scdn.co/x');
  });
});

describe('sounds', () => {
  it('have an emoji, count how often they play, and keep both', async (t) => {
    const { app, post, get } = await start(t);
    assert.equal((await post('/api/sounds/emoji', { name: 'airhorn', emoji: '📯' })).ok, true);
    assert.equal((await post('/api/sounds/emoji', { name: 'airhorn', emoji: 'ab' })).error, 'Pick one emoji.');
    await post('/api/sounds/play', { name: 'airhorn' });
    assert.deepEqual((await get('/api/state')).sounds.find((s) => s.name === 'airhorn'), { name: 'airhorn', emoji: '📯', plays: 1 });
    assert.deepEqual(app.soundboard.persistent(), { airhorn: { emoji: '📯', plays: 1 } });
    await post('/api/sounds/emoji', { name: 'airhorn', emoji: '' });
    assert.equal((await get('/api/state')).sounds.find((s) => s.name === 'airhorn').emoji, null);
  });
});

it('only the manifest and icons of the installed app come without a sign-in', async (t) => {
  const { base } = await start(t, { ACCESS_TOKEN: 'secret' });
  const status = async (path) => (await fetch(base + path)).status;
  assert.equal((await fetch(`${base}/app.webmanifest`)).headers.get('content-type'), 'application/manifest+json');
  assert.equal(await status('/icons/180.png'), 200);
  for (const path of ['/', '/app.js', '/icons/', '/api/state', '/api/played', '/api/search?q=x', '/icons/%2e%2e/app.js']) assert.equal(await status(path), 401, path);
});
