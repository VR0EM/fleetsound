import test from 'node:test';
import assert from 'node:assert/strict';

import { EventBus } from '../src/core/eventBus.js';
import { Profiles } from '../src/profiles.js';
import { Suggestions } from '../src/suggest.js';
import { suggestionChoice } from '../src/adapters/discordGateway.js';

const song = (title, artist, sourceUrl) => ({ title, artist, sourceUrl, duration: 200 });

function setup({ online = true, answer = ['golden brown', 'golden brown lyrics', 'golden hour'] } = {}) {
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    if (answer instanceof Error) throw answer;
    return { ok: true, json: async () => ['q', answer] };
  };
  const profiles = new Profiles({ eventBus: new EventBus() });
  const engine = { history: [song('Golden Hour', 'Neon Harbor', 'https://www.youtube.com/watch?v=abcdefghijk'), song('Rain on the Window', 'Paper Lanterns')] };
  const diary = { plays: [{ title: 'Golden Brown', artist: 'The Stranglers', by: 'Sam' }] };
  return { suggestions: new Suggestions({ engine, diary, profiles, online, fetch }), profiles, calls };
}

test('known songs come first, favourites before recent ones, then YouTube\'s searches', async () => {
  const { suggestions, profiles } = setup();
  profiles.toggleFavorite('Sam', song('Golden Hour', 'Neon Harbor', 'https://www.youtube.com/watch?v=abcdefghijk'));
  const items = await suggestions.for('gold', 'Sam');
  assert.deepEqual(items.map((i) => [i.kind, i.label]), [
    ['favorite', 'Golden Hour'],
    ['recent', 'Golden Brown'],
    ['search', 'golden brown lyrics'],
  ], 'the same song is suggested once, and a search that only names a known song is left out');
  assert.equal(items[0].value, 'https://www.youtube.com/watch?v=abcdefghijk', 'a known video plays as itself');
  assert.equal(items[1].value, 'The Stranglers Golden Brown');
});

test('a song played before its link was kept is the same song', async () => {
  const { suggestions, profiles } = setup({ online: false });
  profiles.toggleFavorite('Sam', song('Golden Brown', 'The Stranglers', 'https://www.youtube.com/watch?v=lmnopqrstuv'));
  assert.deepEqual((await suggestions.for('golden brown', 'Sam')).map((i) => [i.kind, i.value]), [['favorite', 'https://www.youtube.com/watch?v=lmnopqrstuv']]);
});

test('every word must start a word of the title or artist', async () => {
  const { suggestions } = setup({ online: false });
  assert.deepEqual((await suggestions.for('rain pap', 'Sam')).map((i) => i.label), ['Rain on the Window']);
  assert.deepEqual(await suggestions.for('ain', 'Sam'), []);
});

test('an empty search shows what you know, and asks nobody', async () => {
  const { suggestions, calls } = setup();
  assert.equal((await suggestions.for('', 'Sam')).length, 3);
  assert.equal(calls.length, 0);
});

test('YouTube is asked once per search, and an outage only leaves it out', async () => {
  const { suggestions, calls } = setup();
  await suggestions.for('gold', 'Sam');
  await suggestions.for('Gold', 'Sam');
  assert.equal(calls.length, 1);
  const offline = setup({ answer: new Error('offline') });
  assert.deepEqual((await offline.suggestions.for('gold', 'Sam')).map((i) => i.kind), ['recent', 'recent']);
});

test('a suggestion becomes a Discord choice within its limits', () => {
  assert.deepEqual(suggestionChoice({ label: 'Golden Hour', detail: 'Neon Harbor', value: 'x', kind: 'favorite' }), { name: '♥ Golden Hour · Neon Harbor', value: 'x' });
  const long = suggestionChoice({ label: 'a'.repeat(150), detail: '', value: 'b'.repeat(150), kind: 'search' });
  assert.equal(long.name.length, 100);
  assert.equal(long.value.length, 100);
});
