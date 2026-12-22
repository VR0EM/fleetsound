import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { EventBus } from '../src/core/eventBus.js';
import { Diary } from '../src/recap.js';
import { Features } from '../src/features.js';
import { openHistory } from '../src/store.js';
import { statistics } from '../src/stats.js';

const DAY = 24 * 3600 * 1000;
const NOW = Date.UTC(2027, 0, 15, 20); // a Friday evening
const sam = { id: '1', name: 'Sam' };
const alex = { id: '2', name: 'Alex' };
const track = (id, elapsed, by = sam, extra = {}) => ({ id, title: `Song ${id}`, artist: 'Band', requestedBy: by.name, requesterId: by.id, duration: 200, elapsed, ...extra });
const state = (currentTrack) => ({ currentTrack, voiceChannel: { connected: true, name: '#lounge' } });

function setup({ file = null } = {}) {
  const eventBus = new EventBus();
  const features = new Features({ eventBus });
  let clock = NOW;
  const events = [];
  eventBus.subscribe((event, payload) => events.push([event, payload]));
  const diary = new Diary({ eventBus, features, now: () => clock, file });
  return {
    diary,
    features,
    events,
    tick: (ms) => { clock += ms; },
    /** Plays a song for `seconds`, a tick each; `skipper` ends it. */
    play(song, seconds, skipper = null) {
      diary.observe(state({ ...song, elapsed: 0 }));
      for (let s = 1; s <= seconds; s += 1) diary.heard({ id: song.id, elapsed: s });
      if (skipper) diary.skipped({ track: song.id, by: skipper });
      diary.observe(state(track('gap', 0)));
      clock += seconds * 1000;
    },
  };
}
const tempFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fleetsound-')), 'history.jsonl');

test('a play keeps who skipped it', () => {
  const { diary, play } = setup();
  play(track('a', 0), 200);
  play(track('b', 0), 60, alex);
  assert.deepEqual(diary.plays.map((p) => [p.title, p.skippedBy]), [['Song a', undefined], ['Song b', '2']]);
  assert.equal(diary.nameOf('2'), 'Alex');
});

test('what is off is not kept, and what was kept is not shown until it is on again', () => {
  const { diary, features, play } = setup();
  features.set('people', false, 'Sam');
  play(track('a', 0), 60, alex);
  diary.pressed({ sound: 'wow', ...sam });
  assert.ok(!('skippedBy' in diary.plays[0]));
  assert.equal(diary.plays[0].skipped, true, 'that it was skipped is about the song');
  features.set('people', true, 'Sam');
  assert.equal(diary.presses.length, 0);

  features.set('history', false, 'Sam');
  assert.equal(features.on('stats'), false, 'it needs the history');
  play(track('b', 0), 200);
  diary.pressed({ sound: 'wow', ...sam });
  assert.equal(diary.plays.length, 0);
  features.set('history', true, 'Sam');
  assert.deepEqual(diary.plays.map((p) => p.title), ['Song a']);
  assert.equal(diary.presses.length, 0);
});

test('the history file takes a line per play, and gives them back after a restart', () => {
  const at = tempFile();
  const eventBus = new EventBus();
  const first = setup({ file: openHistory(at, eventBus) });
  first.play(track('a', 0), 200);
  first.play(track('b', 0), 60, alex);
  first.diary.pressed({ sound: 'wow', ...alex });
  fs.appendFileSync(at, '\n{"title":"cut o'); // the disk was full, or the power went
  first.play(track('c', 0), 200);

  const again = setup({ file: openHistory(at, eventBus) });
  again.diary.restore(again.diary.file.load(), { total: 1234 });
  assert.deepEqual(again.diary.plays, first.diary.plays);
  assert.deepEqual(again.diary.presses, [{ sound: 'wow', by: '2', at: first.diary.presses[0].at }]);
  assert.equal(again.diary.nameOf('1'), 'Sam');
  assert.equal(again.diary.total, 1234);

  again.diary.erase();
  assert.equal(fs.readFileSync(at, 'utf8'), '');
  assert.deepEqual([again.diary.plays.length, again.diary.total, again.diary.nameOf('1')], [0, 0, '1']);
});

test('songs saved by an earlier version move to the file, a song written twice counts once, and a year is enough', () => {
  const at = tempFile();
  const file = openHistory(at, new EventBus());
  const old = (title, ago, played = 200) => ({ title, artist: 'Band', by: 'Sam', at: NOW - ago, played, duration: 200 });
  file.add(old('Twice', DAY, 60));
  file.add(old('Twice', DAY));
  file.add(old('Long ago', 400 * DAY));
  const { diary } = setup({ file });
  diary.restore([old('Moved', 2 * DAY), ...file.load()], { moved: true });
  assert.deepEqual(diary.plays.map((p) => [p.title, p.played]), [['Moved', 200], ['Twice', 200]]);
  assert.equal(fs.readFileSync(at, 'utf8').split('\n').length, 2);
});

