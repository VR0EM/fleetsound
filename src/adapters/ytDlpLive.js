import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';

import { UserError } from '../core/errors.js';
import { Gate } from '../core/gate.js';
import { cleanTrack } from '../core/titles.js';

const run = promisify(execFile);

/** yt-dlp's JSON, or a clear error instead of a SyntaxError if it ever prints something else. */
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new UserError('yt-dlp returned something unexpected; try again.');
  }
}

/** `input` as a URL if it is a YouTube link, else null: only those reach yt-dlp as links, the rest is a search. */
function youTubeUrl(input) {
  try {
    const url = new URL(input);
    return /^https?:$/.test(url.protocol) && /^((www|m|music)\.)?(youtube\.com|youtu\.be)$/.test(url.hostname) ? url : null;
  } catch {
    return null;
  }
}

/** A YouTube playlist page (youtube.com/playlist?list=…); a video inside a playlist stays one video. */
export function isYouTubePlaylist(input) {
  const url = youTubeUrl(input);
  return url?.pathname === '/playlist' && url.searchParams.has('list');
}

/** The playlist a YouTube video was opened from (watch?v=…&list=…), else the link as it is. */
export function playlistBehind(input) {
  const list = youTubeUrl(input)?.searchParams.get('list');
  return list && !list.startsWith('RD') ? `https://www.youtube.com/playlist?list=${encodeURIComponent(list)}` : input; // RD: a mix, made up on the spot
}

export const MAX_PLAYLIST_TRACKS = 100;
// A playing track is kept in memory (for instant seeks), about 70 MB per hour of audio.
// Two hours keeps the current plus the preloaded track well inside the 512 MB container.
export const MAX_TRACK_SECONDS = 2 * 60 * 60;

// A lookup's result lets the first download skip a second lookup (about 1 s instead of
// 3 s, measured). It holds signed media URLs that expire after hours, so keep it briefly,
// and only for a few tracks: each one is about 0.6 MB.
const INFO_TTL_MS = 30 * 60 * 1000;
const INFO_MAX = 8;

// Searches look at the top results and take the first one that passes PLAYABLE (with
// --max-downloads 1): the top hit for "lofi" is often a 24/7 livestream, which would
// otherwise download forever into memory. Costs nothing extra for ordinary songs.
export const SEARCH_DEPTH = 5;
const SEARCH_RESULTS = 12; // for a list to choose from, in the Web UI
export const PLAYABLE = '!is_live & duration <=? 7200';
// Whatever a link turns into, yt-dlp only talks to YouTube: never to another site, or to
// something on the network FleetSound runs in.
const ONLY_YOUTUBE = ['--ies', 'youtube.*'];
// Every lookup is a yt-dlp process of about 50 MB: a few at once, a short line, then "busy".
const LOOKUPS_AT_ONCE = 3;
const LOOKUPS_WAITING = 20;
const LOOKUPS_EACH = 8; // of one person, so there is always room for someone else
const MAX_DOWNLOADS_REACHED = 101; // yt-dlp's exit code once --max-downloads is hit

// With a cookies.txt, yt-dlp is signed in as its owner: Watch later, liked videos and the
// history are theirs, not for everyone who can queue a song.
const PRIVATE_LISTS = /^(WL|LL|LM|HL)$/i;

/**
 * The yt-dlp target for a user's input: a YouTube video or playlist, or a search. A link is
 * written anew from the id in it, never passed on as it came: yt-dlp reads
 * "http://youtube.com\@other.host" as other.host, and youtube.com/browse/VLWL as Watch later.
 */
export function targetFor(input) {
  const url = youTubeUrl(input);
  if (!url) return `ytsearch${SEARCH_DEPTH}:${input}`;
  const inPath = url.hostname.endsWith('youtu.be') ? /^\/([^/]+)/ : /^\/(?:shorts|live|embed|v)\/([^/]+)/;
  const id = url.pathname === '/watch' ? url.searchParams.get('v') : url.pathname.match(inPath)?.[1];
  if (/^[\w-]{11}$/.test(id ?? '')) return `https://www.youtube.com/watch?v=${id}`;
  const list = isYouTubePlaylist(input) ? url.searchParams.get('list') : '';
  if (PRIVATE_LISTS.test(list)) throw new UserError('That is a private YouTube list. Share a public playlist or a video instead.');
  if (/^[\w-]+$/.test(list)) return `https://www.youtube.com/playlist?list=${list}`;
  throw new UserError('That YouTube link is not a video or a playlist.');
}

