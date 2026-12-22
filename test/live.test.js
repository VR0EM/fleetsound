import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { configProblems, loadConfig } from '../src/config.js';
import { EventBus } from '../src/core/eventBus.js';
import { UserError } from '../src/core/errors.js';
import { AudioEngine } from '../src/core/audioEngine.js';
import { YtDlpAdapter } from '../src/adapters/ytDlpAdapter.js';
import { SpotifyLive, parseEmbed, spotifyRef } from '../src/adapters/spotifyLive.js';
import { playlistBehind, targetFor } from '../src/adapters/ytDlpLive.js';
import { PassThrough } from 'node:stream';
import { PermissionsBitField } from 'discord.js';
import { bufferReady, ffmpegArgs } from '../src/adapters/voiceOutput.js';
import { COMMANDS, bringTo, panelChannel, seesChannel } from '../src/adapters/discordGateway.js';

/** Records what the engine asks of a real voice output. */
function fakeOutput() {
  const calls = [];
  return {
    calls,
    live: true,
    failNext: false,
    end: null,
    onEnd(fn) { this.end = fn; },
    async play(track, opts) {
      calls.push(['play', track.title, opts]);
      if (this.failNext) { this.failNext = false; throw new Error('stream gone'); }
    },
    preload(track) { if (track) calls.push(['preload', track.title]); },
    setVolume(volume) { calls.push(['setVolume', volume]); },
    pause() { calls.push(['pause']); },
    resume() { calls.push(['resume']); },
    stop() { calls.push(['stop']); },
    disconnect() { calls.push(['disconnect']); },
    isAudible: () => true,
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('AudioEngine with a live output', () => {
  let engine;
  afterEach(() => engine?.destroy());

  function setup() {
    const eventBus = new EventBus();
    const output = fakeOutput();
    engine = new AudioEngine({
      eventBus,
      ytDlp: new YtDlpAdapter(eventBus),
      spotify: new SpotifyLive(eventBus),
      output,
      config: { defaultVolume: 60 },
    });
    return { output, eventBus };
  }

  it('forgets the channel and who was there after leaving', () => {
    setup();
    engine.joinVoice('lounge');
    engine.setVoiceListeners(['Sam'], ['2'], ['https://cdn.example/s.webp']);
    engine.leaveVoice();
    assert.deepEqual(engine.getState().voiceChannel, { connected: false, name: null, listeners: [], avatars: [] });
  });

  it('starts outside voice and refuses to queue until the gateway joins a channel', async () => {
    setup();
    assert.equal(engine.getState().voiceChannel.connected, false);
    await assert.rejects(engine.enqueue('lofi', 'Sam'), UserError);
    engine.joinVoice('#music');
    assert.deepEqual(engine.getState().voiceChannel.listeners, []);
  });

  it('plays, advances when the stream ends, and keeps history', async () => {
    const { output } = setup();
    engine.joinVoice('#music');
    await engine.enqueue('lofi', 'Sam');
    await engine.enqueue('synthwave', 'Maya');
    assert.deepEqual(output.calls[0], ['play', 'Rain on the Window', { offset: 0, volume: 60 }]);

    output.end();
    assert.equal(engine.getState().currentTrack.title, 'Midnight Overpass');
    assert.equal(engine.getState().historyCount, 1);

    output.end();
    assert.equal(engine.getState().activeSource, 'IDLE');
    assert.deepEqual(output.calls.at(-1), ['stop']);
  });

  it('routes pause, resume, seek and volume to the stream', async () => {
    const { output } = setup();
    engine.joinVoice('#music');
    await engine.enqueue('lofi', 'Sam');

    engine.pause('Sam');
    engine.resume('Sam');
    engine.seek(42);
    assert.deepEqual(output.calls.slice(1, 4), [['pause'], ['resume'], ['play', output.calls[0][1], { offset: 42, volume: 60 }]]);

    engine.setVolume(30);
    assert.deepEqual(output.calls.at(-1), ['setVolume', 30], 'volume changes at once, without restarting');

    engine.pause('Sam');
    engine.seek(10);
    await tick();
    // The restarted stream must not start playing while paused.
    assert.deepEqual(output.calls.slice(-2), [['play', output.calls[0][1], { offset: 10, volume: 30 }], ['pause']]);
  });

  it('keeps the next track preloaded while a queue track plays, also after a skip', async () => {
    const { output } = setup();
    engine.joinVoice('#music');
    await engine.enqueue('lofi', 'Sam');
    await engine.enqueue('synthwave', 'Maya');
    await engine.enqueue('house', 'Alex');
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.deepEqual(output.calls.filter((c) => c[0] === 'preload').at(-1), ['preload', 'Midnight Overpass']);

    engine.skip('Sam');
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.deepEqual(output.calls.filter((c) => c[0] === 'preload').at(-1), ['preload', 'Golden Hour']);
  });

  it('skips a track whose stream fails and logs why', async () => {
    const { output, eventBus } = setup();
    engine.joinVoice('#music');
    output.failNext = true;
    await engine.enqueue('lofi', 'Sam');
    await engine.enqueue('synthwave', 'Sam');
    await tick();
    assert.equal(engine.getState().currentTrack.title, 'Midnight Overpass');
    assert.match(eventBus.logs.find((l) => l.level === 'error').message, /stream gone/);
  });

  it('disconnects the stream when leaving voice', () => {
    const { output } = setup();
    engine.joinVoice('#music');
    engine.leaveVoice();
    assert.deepEqual(output.calls.at(-1), ['disconnect']);
  });

  it('reports Spotify Connect as not available yet', () => {
    setup();
    assert.equal(engine.startSpotifyConnect().ok, false);
    assert.equal(engine.toggleSpotifyJam().ok, false);
  });
});

describe('Live adapter helpers', () => {
  it('hands yt-dlp a YouTube video or playlist, written anew; everything else is a search', () => {
    const video = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    for (const link of ['https://youtu.be/dQw4w9WgXcQ?t=30&list=WL', 'https://music.youtube.com/watch?v=dQw4w9WgXcQ', 'https://m.youtube.com/shorts/dQw4w9WgXcQ', 'https://www.youtube.com/live/dQw4w9WgXcQ', `${video}&list=WL&index=3`, `${video}#__youtubedl_smuggle=y`]) {
      assert.equal(targetFor(link), video, link);
    }
    assert.equal(targetFor('https://music.youtube.com/playlist?list=PL123&si=x'), 'https://www.youtube.com/playlist?list=PL123');
    for (const other of ['http://192.168.1.1/admin', 'https://evil-youtube.com/x', '--exec rm', 'file:///etc/passwd', 'https://consent.youtube.com/m?continue=http://192.168.1.1/']) {
      assert.equal(targetFor(other), `ytsearch5:${other}`);
    }
  });

  it("refuses other YouTube pages: the cookies' owner's own lists, and links that lead elsewhere", () => {
    for (const link of ['playlist?list=WL', 'playlist?list=ll']) {
      assert.throws(() => targetFor(`https://www.youtube.com/${link}`), /private YouTube list/, link);
    }
    // yt-dlp reads browse/VLWL as Watch later, the front page as recommendations, and "\@" as another host.
    for (const link of ['https://music.youtube.com/browse/VLWL', 'https://music.youtube.com/library', 'https://www.youtube.com/', 'https://www.youtube.com/feed/history', 'https://www.youtube.com/watch?list=WL', 'https://www.youtube.com/redirect?q=http://192.168.1.1/', 'http://www.youtube.com\\@192.168.1.1/x', 'https://www.youtube.com/%zz']) {
      assert.throws(() => targetFor(link), /not a video or a playlist/, link);
    }
  });

  it('finds the playlist a video was opened from, but not a mix', () => {
    assert.equal(playlistBehind('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL1-_a&index=2'), 'https://www.youtube.com/playlist?list=PL1-_a');
    for (const link of ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ', 'https://youtu.be/dQw4w9WgXcQ', 'https://elsewhere.test/watch?list=PL1', 'spotify:playlist:abc']) {
      assert.equal(playlistBehind(link), link);
    }
  });

  it('recognizes Spotify tracks, albums and playlists in links and URIs', () => {
    assert.deepEqual(spotifyRef('https://open.spotify.com/intl-nl/track/2cGxRwrMyEAp8dEbuZaVv6?si=x'), { type: 'track', id: '2cGxRwrMyEAp8dEbuZaVv6' });
    assert.deepEqual(spotifyRef('spotify:album:4m2880jivSbbyEGAKfITCa'), { type: 'album', id: '4m2880jivSbbyEGAKfITCa' });
    assert.deepEqual(spotifyRef('https://open.spotify.com/playlist/37i9dQZF1DX'), { type: 'playlist', id: '37i9dQZF1DX' });
    assert.equal(spotifyRef('https://open.spotify.com/artist/xyz'), null);
  });

  it('reads tracks from a Spotify embed page and skips unplayable ones', () => {
    const page = (entity) => `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { state: { data: { entity } } } } })}</script>`;
    const track = parseEmbed(page({ type: 'track', name: "Don't Stop Me Now", artists: [{ name: 'Queen' }], duration: 209000 }));
    assert.deepEqual(track.items, [{ title: "Don't Stop Me Now", artist: 'Queen', duration: 209, query: "Queen Don't Stop Me Now" }]);

    const list = parseEmbed(page({
      type: 'playlist',
      name: 'Mix',
      trackList: [
        { title: 'A', subtitle: 'X, Y', duration: 1000, isPlayable: true },
        { title: 'B', subtitle: 'Z', duration: 2000, isPlayable: false },
      ],
    }));
    assert.equal(list.name, 'Mix');
    assert.deepEqual(list.items.map((i) => i.query), ['X A']);
    assert.equal(parseEmbed('<html></html>'), null);
  });

  it('builds ffmpeg arguments: seek on input, 48 kHz stereo PCM out', () => {
    const args = ffmpegArgs({ offset: 61.9 });
    assert.equal(args[args.indexOf('-ss') + 1], '61');
    assert.equal(args[args.indexOf('-i') + 1], 'pipe:0');
    assert.deepEqual(args.slice(-7), ['-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1']);
    const pcm = ffmpegArgs({ pcm: { format: 's16le', rate: 44100, channels: 2 } });
    assert.equal(pcm.includes('-ss'), false);
    assert.equal(pcm[pcm.indexOf('-ar') + 1], '44100');
  });

  it('waits for a start buffer, an ended stream, or the timeout', async () => {
    const filling = new PassThrough({ highWaterMark: 1 << 20 });
    let ready = false;
    bufferReady(filling, 1000, 5000).then(() => (ready = true));
    filling.write(Buffer.alloc(500));
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(ready, false);
    filling.write(Buffer.alloc(600));
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(ready, true);

    const short = new PassThrough();
    short.end(Buffer.alloc(10));
    short.resume();
    await bufferReady(short, 1000, 5000); // a stream that ends early doesn't hang

    const t = Date.now();
    await bufferReady(new PassThrough(), 1000, 200);
    assert.ok(Date.now() - t < 500);
  });

  it('comes to whoever asks in the Web UI, but not away from another channel', async () => {
    const joined = [];
    const join = async (channel) => { joined.push(channel.name); };
    const lounge = { id: '1', name: 'lounge' };
    await assert.rejects(bringTo(undefined, { current: null, join }), { name: 'UserError', message: /Join a voice channel in Discord first/ });
    await assert.rejects(bringTo(lounge, { current: { id: '2', name: 'gaming' }, join }), { name: 'UserError', message: /already in gaming/ });
    assert.deepEqual(joined, []);
    assert.deepEqual(await bringTo(lounge, { current: null, join }), { ok: true, channel: 'lounge' });
    assert.deepEqual(await bringTo(lounge, { current: lounge, join }), { ok: true, channel: 'lounge' });
    assert.deepEqual(joined, ['lounge'], 'already there: nothing to do');
    await assert.rejects(bringTo(lounge, { current: null, join: async () => { throw new Error('Could not connect to voice channel lounge.'); } }), { name: 'UserError', message: /Could not connect to voice channel lounge. Is FleetSound allowed/ });
  });

  it('puts the panel where it is used, unless it can not post there', () => {
    const used = (...rights) => ({ channel: 'private', member: { voice: { channel: 'lounge' } }, appPermissions: new PermissionsBitField(rights) });
    const all = ['ViewChannel', 'SendMessages', 'EmbedLinks'];
    assert.equal(panelChannel(used(...all), 'music'), 'private');
    assert.equal(panelChannel(used('SendMessages'), 'music'), 'music', 'stays');
    assert.equal(panelChannel(used(), null), 'lounge', "the voice channel's own chat");
    assert.equal(panelChannel({ channel: 'private' }, 'music'), 'private', 'Discord did not say');
  });

  it('shows a voice channel to who is in it and who Discord shows it to', () => {
    const may = { friend: true, stranger: false, everyone: false };
    const channel = {
      members: new Map([['inside', {}]]),
      guild: { members: { cache: new Map([['friend', 'friend'], ['stranger', 'stranger']]) }, roles: { everyone: 'everyone' } },
      permissionsFor: (who) => ({ has: () => may[who] }),
    };
    const sees = (id) => seesChannel(channel, id);
    assert.deepEqual(['inside', 'friend', 'stranger', 'unknown', undefined].map(sees), [true, true, false, false, false]);
    may.everyone = true;
    assert.equal(sees('unknown'), true, 'an open channel');
  });

  it('registers the documented slash commands', () => {
    assert.deepEqual(COMMANDS.map((c) => c.name), [
      'play', 'skip', 'previous', 'pause', 'resume', 'seek', 'nowplaying', 'queue',
      'shuffle', 'loop', 'remove', 'clear', 'volume', 'stop', 'autoplay', 'turns', 'secret', 'join', 'leave',
      'sound', 'soundboard', 'intro', 'outro', 'like', 'favorites', 'playlist', 'note', 'recap', 'help',
    ]);
  });

  it('requires a bot token and guild id in production only', () => {
    assert.deepEqual(configProblems(loadConfig({})), []);
    assert.equal(configProblems(loadConfig({ FLEETSOUND_MODE: 'production' })).length, 2);
    const ok = loadConfig({ FLEETSOUND_MODE: 'production', DISCORD_BOT_TOKEN: 't', DISCORD_GUILD_ID: '123456789012345678' });
    assert.deepEqual(configProblems(ok), []);
  });
});

describe('AudioEngine clock with an output that knows the position', () => {
  it('shows what was heard, not seconds counted while the next song buffers', async () => {
    const eventBus = new EventBus();
    let heard = null;
    const output = { ...fakeOutput(), position: (id) => (heard && heard.id === id ? heard.at : null) };
    const engine = new AudioEngine({ eventBus, ytDlp: new YtDlpAdapter(eventBus), spotify: new SpotifyLive(eventBus), output });
    try {
      engine.joinVoice('#music');
      await engine.enqueue('lofi', 'Sam');
      const ticks = [];
      eventBus.subscribe((event, payload) => event === 'tick' && ticks.push(payload));
      await new Promise((resolve) => setTimeout(resolve, 1100));
      assert.equal(engine.getState().currentTrack.elapsed, 0, 'still buffering: no time passes');
      heard = { id: engine.currentTrack.id, at: 12.345 };
      assert.equal(engine.getState().currentTrack.elapsed, 12.35);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      assert.deepEqual(ticks.at(-1), { id: heard.id, elapsed: 12.35, isPlaying: true });
    } finally {
      engine.destroy();
    }
  });
});
