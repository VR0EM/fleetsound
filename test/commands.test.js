import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { EventBus } from '../src/core/eventBus.js';
import { AudioEngine } from '../src/core/audioEngine.js';
import { YtDlpAdapter } from '../src/adapters/ytDlpAdapter.js';
import { SpotifyAdapter } from '../src/adapters/spotifyAdapter.js';
import { DiscordAdapter, formatTime, parseTime, progressBar, trackLink } from '../src/adapters/discordAdapter.js';
import { panelButtons, panelKey, toEmbed } from '../src/adapters/discordGateway.js';

function setup() {
  const eventBus = new EventBus();
  const engine = new AudioEngine({ eventBus, ytDlp: new YtDlpAdapter(eventBus), spotify: new SpotifyAdapter(eventBus), config: {} });
  return { engine, discord: new DiscordAdapter({ engine, eventBus }) };
}

describe('Commands', () => {
  let engine;
  let discord;
  afterEach(() => engine?.destroy());

  const run = async (text) => discord.handleCommand('Sam', text, null, true); // as an admin
  const fill = async () => {
    for (const q of ['lofi', 'synthwave', 'house', 'tavern']) await engine.enqueue(q, 'Sam');
  };

  it('a title in a link shows without backslashes, and stays one link', () => {
    const link = (title) => trackLink({ title, sourceUrl: 'https://www.youtube.com/watch?v=abcdefghijk' });
    assert.equal(link('Song [Live] (2007)'), '[Song (Live) (2007)](https://www.youtube.com/watch?v=abcdefghijk)');
    assert.equal(link('x](https://evil.example) *b*'), '[x)(https://evil.example) \\*b\\*](https://www.youtube.com/watch?v=abcdefghijk)');
    assert.equal(trackLink({ title: 'Song [Live]' }), 'Song \\[Live\\]');
  });

  it('/loop cycles off → song → queue → off, or takes a mode', async () => {
    ({ engine, discord } = setup());
    assert.equal((await run('/loop')).reply, 'Repeating this song.');
    assert.equal((await run('/loop')).reply, 'Repeating the queue.');
    assert.equal((await run('/loop')).reply, 'Repeat off.');
    assert.equal((await run('/loop queue')).reply, 'Repeating the queue.');
    assert.equal((await run('/loop sometimes')).ok, false);
  });

  it('repeat song replays the same song at its end; a skip still moves on', async () => {
    ({ engine, discord } = setup());
    await fill();
    const first = engine.currentTrack.id;
    await run('/loop track');
    engine.seek(engine.currentTrack.duration - 1);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal(engine.currentTrack.id, first);
    assert.equal(engine.currentTrack.elapsed <= 1, true);
    await run('/skip');
    assert.notEqual(engine.currentTrack.id, first);
  });

  it('repeat queue puts finished and skipped songs back at the end', async () => {
    ({ engine, discord } = setup());
    await fill();
    const first = engine.currentTrack.title;
    await run('/loop queue');
    await run('/skip');
    assert.equal(engine.queue.at(-1).title, first);
    assert.equal(engine.queue.length, 3);
  });

  it('/shuffle, /remove and /clear work on the queue, with clear refusals', async () => {
    ({ engine, discord } = setup());
    assert.equal((await run('/shuffle')).ok, false);
    await fill();
    assert.match((await run('/shuffle')).reply, /Shuffled 3 songs/);
    const second = engine.queue[1].title;
    assert.equal((await run('/remove 2')).reply, `Removed "${second}".`);
    assert.equal((await run('/remove 9')).ok, false);
    assert.equal((await run('/remove two')).ok, false);
    assert.equal((await run('/clear')).reply, 'Cleared 2 songs from the queue.');
    await engine.enqueue('lofi', 'Sam');
    assert.match((await run('/queue')).card.footer, /^1 song ·/);
    assert.equal((await run('/clear')).reply, 'Cleared 1 song from the queue.');
    assert.equal(engine.queue.length, 0);
  });

  it('/seek takes seconds or m:ss; /previous goes back', async () => {
    ({ engine, discord } = setup());
    await fill();
    assert.equal((await run('/seek 1:30')).reply, 'Jumped to 1:30.');
    assert.equal(engine.currentTrack.elapsed, 90);
    assert.equal((await run('/seek soon')).ok, false);
    const first = engine.currentTrack.title;
    await run('/skip');
    assert.equal((await run('/previous')).reply, `Back to: ${first}.`);
  });

  it('/nowplaying, /queue and /help come with cards', async () => {
    ({ engine, discord } = setup());
    assert.equal((await run('/nowplaying')).card, undefined);
    await fill();
    const np = await run('/nowplaying');
    assert.equal(np.card.title, 'Now playing');
    assert.match(np.card.description, /●/);
    assert.match(np.card.footer, /3 in queue · Repeat off/);
    assert.match((await run('/queue')).card.description, /`1\.` Midnight Overpass/);
    assert.match((await run('/help')).card.description, /\/shuffle/);
  });

  it('formats and parses times', () => {
    assert.equal(formatTime(75), '1:15');
    assert.equal(formatTime(3725), '1:02:05');
    assert.equal(parseTime('90'), 90);
    assert.equal(parseTime('1:30'), 90);
    assert.equal(parseTime('1:02:03'), 3723);
    assert.equal(parseTime('1:2:3:4'), null);
    assert.equal(progressBar(0, 100).indexOf('●'), 0);
    assert.equal(progressBar(100, 100).at(-1), '●');
  });
});