test('more than 5000 songs stay: a year at a hundred a day', () => {
  const { diary, play } = setup();
  diary.restore(Array.from({ length: 36_000 }, (_, i) => ({ title: `${i}`, artist: '', by: 'Sam', at: NOW - 360 * DAY + i * 800_000, played: 100 })));
  play(track('a', 0), 200);
  assert.equal(diary.plays.length, 36_001);
});

test('the 100th song is a milestone, once, and not with the facts off', () => {
  const { diary, features, events, play } = setup();
  const milestones = () => events.filter(([e]) => e === 'milestone').map(([, m]) => [m.total, m.title, m.by]);
  diary.restore([], { total: 98 });
  play(track('a', 0), 200);
  assert.deepEqual(milestones(), []);
  play(track('b', 0), 200);
  play(track('c', 0), 200);
  assert.deepEqual(milestones(), [[100, 'Song b', 'Sam']]);
  diary.restore([], { total: 249 });
  features.set('facts', false, 'Sam');
  play(track('d', 0), 200);
  assert.equal(milestones().length, 1);
});

test('about a song: how often it played before, by link or by name, and who was first', () => {
  const { diary, play, tick } = setup();
  assert.deepEqual(diary.about(track('a', 0)), { times: 0, first: null });
  const link = { sourceUrl: 'https://www.youtube.com/watch?v=abcdefghijk' };
  play(track('a', 0, alex, link), 200);
  tick(DAY);
  play(track('a', 0), 200); // the same name, from elsewhere
  play(track('b', 0, sam, link), 200); // the same link, under another name
  assert.deepEqual(diary.about(track('a', 0, sam, link)), { times: 3, first: { by: 'Alex', at: NOW } });
});

test('the statistics are about what people picked, with the names they have now', () => {
  const { diary } = setup();
  const play = (title, by, ago, extra = {}) => ({ title, artist: 'Band', by: by.name, ...(by.id && { byId: by.id }), duration: 200, at: NOW - ago, played: 200, skipped: false, ...extra });
  diary.restore([
    { person: '1', name: 'Sam' },
    { person: '2', name: 'Alexandra' },
    play('Hit', sam, 1000),
    play('Hit', alex, 2000),
    play('Hit', { name: 'Sam' }, 3000), // from before there were ids
    play('Flop', alex, 4000, { played: 20, skipped: true, skippedBy: '1' }),
    play('Own', alex, 5000, { played: 30, skipped: true, skippedBy: '2' }),
    play('Radio', { name: 'Autoplay' }, 6000, { skipped: true, skippedBy: '1' }),
    play('Hit', sam, 40 * DAY),
    { sound: 'wow', by: '1', at: NOW - 100 },
    { sound: 'wow', by: '1', at: NOW - 200 },
    { sound: 'horn', by: '2', at: NOW - 300 },
  ]);
  const stats = statistics(diary, { from: NOW - 30 * DAY, to: NOW, timeZone: 'Europe/Brussels', emojiOf: (s) => (s === 'wow' ? '😮' : null) });
  assert.equal(stats.songs, 5);
  assert.equal(stats.autoplay, 1);
  assert.equal(stats.seconds, 850);
  assert.deepEqual([stats.topSongs[0].title, stats.topSongs[0].count, stats.topSongs[0].by], ['Hit', 3, ['Sam', 'Alexandra']]);
  assert.deepEqual(stats.people.map((p) => [p.name, p.songs, p.whole]), [['Alexandra', 3, 1 / 3], ['Sam', 2, 1]]);
  assert.deepEqual(stats.skips, [{ by: 'Sam', of: 'Alexandra', count: 1 }]);
  assert.equal(stats.week[4][20], 850, 'Friday, 21:00 in Brussels less a few seconds');
  assert.deepEqual(stats.sounds, [{ name: 'wow', emoji: '😮', count: 2 }, { name: 'horn', emoji: null, count: 1 }]);
  assert.deepEqual(stats.presser, { name: 'Sam', count: 2 });
  assert.doesNotMatch(JSON.stringify(stats), /"(1|2)"/, 'no ids leave the server');

  const empty = statistics(diary, { from: 0, to: 1 });
  assert.deepEqual([empty.songs, empty.topSongs, empty.people, empty.presser], [0, [], [], null]);
});

test('a year of statistics takes no time worth noticing', () => {
  const { diary } = setup();
  diary.restore(Array.from({ length: 36_000 }, (_, i) => ({ title: `${i % 900}`, artist: `${i % 200}`, by: i % 3 ? 'Sam' : 'Alex', at: NOW - 360 * DAY + i * 800_000, played: 100 })));
  const start = performance.now();
  statistics(diary, { from: 0, to: NOW, timeZone: 'Europe/Brussels' });
  assert.ok(performance.now() - start < 1500, `${Math.round(performance.now() - start)} ms`);
});
