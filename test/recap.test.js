import test from 'node:test';
import assert from 'node:assert/strict';

import { Diary, summarize } from '../src/recap.js';
import { EventBus } from '../src/core/eventBus.js';
import { DiscordAdapter } from '../src/adapters/discordAdapter.js';

const track = (id, elapsed, extra = {}) => ({ id, title: `Song ${id}`, artist: 'Band', requestedBy: 'Sam', duration: 200, elapsed, ...extra });
const state = (currentTrack, connected = true) => ({ currentTrack, voiceChannel: { connected, name: '#lounge' } });

function setup() {
  let clock = 1_000_000;
  const eventBus = new EventBus();
  const recaps = [];
  eventBus.subscribe((event, payload) => event === 'recap' && recaps.push(payload));
  const diary = new Diary({ eventBus, now: () => clock });
  return { diary, recaps, tick: (ms) => { clock += ms; } };
}

test('notes songs that played, marks skips, and ignores blips', () => {
  const { diary } = setup();
  diary.observe(state(track('a', 0)));
  diary.observe(state(track('a', 200))); // played to the end
  diary.observe(state(track('b', 30))); // skipped at 0:30
  diary.observe(state(track('c', 4))); // a blip: under 10 s
  diary.observe(state(track('d', 50)));
  diary.observe(state(null)); // stopped: not a skip

  assert.deepEqual(diary.plays.map((p) => [p.title, p.played, p.skipped]), [
    ['Song a', 200, false],
    ['Song b', 30, true],
    ['Song d', 50, false],
  ]);
});

test('a song on repeat counts every time it played', () => {
  const { diary } = setup();
  diary.observe(state(track('a', 0)));
  for (let i = 0; i < 3; i += 1) {
    diary.heard({ id: 'a', elapsed: 199 });
    diary.observe(state(track('a', 0))); // starts over
  }
  diary.observe(state(track('b', 0)));
  assert.deepEqual(diary.plays.map((p) => [p.title, p.played, p.skipped]), Array(3).fill(['Song a', 199, false]));
  assert.equal(diary.last(7).onRepeat.count, 3);
});

test('a song that was interrupted and goes on is one play', () => {
  const { diary } = setup();
  diary.observe(state(track('a', 60)));
  diary.observe(state(null, false)); // /leave
  assert.equal(diary.last(7).seconds, 60);
  diary.observe(state(track('a', 60))); // back, where it was
  diary.observe(state(track('spotify', 30))); // Spotify came between
  diary.observe(state(track('a', 62)));
  diary.observe(state(track('a', 199)));
  diary.observe(state(track('b', 0)));
  assert.deepEqual(diary.plays.map((p) => [p.title, p.played, p.skipped]), [['Song spotify', 30, true], ['Song a', 199, false]]);

  diary.observe(state(track('b', 30))); // skipped, then back to it from the start: twice
  diary.observe(state(track('c', 0)));
  diary.observe(state(track('b', 0)));
  diary.observe(state(track('b', 40)));
  diary.observe(state(null));
  assert.deepEqual(diary.plays.slice(2).map((p) => [p.title, p.played]), [['Song b', 30], ['Song b', 40]]);
});

test('leaving the voice channel posts the session recap, only for a real set', () => {
  const { diary, recaps, tick } = setup();
  diary.observe(state(null));
  for (const id of ['a', 'b']) {
    diary.observe(state(track(id, 120)));
    tick(1000);
  }
  diary.observe(state(null, false));
  assert.equal(recaps.length, 0, 'two songs are not a set');

  diary.observe(state(null));
  for (const id of ['c', 'd', 'c']) {
    diary.observe(state(track(id, 200, { requestedBy: id === 'd' ? 'Alex' : 'Sam' })));
    diary.observe(state(track(`${id}-gap`, 0)));
    tick(1000);
  }
  diary.observe(state(null, false));
  assert.equal(recaps.length, 1);
  const [recap] = recaps;
  assert.equal(recap.kind, 'session');
  assert.equal(recap.channel, '#lounge');
  assert.equal(recap.songs, 3);
  assert.deepEqual(recap.topDj, { name: 'Sam', count: 2 });
  assert.deepEqual(recap.onRepeat, { title: 'Song c', artist: 'Band', count: 2 });
});

test('the week leaves out older songs, and restore drops bad entries', () => {
  const { diary } = setup();
  diary.restore([
    { title: 'Old', by: 'Sam', at: 1_000_000 - 8 * 24 * 3600 * 1000, played: 100 },
    { title: 'New', artist: 'Band', by: 'Alex', at: 999_000, played: 100 },
    { title: 42, by: 'x', at: 1, played: 1 },
    null,
  ]);
  assert.equal(diary.plays.length, 2);
  const week = diary.last(7);
  assert.equal(week.songs, 1);
  assert.equal(week.seconds, 100);
});

test('summarize finds the quickest skip', () => {
  const s = summarize([
    { title: 'A', artist: '', by: 'Sam', played: 40, skipped: true },
    { title: 'B', artist: '', by: 'Sam', played: 12, skipped: true },
    { title: 'C', artist: '', by: 'Alex', played: 200, skipped: false },
  ]);
  assert.equal(s.skipped, 2);
  assert.deepEqual(s.quickestSkip, { title: 'B', played: 12 });
  assert.equal(s.onRepeat, null);
});

test('/recap shows the week as a card; a session recap lists the set', async () => {
  const { diary } = setup();
  const eventBus = new EventBus();
  const discord = new DiscordAdapter({ engine: {}, eventBus, diary });
  assert.match((await discord.handleCommand('Sam', '/recap')).reply, /Nothing played/);

  diary.restore([{ title: 'Golden *Hour*', artist: 'Neon', by: 'Sam', at: 999_000, played: 300 }]);
  const res = await discord.handleCommand('Sam', '/recap');
  assert.equal(res.card.title, 'This week on FleetSound');
  assert.match(res.card.description, /1 song · 5:00/);

  const card = discord.recapCard({ kind: 'session', channel: '#lounge', ...summarize(diary.plays) });
  assert.equal(card.title, "That's a wrap");
  assert.match(card.description, /Golden \\\*Hour\\\*/, 'titles are markdown-escaped');

  eventBus.emit('recap', { kind: 'session', ...summarize(diary.plays) });
  assert.match(discord.getMessages().at(-1).text, /^That's a wrap: 1 song, 5:00/);
});