// The first YouTube result for a song is often its video, with an intro or a story around
// the music. YouTube Music has the song itself, so searches look there first.
const STUDIO_SLACK_S = 5; // a song's length may differ this much from what Spotify says
const STUDIO_DEPTH = 2;
// For a song YouTube keeps refusing: another upload of it, that may differ this much in length.
const OTHER_SLACK_S = 15;
const OTHER_VERSIONS = 2;
const studioTarget = (query) => `https://music.youtube.com/search?q=${encodeURIComponent(query)}#songs`;

/** Words to compare by: no accents, apostrophes or capitals. */
const words = (text = '') => text.normalize('NFD').replace(/[\p{M}'’]/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const FILLER = new Set(['official', 'audio', 'lyrics', 'song', 'by', 'ft', 'feat']);

/**
 * Whether a song from YouTube Music is what `query` asks for: it has every word (so not for
 * "… live" or "… remix" when it is neither), and the query names its artist or is its whole
 * title. Anything vaguer ("lofi beats") is better left to YouTube's own search.
 */
export function isSongFor(query, { title, artist }) {
  const asked = words(query).filter((w) => !FILLER.has(w));
  const by = words(artist);
  const name = words(title?.replace(/[([](feat|ft)\.?\s[^)\]]*[)\]]/i, ''));
  const known = new Set([...words(title), ...by]);
  return asked.length > 0 && asked.every((w) => known.has(w)) && (by.some((w) => asked.includes(w)) || (asked.length > 1 && asked.join(' ') === name.join(' ')));
}

/** The playable videos in a flat listing (a playlist, a mix, a search), without looking each one up. */
const songsIn = (listing) =>
  (listing.entries ?? [])
    .filter((e) => e.id && e.duration && e.duration <= MAX_TRACK_SECONDS && !e.live_status?.includes('live'))
    .map((e) => ({
      title: e.title,
      artist: e.channel || e.uploader || 'YouTube',
      duration: Math.round(e.duration),
      thumbnail: e.thumbnails?.at(-1)?.url,
      sourceUrl: `https://www.youtube.com/watch?v=${e.id}`,
    }));

/** A video that was looked up, as a song. */
const asSong = (video) => ({
  title: video.title,
  artist: video.artist || video.uploader || video.channel || 'YouTube',
  duration: Math.round(video.duration),
  thumbnail: video.thumbnail,
  sourceUrl: video.webpage_url,
});

/** Real yt-dlp: resolves queries to tracks, and streams a track's audio. */
export class YtDlpLive {
  constructor(eventBus, cookiesPath = '/data/cookies.txt', binary = 'yt-dlp') {
    this.eventBus = eventBus;
    this.cookiesPath = cookiesPath;
    this.binary = binary;
    this.ytDlpVersion = 'unknown';
    this.lastCookieError = false;
    this.lookups = new Gate(LOOKUPS_AT_ONCE, LOOKUPS_WAITING, 'FleetSound is busy looking up songs. Try again in a moment.', LOOKUPS_EACH);
    this.infos = new Map(); // track id -> { json, at }, see INFO_TTL_MS
  }

  async init() {
    try {
      const { stdout } = await run(this.binary, ['--version'], { timeout: 10_000 });
      this.ytDlpVersion = stdout.trim();
      this.eventBus.log('yt-dlp', `yt-dlp ${this.ytDlpVersion} ready.`, 'success');
    } catch {
      this.eventBus.log('yt-dlp', `"${this.binary}" not found: playback will fail.`, 'error');
    }
  }