describe('Discord rendering', () => {
  it('turns cards into embeds, accepting only https thumbnails and trimming to Discord limits', () => {
    const embed = toEmbed({ title: 'T', description: 'x'.repeat(5000), thumbnail: 'http://insecure/a.jpg', accent: 'spotify', footer: 'f' });
    assert.equal(embed.color, 0x1db954);
    assert.equal(embed.description.length, 4096);
    assert.equal(embed.thumbnail, undefined);
    assert.equal(toEmbed({ description: 'no' }, { error: true }).color, 0xed4245);
    assert.deepEqual(toEmbed({ thumbnail: 'https://i.ytimg.com/a.jpg' }).thumbnail, { url: 'https://i.ytimg.com/a.jpg' });
  });

  it('shows play/pause and repeat on the panel buttons, and disables what Spotify controls', () => {
    const base = { activeSource: 'QUEUE', isPlaying: true, loopMode: 'off', queue: [{}, {}] };
    const [row] = panelButtons(base);
    assert.deepEqual(row.components.map((b) => b.custom_id), ['fleetsound:previous', 'fleetsound:toggle', 'fleetsound:skip', 'fleetsound:shuffle', 'fleetsound:loop']);
    assert.equal(row.components[1].emoji.name, '⏸️');
    assert.equal(panelButtons({ ...base, loopMode: 'track' })[0].components[4].emoji.name, '🔂');
    assert.equal(panelButtons({ ...base, loopMode: 'queue' })[0].components[4].style, 1);
    const spotify = panelButtons({ ...base, activeSource: 'SPOTIFY_CONNECT' })[0].components;
    assert.deepEqual(spotify.map((b) => b.disabled), [true, false, true, true, true]);
  });

  it('changes the panel key for real changes only, not for the clock', () => {
    const state = { currentTrack: { id: 'a', elapsed: 1 }, isPlaying: true, loopMode: 'off', volume: 75, queue: [] };
    const key = panelKey(state);
    assert.equal(panelKey({ ...state, currentTrack: { id: 'a', elapsed: 99 } }), key);
    assert.notEqual(panelKey({ ...state, isPlaying: false }), key);
    assert.equal(panelKey({ ...state, currentTrack: null }), '');
  });
});
