import test from 'node:test';
import assert from 'node:assert/strict';

import { Lyrics, bestMatch, cleanTrack, parseLrc } from '../src/lyrics.js';

test('cleans YouTube titles down to artist and song', () => {
  assert.deepEqual(cleanTrack({ title: "Elton John - I'm Still Standing (Lyrics)", artist: 'Taj Tracks' }), { artist: 'Elton John', title: "I'm Still Standing" });
  assert.deepEqual(cleanTrack({ title: 'Golden Brown [Official Video]', artist: 'The Stranglers - Topic' }), { artist: 'The Stranglers', title: 'Golden Brown' });
  assert.deepEqual(cleanTrack({ title: 'Song (Acoustic) ft. Someone', artist: 'Band' }), { artist: 'Band', title: 'Song (Acoustic)' });
});

test('reads LRC lines in time order, with repeated stamps', () => {
  assert.deepEqual(parseLrc('[ar: x]\n[00:12.50]Second\n[00:01.00][01:00.00]First and again\n[00:20.00]\nno stamp'), [
    { at: 1, text: 'First and again' },
    { at: 12.5, text: 'Second' },
    { at: 20, text: '' },
    { at: 60, text: 'First and again' },
  ]);
});

test('hostile lyrics stay small and quick', async () => {
  const times = parseLrc('[00:01.00]'.repeat(4000) + 'x'.repeat(40_000)); // was 145 MB
  assert.ok(JSON.stringify(times).length < 100_000);
  const many = parseLrc(`${'[00:01.00]'.repeat(50)}${'x'.repeat(500)}\n`.repeat(5000));
  assert.equal(many.length, 1000);
  assert.equal(many[0].text.length, 300);

  const start = performance.now();
  parseLrc('[00:01.00]' + '['.repeat(200_000)); // was 15 s, with the bot silent
  assert.ok(performance.now() - start < 500);

  const lyrics = new Lyrics({ fetch: async () => new Response('['.repeat(6 * 1024 * 1024)) });
  assert.deepEqual(await lyrics.get({ title: 'Song', artist: 'Band', duration: 100 }), []);
});

function fakeLrclib(routes) {
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    const body = routes(new URL(url));
    return new Response(JSON.stringify(body ?? null), { status: body === undefined ? 404 : 200 });
  };
  return { fetch, calls };
}

test('asks LRCLIB once per song, falls back to search by length, and caches', async () => {
  const { fetch, calls } = fakeLrclib((url) =>
    url.pathname === '/api/search'
      ? [{ duration: 400, syncedLyrics: '[00:01.00]wrong song' }, { duration: 182, syncedLyrics: '[00:02.00]right song' }]
      : undefined
  );
  const lyrics = new Lyrics({ fetch });
  const track = { id: 'a', title: 'Song (Official Video)', artist: 'Band', duration: 184 };
  const [first, second] = await Promise.all([lyrics.get(track), lyrics.get(track)]);
  assert.deepEqual(first, [{ at: 2, text: 'right song' }]);
  assert.equal(second, first);
  await lyrics.get({ ...track, id: 'b' });
  assert.equal(calls.length, 2, 'one exact lookup and one search, for all three asks');
  assert.match(calls[0], /artist_name=Band&track_name=Song&duration=184/);
});

test('says nothing when turned off or offline, and tries again later', async () => {
  assert.deepEqual(await new Lyrics({ enabled: false, fetch: () => assert.fail('no request') }).get({ title: 'x', artist: 'y' }), []);
  let up = false;
  const lyrics = new Lyrics({ fetch: async () => { if (!up) throw new Error('offline'); return Response.json({ syncedLyrics: '[00:01.00]hi' }); } });
  assert.deepEqual(await lyrics.get({ title: 'x', artist: 'y' }), []);
  up = true;
  assert.deepEqual(await lyrics.get({ title: 'x', artist: 'y' }), [{ at: 1, text: 'hi' }]);
});

test('prefers the lyrics timed for this very upload over another version of the same length', () => {
  const track = { title: 'Bruno Mars - When I Was Your Man (Official Music Video)', artist: 'Bruno Mars', duration: 234 };
  const album = { artistName: 'Bruno Mars', trackName: 'When I Was Your Man', albumName: 'Unorthodox Jukebox', duration: 233, syncedLyrics: '[00:13.24]a' };
  const video = { artistName: 'Bruno Mars', trackName: 'When I Was Your Man (Official Music Video)', duration: 234.1, syncedLyrics: '[00:25.05]a' };
  const plainOnly = { trackName: 'When I Was Your Man', duration: 234, plainLyrics: 'a' };
  assert.equal(bestMatch([album, plainOnly, video], track), video);
  assert.equal(bestMatch([album, { ...album, duration: 250 }], { ...track, title: 'When I Was Your Man' }), album, 'else the closest length');
  assert.equal(bestMatch([{ ...album, duration: 214 }], track), null, 'never a version of another length');
});