  #hasCookies() {
    return fs.existsSync(this.cookiesPath);
  }

  getStatus() {
    // One stat, guarded: the file can be replaced at any moment, and this runs every second.
    let mtime = null;
    try {
      mtime = fs.statSync(this.cookiesPath).mtime;
    } catch {
      // no cookies.txt
    }
    const cookieStatus = !mtime ? 'none' : this.lastCookieError ? 'expired' : 'valid_premium';
    const cookiesUpdatedAt = mtime ? mtime.toLocaleTimeString('en-GB', { hour12: false }) : null;
    return { cookieStatus, cookiesPath: this.cookiesPath, cookiesUpdatedAt, ytDlpVersion: this.ytDlpVersion, adFree: true };
  }

  setCookieStatus() {
    throw new UserError('In production the cookie status comes from the cookies.txt file itself.');
  }

  /** Shared arguments. The cookies file is read on every call, so replacing it needs no restart. */
  #baseArgs({ filter = PLAYABLE } = {}) {
    const cookieArgs = this.#hasCookies() ? ['--cookies', this.cookiesPath] : [];
    const filterArgs = filter ? ['--match-filter', filter, '--max-downloads', '1'] : [];
    return [...ONLY_YOUTUBE, '--no-playlist', '--no-warnings', '-f', 'bestaudio/best', ...filterArgs, ...cookieArgs];
  }

  /** Runs a lookup for `who`, once there is room for it. */
  #run(args, who, options) {
    return this.lookups.run(() => run(this.binary, args, options), who);
  }

  async #ytDlp(args, who, options) {
    try {
      const { stdout } = await this.#run([...this.#baseArgs(options), ...args], who, {
        timeout: 45_000,
        maxBuffer: 32 * 1024 * 1024,
      });
      this.lastCookieError = false;
      return stdout;
    } catch (err) {
      if (err instanceof UserError) throw err; // too busy: yt-dlp was not even asked
      if (err.code === MAX_DOWNLOADS_REACHED) return err.stdout; // found one: not an error
      const reason = String(err.stderr || err.message).trim().split('\n').pop();
      if (/sign in|cookies/i.test(reason) && this.#hasCookies()) this.lastCookieError = true;
      this.eventBus.log('yt-dlp', reason, 'error');
      throw new UserError(`yt-dlp could not resolve that: ${reason.replace(/^ERROR:\s*/, '')}`);
    }
  }

  #track(fields, requestedBy, origin, bitrate) {
    return {
      id: crypto.randomUUID().slice(0, 8),
      elapsed: 0,
      requestedBy,
      origin,
      ...fields,
      streamInfo: { engine: 'yt-dlp + ffmpeg', bitrate, adFree: true, usedCookies: this.#hasCookies() },
    };
  }

  /**
   * A track that is searched on YouTube only when it plays: instant to queue, which
   * matters for a 50-song Spotify playlist. Title, artist and duration come from Spotify.
   */
  searchTrack({ title, artist, duration, query, thumbnail }, requestedBy) {
    return this.#track({ title, artist, duration, thumbnail, sourceUrl: targetFor(query) }, requestedBy, 'spotify_matched', 'best audio');
  }

  /** A saved song (a favourite, or from a playlist) as a track again: looked up only when it plays. */
  savedTrack({ title, artist, duration, thumbnail, sourceUrl }, requestedBy) {
    const target = sourceUrl || targetFor(`${artist} ${title}`);
    return this.#track({ title, artist, duration, thumbnail, sourceUrl: target }, requestedBy, 'favorite', 'best audio');
  }

  /** A YouTube playlist as tracks (with its `name`), without resolving each video up front. */
  async #resolvePlaylist(url, requestedBy, origin, max) {
    // A flat listing (entries only, filtered below), so no per-video filter or download limit.
    const info = parseJson(
      await this.#ytDlp(['--flat-playlist', '--playlist-end', String(max), '--dump-single-json', '--', targetFor(url)], requestedBy, { filter: null })
    );
    const tracks = songsIn(info).map((song) => this.#track(song, requestedBy, origin, 'best audio'));
    if (!tracks.length) throw new UserError('That playlist has no playable videos.');
    this.eventBus.log('yt-dlp', `Playlist "${info.title}": ${tracks.length} videos for ${requestedBy}.`, 'info');
    return Object.assign(tracks, { name: info.title || 'YouTube playlist' });
  }

  /**
   * Songs related to `seed`, for autoplay: YouTube's own mix for its video (found by name
   * first when the song came from Spotify). A mix listing takes about 2 s.
   */
  async related(seed) {
    let id = seed.sourceUrl?.match(/[?&]v=([\w-]{11})/)?.[1];
    if (!id) id = (await this.resolveQuery(`${seed.artist} ${seed.title}`, 'Autoplay')).sourceUrl?.match(/[?&]v=([\w-]{11})/)?.[1];
    if (!id) return [];
    // Without --no-playlist: a watch link with a mix list is the mix.
    const { stdout } = await this.#run(
      [
        ...ONLY_YOUTUBE, '--no-warnings', '--flat-playlist', '--playlist-end', '12', '--dump-single-json',
        ...(this.#hasCookies() ? ['--cookies', this.cookiesPath] : []),
        '--', `https://www.youtube.com/watch?v=${id}&list=RD${id}`,
      ],
      'Autoplay',
      { timeout: 45_000, maxBuffer: 8 * 1024 * 1024 }
    );
    return songsIn(parseJson(stdout))
      .filter((song) => !song.sourceUrl.endsWith(id))
      .map((song) => this.#track(song, 'Autoplay', 'autoplay', 'best audio'));
  }

  /** What YouTube finds for `query`, in one listing: no video is looked up. */
  async #videos(query, who) {
    const args = ['--flat-playlist', '--dump-single-json', '--', `ytsearch${SEARCH_RESULTS}:${query}`];
    return songsIn(parseJson(await this.#ytDlp(args, who, { filter: null })));
  }

  /** What there is for `query`, to choose from: the song itself first when YouTube Music has it (`studio`), then YouTube's videos. */
  async search(query, who) {
    const [song, videos] = await Promise.all([this.#studioVersion(query, who).catch(() => null), this.#videos(query, who)]);
    if (!song?.duration || song.duration > MAX_TRACK_SECONDS) return videos;
    const studio = { ...asSong(song), studio: true };
    return [studio, ...videos.filter((v) => v.sourceUrl !== studio.sourceUrl)];
  }

  /** Other uploads of a song that YouTube refuses: about as long, and with every word of its name. */
  async #otherVersions({ title, artist, duration, sourceUrl, requestedBy }) {
    const song = cleanTrack({ title, artist });
    const name = words(song.title);
    const isIt = (v) => v.sourceUrl !== sourceUrl && Math.abs(v.duration - duration) <= OTHER_SLACK_S && name.every((w) => words(v.title).includes(w));
    if (!name.length || !duration) return [];
    return (await this.#videos(`${song.artist} ${song.title}`, requestedBy)).filter(isIt).slice(0, OTHER_VERSIONS);
  }

  /** The song itself on YouTube Music, as yt-dlp describes it, or null: then YouTube's own search is next. */
  async #studioVersion(query, who) {
    if (/^\w+:\/\//.test(query)) return null;
    const args = [...this.#baseArgs(), '--playlist-end', '1', '--dump-json', '--', studioTarget(query)];
    const { stdout } = await this.#run(args, who, { timeout: 15_000, maxBuffer: 32 * 1024 * 1024 }).catch((err) => {
      if (err instanceof UserError) throw err; // too busy
      return err;
    });
    try {
      const song = JSON.parse(stdout);
      return isSongFor(query, { title: song.title, artist: song.artist || song.channel }) ? song : null;
    } catch {
      return null; // nothing found, or YouTube Music did not answer
    }
  }

  /** One track for a search or video link, or an array of tracks for a playlist link (`max` at most). */
  async resolveQuery(query, requestedBy, origin = 'youtube', max = MAX_PLAYLIST_TRACKS) {
    const trimmed = String(query || '').trim();
    if (!trimmed) throw new UserError('Query or URL cannot be empty.');
    if (isYouTubePlaylist(trimmed)) return this.#resolvePlaylist(trimmed, requestedBy, origin, max);

    const target = targetFor(trimmed);
    let video = target.startsWith('ytsearch') ? await this.#studioVersion(trimmed, requestedBy) : null;
    if (!video) {
      // One JSON line per video that passed the filter; --max-downloads 1 stops at the first.
      const firstLine = (await this.#ytDlp(['--dump-json', '--', target], requestedBy)).split('\n').find((line) => line.trim());
      video = firstLine && parseJson(firstLine);
    }
    if (!video) throw new UserError(`No playable result for "${trimmed}" (livestreams and videos over 2 hours are skipped).`);
    if (video.is_live || !video.duration) throw new UserError('Live streams are not supported yet.');
    if (video.duration > MAX_TRACK_SECONDS) throw new UserError('That video is longer than 2 hours, which FleetSound does not play.');

    const kbps = Math.round(video.abr || 0);
    const track = this.#track(
      asSong(video),
      requestedBy,
      origin,
      kbps ? `${kbps}kbps ${video.acodec || ''}`.trim() : video.acodec || 'audio'
    );
    this.infos.set(track.id, { json: JSON.stringify(video), at: Date.now() });
    if (this.infos.size > INFO_MAX) this.infos.delete(this.infos.keys().next().value);
    this.eventBus.log('yt-dlp', `Resolved "${track.title}" (${track.streamInfo.bitrate}) for ${requestedBy}.`, 'info');
    return track;
  }

  /** A file with this track's lookup result, used once; null when there is none (or it is old). */
  #takeInfoFile(track) {
    const info = this.infos.get(track.id);
    this.infos.delete(track.id);
    if (!info || Date.now() - info.at > INFO_TTL_MS) return null;
    const file = path.join(os.tmpdir(), `fleetsound-${track.id}.info.json`);
    try {
      fs.writeFileSync(file, info.json);
      return file;
    } catch (err) {
      // A full disk, most likely: look the song up again instead (thrown from here, it would end the process).
      this.eventBus.log('yt-dlp', `Could not write ${file}: ${err.message}`, 'warn');
      fs.rmSync(file, { force: true });
      return null;
    }
  }

  /**
   * The track's audio as { stdout, kill }. yt-dlp does the downloading itself (headers,
   * signatures, throttling), so YouTube changes only need a yt-dlp update.
   * YouTube refuses a download now and then (HTTP 403); a fresh yt-dlp run gets a new
   * URL and usually works, so a run that fails before any audio is retried.
   * A song still to be searched (from Spotify) is first looked for on YouTube Music, by its
   * length, and only then among all videos. One that YouTube keeps refusing is played from
   * another upload, when there is one.
   */
  stream(track, attempts = 3) {
    const stdout = new PassThrough();
    let child;
    let killed = false;

    const wanted = track.duration && track.sourceUrl.match(/^ytsearch\d*:(.+)$/s)?.[1];
    const length = `!is_live & duration>=${Math.round(track.duration) - STUDIO_SLACK_S} & duration<=${Math.round(track.duration) + STUDIO_SLACK_S}`;

    let others = null; // other uploads, once this one was refused

    /** After the last try: another upload, or the end. */
    const giveUp = async (reason) => {
      others ??= await this.#otherVersions(track).catch(() => []);
      if (killed) return;
      const other = others.shift();
      if (other) {
        this.eventBus.log('yt-dlp', `${reason}; playing another version of "${track.title}".`, 'warn');
        return start(1, { url: other.sourceUrl });
      }
      this.eventBus.log('yt-dlp', reason, 'error');
      stdout.end();
    };

    const start = (left, { infoFile = null, studio = 0, url = track.sourceUrl } = {}) => {
      let bytes = 0;
      let lastError = '';
      // The first try reuses the lookup if there is one; retries always look up afresh.
      const target = infoFile ? ['--load-info-json', infoFile]
        : studio ? ['--playlist-end', String(STUDIO_DEPTH), '--', studioTarget(wanted)]
          : ['--', url];
      child = spawn(this.binary, [...this.#baseArgs(studio ? { filter: length } : {}), '--quiet', '-o', '-', ...target], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      // The lookup file goes once yt-dlp is done, or never started.
      if (infoFile) for (const event of ['close', 'error']) child.once(event, () => fs.rm(infoFile, { force: true }, () => {}));
      child.stdout.on('error', () => {}); // a late error after kill() destroyed the pipe
      child.stdout.on('data', (chunk) => (bytes += chunk.length));
      child.stdout.pipe(stdout, { end: false });
      child.stderr.on('data', (chunk) => (lastError = String(chunk).trim().split('\n').pop().slice(0, 300)));
      let finished = false;
      const finish = (code) => {
        if (finished || killed) return;
        finished = true;
        const ok = code === 0 || code === MAX_DOWNLOADS_REACHED;
        // Not on YouTube Music (ok, but no audio): on to the videos. Refused: once more first.
        if (studio && bytes === 0) return start(left, { studio: ok ? 0 : studio - 1 });
        if (!ok && bytes === 0 && left > 1) {
          this.eventBus.log('yt-dlp', `${lastError || 'Download failed'}; retrying "${track.title}".`, 'warn');
          return start(left - 1);
        }
        const reason = lastError || `yt-dlp exited with ${code}`;
        if (!ok && bytes === 0) return giveUp(reason);
        if (!ok) this.eventBus.log('yt-dlp', reason, 'error');
        else if (bytes === 0) this.eventBus.log('yt-dlp', `No playable YouTube match for "${track.title}" (livestreams and videos over 2 hours are skipped).`, 'warn');
        stdout.end();
      };
      // A failed spawn (yt-dlp missing) may emit "error" without "close": end either way.
      child.on('error', (err) => {
        lastError = `yt-dlp failed to start: ${err.message}`;
        finish(-1);
      });
      child.on('close', finish);
    };
    const infoFile = this.#takeInfoFile(track);
    start(attempts, { infoFile, studio: wanted && !infoFile ? 2 : 0 });

    return {
      stdout,
      kill(signal) {
        killed = true;
        child.kill(signal);
        stdout.destroy();
      },
    };
  }
}
