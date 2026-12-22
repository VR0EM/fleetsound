import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { EventBus } from '../src/core/eventBus.js';
import { YtDlpLive, isSongFor, isYouTubePlaylist } from '../src/adapters/ytDlpLive.js';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fleetsound-'));

describe('yt-dlp streaming', () => {
  it('recognizes playlist pages but keeps a video inside a playlist a single video', () => {
    assert.equal(isYouTubePlaylist('https://www.youtube.com/playlist?list=PL123'), true);
    assert.equal(isYouTubePlaylist('https://www.youtube.com/watch?v=abc&list=PL123'), false);
    assert.equal(isYouTubePlaylist('https://example.com/playlist?list=PL123'), false);
  });

  it('retries a download that YouTube refuses before any audio arrives', async () => {
    const dir = tmpDir();
    const counter = path.join(dir, 'runs');
    const fake = path.join(dir, 'yt-dlp');
    // Fails with a 403 on the first run, then streams "audio".
    fs.writeFileSync(fake, `#!/bin/sh\necho x >> "${counter}"\nif [ "$(wc -l < "${counter}")" -lt 2 ]; then echo "ERROR: HTTP Error 403: Forbidden" >&2; exit 1; fi\nprintf audio\n`, { mode: 0o755 });

    const eventBus = new EventBus();
    const source = new YtDlpLive(eventBus, path.join(dir, 'no-cookies.txt'), fake).stream({ title: 'Song', sourceUrl: 'ytsearch1:song' });
    let out = '';
    for await (const chunk of source.stdout) out += chunk;

    assert.equal(out, 'audio');
    assert.equal(fs.readFileSync(counter, 'utf8').trim().split('\n').length, 2);
    assert.match(eventBus.logs.find((l) => l.level === 'warn').message, /403.*retrying "Song"/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('the song itself, from YouTube Music', () => {
  /** A yt-dlp that logs its last argument and runs `body` (sh), with $last as that argument. */
  function fakeYtDlp(body) {
    const dir = tmpDir();
    const fake = path.join(dir, 'yt-dlp');
    fs.writeFileSync(fake, `#!/bin/sh\nfor last; do :; done\necho "$last" >> "${dir}/asked"\n${body}\n`, { mode: 0o755 });
    return { ytDlp: new YtDlpLive(new EventBus(), path.join(dir, 'none'), fake), asked: () => fs.readFileSync(`${dir}/asked`, 'utf8').trim().split('\n') };
  }
  const read = async (source) => {
    let out = '';
    for await (const chunk of source.stdout) out += chunk;
    return out;
  };
  const MUSIC = 'https://music.youtube.com/search?q=Band%20Hit#songs';
  const track = { title: 'Hit', duration: 200, sourceUrl: 'ytsearch5:Band Hit' };

  it('knows when a song is what someone asked for', () => {
    const song = { title: 'Candy Shop (feat. Olivia)', artist: '50 Cent, Olivia' };
    for (const query of ['50 cent candy shop', 'Candy Shop', 'candy shop 50 Cent official audio']) assert.equal(isSongFor(query, song), true, query);
    for (const query of ['50 cent candy shop live', '50 cent candy shop remix', 'candy', 'shop lofi', '']) assert.equal(isSongFor(query, song), false, query);
    assert.equal(isSongFor('beyonce im alone', { title: 'I’m Alone', artist: 'Beyoncé' }), true);
    assert.equal(isSongFor('lofi chill beats', { title: 'Lofi Rain Chill Beats for Sleep', artist: 'Zyra Music' }), false);
  });

  it('plays a song from Spotify from there, and a video only when it is not there', async () => {
    const found = fakeYtDlp('case "$last" in *music*) printf song; exit 101;; *) printf video;; esac');
    assert.equal(await read(found.ytDlp.stream(track)), 'song');
    assert.deepEqual(found.asked(), [MUSIC]);

    const missing = fakeYtDlp('case "$last" in *music*) exit 0;; *) printf video;; esac');
    assert.equal(await read(missing.ytDlp.stream(track)), 'video');
    assert.deepEqual(missing.asked(), [MUSIC, 'ytsearch5:Band Hit']);
  });

  it('asks once more when YouTube refuses it, and leaves a link as it is', async () => {
    const refused = fakeYtDlp('case "$last" in *music*) exit 1;; *) printf video;; esac');
    assert.equal(await read(refused.ytDlp.stream(track)), 'video');
    assert.deepEqual(refused.asked(), [MUSIC, MUSIC, 'ytsearch5:Band Hit']);

    const link = fakeYtDlp('printf video');
    await read(link.ytDlp.stream({ ...track, sourceUrl: 'https://www.youtube.com/watch?v=abcdefghijk' }));
    assert.deepEqual(link.asked(), ['https://www.youtube.com/watch?v=abcdefghijk']);
  });

  it('plays another upload of a song YouTube keeps refusing, but no other song', async () => {
    const entry = (id, title, duration) => ({ id, title, duration, channel: 'Band' });
    const listing = JSON.stringify({ entries: [entry('refusedrefu', 'Hit', 200), entry('longlonglon', 'Hit (1 hour)', 3600), entry('anotherothe', 'Other', 200), entry('lyricslyric', 'Band - Hit (Lyrics)', 203)] });
    const refused = { id: 'x', title: 'Band - Hit (Official Video)', artist: 'Band', duration: 200, sourceUrl: 'https://www.youtube.com/watch?v=refusedrefu' };
    const yt = fakeYtDlp(`case "$last" in ytsearch*) echo '${listing}';; *lyricslyric) printf lyrics;; *) exit 1;; esac`);
    assert.equal(await read(yt.ytDlp.stream(refused)), 'lyrics');
    assert.deepEqual(yt.asked().slice(-3), [refused.sourceUrl, 'ytsearch12:Band Hit', 'https://www.youtube.com/watch?v=lyricslyric']);
    assert.equal(yt.asked().length, 5, 'three tries, a search and the other one');

    const none = fakeYtDlp('exit 1');
    assert.equal(await read(none.ytDlp.stream(refused)), '');
    assert.equal(none.asked().length, 4);
  });

  it('searches there first for /play, and only for text', async () => {
    const json = (title, id) => JSON.stringify({ title, artist: 'Band', duration: 200, webpage_url: `https://www.youtube.com/watch?v=${id}` });
    const yt = fakeYtDlp(`case "$last" in *music*) echo '${json('Hit', 'song')}'; exit 101;; *) echo '${json('Band - Hit (Video)', 'video')}';; esac`);
    assert.equal((await yt.ytDlp.resolveQuery('band hit', 'Sam')).title, 'Hit');
    assert.equal((await yt.ytDlp.resolveQuery('band hit live', 'Sam')).title, 'Band - Hit (Video)');
    assert.equal((await yt.ytDlp.resolveQuery('https://youtu.be/abcdefghijk', 'Sam')).title, 'Band - Hit (Video)');
    assert.equal(yt.asked().filter((a) => a.includes('music')).length, 2);
  });
});
