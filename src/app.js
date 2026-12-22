import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { EventBus } from './core/eventBus.js';
import { AdminOnlyError, UserError } from './core/errors.js';
import { Gate } from './core/gate.js';
import { AudioEngine, shuffled, veiled } from './core/audioEngine.js';
import { YtDlpAdapter } from './adapters/ytDlpAdapter.js';
import { playlistBehind } from './adapters/ytDlpLive.js';
import { SpotifyAdapter } from './adapters/spotifyAdapter.js';
import { COMMAND_HELP, DiscordAdapter } from './adapters/discordAdapter.js';
import { createAuth } from './auth.js';
import { Features } from './features.js';
import { keepState, loadState, openHistory } from './store.js';
import { coverOf, Diary } from './recap.js';
import { statistics } from './stats.js';
import { Notes } from './notes.js';
import { MAX_SONGS, Playlists } from './playlists.js';
import { MAX_UPLOAD_BYTES, SimSoundLibrary, SoundLibrary, Soundboard } from './sounds.js';
import { Profiles, songKey } from './profiles.js';
import { Lyrics, SimLyrics } from './lyrics.js';
import { Search } from './search.js';
import { Suggestions } from './suggest.js';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');
export const VERSION = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
const MAX_BODY_BYTES = 64 * 1024;
// An upload waits in memory (up to 5 MB) until it is a sound: only a few at a time.
const UPLOADS_AT_ONCE = 3;
const PLAYS_PER_PAGE = 100;
// A stalled SSE client (a sleeping laptop, a dead proxy) is dropped before its buffer grows.
const SSE_MAX_BUFFERED_BYTES = 1024 * 1024;

// Defence in depth for the web UI: nothing loads from elsewhere, nothing frames it.
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy':
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

// ---------------------------------------------------------------------------
// Input validation: every request field passes through one of these.

function text(value, field, { max = 200, fallback } = {}) {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== 'string' || !value.trim()) {
    throw new UserError(`"${field}" must be a non-empty string.`);
  }
  if (value.length > max) throw new UserError(`"${field}" is longer than ${max} characters.`);
  return value.trim();
}

function oneOf(value, field, allowed) {
  if (!allowed.includes(value)) {
    throw new UserError(`"${field}" must be one of: ${allowed.join(', ')}.`);
  }
  return value;
}

function number(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new UserError(`"${field}" must be a number.`);
  }
  return value;
}

function flag(value, field) {
  if (typeof value !== 'boolean') throw new UserError(`"${field}" must be true or false.`);
  return value;
}

function isTimeZone(value) {
  try {
    return Boolean(new Intl.DateTimeFormat('en', { timeZone: value }));
  } catch {
    return false;
  }
}

const userName = (value, fallback) => text(value, 'user', { max: 40, fallback });
// A signed-in Discord member acts under their own name, whatever the request says.
const actor = (viewer, value, fallback) => viewer.name ?? userName(value, fallback);

// ---------------------------------------------------------------------------

function sendJson(res, status, data) {
  // Answers depend on who asks and on now: never stored along the way.
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
    // Also blocks cross-site form posts: browsers can't send JSON cross-origin without CORS.
    throw Object.assign(new UserError('Content-Type must be application/json.'), { statusCode: 415 });
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new UserError('Request payload too large.'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new UserError('Invalid JSON payload.');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new UserError('JSON body must be an object.');
  }
  return body;
}

/** An uploaded sound: raw audio bytes. Only types that no cross-site form can post (some systems call .ogg an application). */
async function readUpload(req) {
  if (!/^((audio|video)\/|application\/(ogg|octet-stream)\b)/.test(String(req.headers['content-type'] || ''))) {
    throw Object.assign(new UserError('Upload an audio file.'), { statusCode: 415 });
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_UPLOAD_BYTES) {
      throw Object.assign(new UserError(`Sounds can be at most ${MAX_UPLOAD_BYTES / 1048576} MB.`), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  if (!total) throw new UserError('The file is empty.');
  return Buffer.concat(chunks);
}

/** The simulated adapters, or in production the real ones (loaded lazily so the simulation needs no npm install). */
async function createAdapters(config, eventBus) {
  if (config.mode !== 'production') {
    return { ytDlp: new YtDlpAdapter(eventBus, config.ytCookiesPath), spotify: new SpotifyAdapter(eventBus), output: undefined };
  }
  const [{ YtDlpLive }, { SpotifyLive }, { VoiceOutput }] = await Promise.all([
    import('./adapters/ytDlpLive.js'),
    import('./adapters/spotifyLive.js'),
    import('./adapters/voiceOutput.js'),
  ]);
  const ytDlp = new YtDlpLive(eventBus, config.ytCookiesPath);
  await ytDlp.init();

  return {
    ytDlp,
    spotify: new SpotifyLive(eventBus),
    output: new VoiceOutput({ ytDlp, eventBus }),
  };
}

export async function createApp(config, { sseHeartbeatMs = 25_000 } = {}) {
  const eventBus = new EventBus();
  const { ytDlp, spotify, output } = await createAdapters(config, eventBus);
  const engine = new AudioEngine({ eventBus, ytDlp, spotify, output, config });
  const features = new Features({ eventBus });
  const diary = new Diary({
    eventBus,
    features,
    file: config.mode === 'production' ? openHistory(path.join(path.dirname(config.statePath), 'history.jsonl'), eventBus) : null,
  });
  eventBus.subscribe((event, payload) => {
    if (event === 'state') diary.observe(payload);
    if (event === 'tick') diary.heard(payload);
    if (event === 'skipped') diary.skipped(payload);
    if (event === 'pressed') diary.pressed(payload);
  });
  const library = config.mode === 'production' ? new SoundLibrary({ dir: config.soundsDir, eventBus }) : new SimSoundLibrary();
  const profiles = new Profiles({ eventBus });
  const notes = new Notes({ eventBus });
  const playlists = new Playlists({ eventBus });
  const lyrics = config.mode === 'production' ? new Lyrics({ enabled: config.lyrics, eventBus }) : new SimLyrics();
  const soundboard = new Soundboard({ library, output, engine, eventBus, profiles });
  eventBus.subscribe((event, payload) => {
    if (event === 'arrived') soundboard.playIntro(payload);
    if (event === 'left' && features.on('outros')) soundboard.playIntro(payload, 'outro');
  });
  /** What there is to say about a song when it plays: how often it did before, who picked it first, and its note. */
  const about = (track) => ({
    ...(features.on('facts') && diary.about(track)),
    ...(features.on('notes') && { note: notes.of(track) }),
  });
  // The simulation stays offline: only songs it knows.
  const suggestions = new Suggestions({ engine, diary, profiles, online: config.mode === 'production' && config.searchSuggestions });
  const search = new Search({ ytDlp });
  const discord = new DiscordAdapter({ engine, eventBus, diary, soundboard, profiles, suggestions, features, notes, playlists, about });
  const auth = createAuth(config);
  let store = null;
  if (config.mode === 'production') {
    const saved = loadState(config.statePath) ?? {};
    features.restore(saved.off);
    // Up to 1.4 the songs were saved with the rest: from there they move to the history file.
    diary.restore([...(saved.plays ?? []), ...diary.file.load()], { total: saved.total, moved: Boolean(saved.plays?.length) });
    notes.restore(saved.notes);
    playlists.restore(saved.playlists);
    profiles.restore(saved.profiles);
    soundboard.restore(saved.sounds);
    engine.restore(saved);
    // The queue and settings, everyone's intro and favourites, the notes and playlists, and what goes with the sounds.
    store = keepState(
      {
        persistent: () => ({
          ...engine.persistent(),
          off: features.persistent(),
          total: diary.total,
          notes: notes.persistent(),
          playlists: playlists.persistent(),
          profiles: profiles.persistent(),
          sounds: soundboard.persistent(),
        }),
      },
      eventBus,
      config.statePath
    );
  }
  const broadcast = output?.broadcast ?? null;
  const startedAt = Date.now();
  const sseClients = new Set();
  const uploads = new Gate(UPLOADS_AT_ONCE, 0, 'Other sounds are still being added. Try again in a moment.');
  /**
   * The engine's state as `viewer` may see it. A voice channel that Discord hides from
   * someone stays hidden here too, with who is in it. With the secret queue on, so does
   * who picked a song.
   */
  const stateFor = (viewer, state, sees = auth.seesVoice(viewer)) => ({
    ...veiled(state, viewer),
    voiceChannel: sees || !state.voiceChannel.connected ? state.voiceChannel : { connected: true, name: 'Private channel', listeners: [], avatars: [] },
  });
  // These go to every open Web UI, turned into text once for all who see the same. The other
  // events (who arrived, a session's recap) stay inside FleetSound.
  const SHARED_EVENTS = new Set(['tick', 'levels', 'sounds', 'sound', 'listeners', 'notice', 'playlists', ...(config.mode === 'simulation' ? ['discord'] : [])]);
  eventBus.subscribe((event, payload) => {
    if (!sseClients.size) return;
    if (event === 'features') return sseClients.forEach(({ send, viewer }) => send('snapshot', snapshot(viewer))); // any part of the page may change
    const line = (data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    const same = new Map();
    const once = (key, data) => same.get(key) ?? same.set(key, line(data())).get(key);
    for (const { res, viewer } of sseClients) {
      let message;
      if (event === 'state') {
        const sees = auth.seesVoice(viewer);
        message = once(`${viewer.admin} ${sees} ${payload.secret ? `${viewer.id} ${viewer.name}` : ''}`, () => stateFor(viewer, payload, sees));
      } else if (event === 'profiles') message = line(ownProfiles(viewer)); // each their own
      else if (event === 'sound' && payload.entrance && !auth.seesVoice(viewer)) continue; // it says who is in a channel hidden from them
      else if (SHARED_EVENTS.has(event) || (event === 'log' && viewer.admin)) message = once('', () => payload);
      else continue;
      if (res.writableLength > SSE_MAX_BUFFERED_BYTES) res.destroy();
      else res.write(message);
    }
  });
  // The spectrum is only measured while someone looks at it.
  if (output) output.levelsWanted = () => sseClients.size > 0;

  // Seed two sample tracks in simulation mode so the UI is immediately alive.
  if (config.mode === 'simulation' && config.seedSamples !== false) {
    diary.restore(sampleHistory());
    soundboard.restore({ airhorn: { emoji: '📯', plays: 21 }, applause: { emoji: '👏', plays: 14 }, drumroll: { emoji: '🥁', plays: 9 }, 'sad trombone': { emoji: '🎺', plays: 17 }, wow: { emoji: '😮', plays: 5 } });
    await engine.enqueue('lofi chill beats', 'Alex', 'discord');
    await engine.enqueue('https://open.spotify.com/track/golden', 'Sam', 'discord');
  }

  // Who an intro or favourite belongs to: { id, name } for a Discord member, or in the
  // simulation whoever you send as.
  const person = (viewer, user) => {
    if (viewer.id) return { id: viewer.id, name: viewer.name };
    if (config.mode === 'production') throw new UserError('Sign in with Discord to keep an intro and favourites.');
    return userName(user, 'You (Admin)');
  };

  // The intro and favourites `viewer` gets to see: their own (in the simulation, everyone's,
  // as you can act as anyone there).
  const ownProfiles = (viewer) => {
    if (config.mode !== 'production') return profiles.summary();
    return viewer.id ? profiles.summary(person(viewer)) : {};
  };

  /** The song a page names by its key: from the queue, someone's favourites, a playlist, the diary, or what was searched. */
  const songBy = async (key, who) => {
    const wanted = text(key, 'key', { max: 1000 });
    const known = [engine.currentTrack, ...engine.queue, ...engine.history, ...(who ? profiles.favorites(who) : []), ...playlists.all().flatMap((l) => l.songs), ...[...diary.plays].reverse()];
    const song = known.find((t) => t && songKey(t).trim() === wanted) ?? (await search.find(wanted));
    if (!song) throw new UserError('FleetSound no longer knows that song. Search it again.');
    return { ...song, thumbnail: coverOf(song) };
  };
  /** A song as a row in a list, under its key. */
  const asRow = ({ title, artist, duration, ...song }) => ({ key: songKey({ title, artist, ...song }), title, artist, duration, thumbnail: coverOf(song) });
  // Whose favourites count: nobody's in production without a Discord sign-in.
  const personOrNobody = (viewer, user) => (config.mode === 'production' && !viewer.id ? null : person(viewer, user));

  // Whose a playlist is, or whoever wants to change it.
  const maker = (viewer, user) => ({ id: viewer.id, name: actor(viewer, user, 'You (Web UI)'), admin: viewer.admin });

  // Settings, volumes, stopping, the whole queue and removing sounds: only for
  // admins (ADMIN_ROLE; everyone when unset).
  const requireAdmin = (viewer) => {
    if (!viewer.admin) throw new AdminOnlyError();
  };
  const adminOnly = (handler) => (body, viewer) => {
    requireAdmin(viewer);
    return handler(body, viewer);
  };

  // Simulator controls; in production Discord itself provides these.
  const simOnly = (handler) => (body, viewer) => {
    if (config.mode === 'production') throw new UserError('Only available in simulation mode.');
    return handler(body, viewer);
  };

  // Removing songs can be taken back for a minute, with the token only the remover gets.
  const undos = new Map();
  const undoable = ({ cleared, ...res }, undo) => {
    if (!cleared?.length) return res;
    const token = crypto.randomUUID();
    undos.set(token, () => undo(cleared));
    setTimeout(() => undos.delete(token), 60_000).unref();
    return { ...res, undo: token };
  };

  const need = (name) => {
    if (!features.on(name)) throw new UserError('That is turned off here.');
  };

  const snapshot = (viewer) => ({
    version: VERSION,
    viewer,
    listen: { available: Boolean(broadcast), listeners: broadcast?.listeners ?? 0 },
    sounds: soundboard.board(),
    profiles: ownProfiles(viewer),
    engine: stateFor(viewer, engine.getState()),
    discordMessages: config.mode === 'simulation' ? discord.getMessages() : [], // only the simulation shows them
    commands: COMMAND_HELP.filter(([command]) => features.allows(command.split(' ')[0])),
    features: features.list(),
    logs: viewer.admin ? eventBus.logs : [],
  });

  const routes = {
    'POST /api/discord/command': simOnly(({ user, command }, viewer) =>
      discord.handleCommand(actor(viewer, user, 'Alex'), text(command, 'command', { max: 500 }), null, viewer.admin)),

    'POST /api/queue/add': ({ query, user }, viewer) =>
      engine.enqueue(text(query, 'query', { max: 500 }), actor(viewer, user, 'You (Web UI)'), 'web_ui', viewer.id),

    // A song from a list (search results, what played before), at the end of the queue or next.
    'POST /api/queue/song': async ({ key, next, user }, viewer) => {
      const song = await songBy(key, personOrNobody(viewer, user));
      return engine.enqueueSaved([song], actor(viewer, user, 'You (Web UI)'), viewer.id, { next: next === undefined ? false : flag(next, 'next') });
    },

    // Right away: a song that waits by its id, any other by its key. The rest of the queue stays as it is.
    'POST /api/queue/play': async ({ id, key, user }, viewer) => {
      const song = id === undefined ? await songBy(key, personOrNobody(viewer, user)) : text(id, 'id');
      const { ok, reason, currentTrack } = engine.playNow(song, actor(viewer, user, 'You (Web UI)'), viewer.id);
      return { ok, reason, title: currentTrack?.title };
    },

    // Everything that played from one moment to another, each song once and without what was skipped.
    'POST /api/queue/again': ({ from, to, user }, viewer) => {
      const start = number(from, 'from');
      const end = number(to, 'to');
      const songs = new Map(diary.plays.filter((p) => p.at >= start && p.at <= end && !p.skipped).map((p) => [songKey(p), { ...p, thumbnail: coverOf(p) }]));
      if (!songs.size) throw new UserError('Nothing to play again: everything was skipped.');
      return engine.enqueueSaved([...songs.values()].slice(0, 100), actor(viewer, user, 'You (Web UI)'), viewer.id);
    },

    'POST /api/queue/remove': ({ id }, viewer) => {
      const who = actor(viewer, undefined, 'Web UI');
      return undoable(engine.removeFromQueue(text(id, 'id'), who, viewer), (items) => engine.putBack(items, who));
    },

    'POST /api/queue/clear': adminOnly((_body, viewer) => {
      const who = actor(viewer, undefined, 'Web UI');
      return undoable(engine.clearQueue(who), (items) => engine.putBack(items, who));
    }),

    'POST /api/undo': ({ token }) => {
      const undo = undos.get(text(token, 'token'));
      if (!undo) throw new UserError('Too late to undo that.');
      undos.delete(token);
      return undo();
    },

    'POST /api/queue/move': ({ id, to }) => engine.moveInQueue(text(id, 'id'), number(to, 'to')),

    'POST /api/player/control': ({ action, value, actor: name }, viewer) => {
      const who = actor(viewer, name, 'Web UI');
      if (action === 'stop' || action === 'volume') requireAdmin(viewer);
      switch (oneOf(action, 'action', ['toggle', 'next', 'prev', 'stop', 'shuffle', 'loop', 'volume', 'seek'])) {
        case 'toggle': return engine.togglePause(who);
        case 'next': {
          const { ok, reason } = engine.skip(who, viewer.id);
          return { ok, reason };
        }
        case 'prev': return engine.previous(who);
        case 'stop': return engine.stop(who);
        case 'shuffle': return engine.shuffleQueue(who);
        case 'loop': return engine.setLoop(undefined, who);
        case 'volume': return engine.setVolume(number(value, 'value'), who);
        case 'seek': return engine.seek(number(value, 'value'), who);
      }
    },

    'POST /api/sounds/play': ({ name }, viewer) => soundboard.play(text(name, 'name', { max: 40 }), actor(viewer, undefined, 'Web UI'), viewer.id),

    'POST /api/sounds/stop': (_body, viewer) => soundboard.stop(actor(viewer, undefined, 'Web UI')),

    'POST /api/sounds/volume': adminOnly(({ value }, viewer) => engine.setSoundVolume(number(value, 'value'), actor(viewer, undefined, 'Web UI'))),

    'POST /api/sounds/remove': adminOnly(({ name }, viewer) => soundboard.remove(text(name, 'name', { max: 40 }), actor(viewer, undefined, 'Web UI'))),

    'POST /api/sounds/emoji': adminOnly(({ name, emoji }, viewer) =>
      soundboard.setEmoji(text(name, 'name', { max: 40 }), emoji, actor(viewer, undefined, 'Web UI'))),

    // Intros and favourites belong to a person: a Discord sign-in (or, in the simulation, who you send as).
    'POST /api/profile/intro': ({ sound, user }, viewer) =>
      soundboard.setIntro(sound === null ? null : text(sound, 'sound', { max: 40 }), person(viewer, user)),

    'POST /api/profile/outro': ({ sound, user }, viewer) => {
      need('outros');
      return soundboard.setIntro(sound === null ? null : text(sound, 'sound', { max: 40 }), person(viewer, user), 'outro');
    },

    // The song that plays, or any other by its key.
    'POST /api/profile/like': async ({ key, user }, viewer) => {
      const who = person(viewer, user);
      return profiles.toggleFavorite(who, key === undefined ? engine.currentTrack : await songBy(key, who));
    },

    'POST /api/profile/unlike': ({ key, user }, viewer) => {
      const who = person(viewer, user);
      const song = profiles.favorite(who, text(key, 'key', { max: 1000 }));
      return undoable({ ...profiles.toggleFavorite(who, song), cleared: [song] }, () => {
        const again = profiles.favorites(who).some((f) => songKey(f) === songKey(song)); // liked again meanwhile
        return again ? { ok: true } : profiles.toggleFavorite(who, song);
      });
    },

    // One of your favourites, or without a key a shuffled lot of them.
    'POST /api/profile/favorites': ({ key, user }, viewer) => {
      const who = person(viewer, user);
      const saved = key === undefined ? shuffled(profiles.favorites(who)).slice(0, 50) : [profiles.favorite(who, text(key, 'key', { max: 1000 }))];
      if (!saved.length) throw new UserError('No favourites yet: the heart saves the song that plays.');
      return engine.enqueueSaved(saved, who.name ?? who, viewer.id);
    },

    // Without an id a new playlist, from a name or a link to one; else more songs for that one.
    'POST /api/playlists/add': async ({ id, query, user }, viewer) => {
      need('playlists');
      const who = maker(viewer, user);
      const asked = text(query, 'query', { max: 500 });
      if (id === undefined && !/^(https?:\/\/|spotify:)/i.test(asked)) return playlists.create(asked, [], who);
      if (id !== undefined) playlists.add(text(id, 'id'), [], who); // refused before the lookup, which takes a while
      const { tracks, name } = await engine.lookUp(id === undefined ? playlistBehind(asked) : asked, who.name, { max: MAX_SONGS });
      if (id !== undefined) return playlists.add(id, tracks, who);
      if (!name) throw new UserError('That link is one song. Type a name to make a playlist, and add it there.');
      return playlists.create(name, tracks, who);
    },

    // The song that plays, or any other by its key.
    'POST /api/playlists/song': async ({ id, key, user }, viewer) => {
      need('playlists');
      const song = key === undefined ? engine.currentTrack : await songBy(key, personOrNobody(viewer, user));
      if (!song) throw new UserError('Nothing is playing to add.');
      return { ...playlists.add(text(id, 'id'), [song], maker(viewer, user)), title: song.title };
    },

    'POST /api/playlists/play': ({ id, shuffle, user }, viewer) => {
      need('playlists');
      const { name, songs } = playlists.get(text(id, 'id'));
      if (!songs.length) throw new UserError(`"${name}" has no songs yet.`);
      const picked = (flag(shuffle ?? false, 'shuffle') ? shuffled(songs) : songs).slice(0, 100);
      return { ...engine.enqueueSaved(picked, actor(viewer, user, 'You (Web UI)'), viewer.id), of: songs.length };
    },

    'POST /api/playlists/rename': ({ id, name, user }, viewer) => {
      need('playlists');
      return playlists.rename(text(id, 'id'), text(name, 'name', { max: 200 }), maker(viewer, user));
    },

    // One song by its key, or without one the whole playlist.
    'POST /api/playlists/remove': ({ id, key, user }, viewer) => {
      need('playlists');
      const who = maker(viewer, user);
      const { putBack, ...res } = key === undefined ? playlists.remove(text(id, 'id'), who) : playlists.removeSong(text(id, 'id'), text(key, 'key', { max: 1000 }), who);
      return undoable({ ok: true, ...res, cleared: [putBack] }, () => putBack());
    },

    'POST /api/settings/fair': ({ on }, viewer) => engine.setFairQueue(flag(on, 'on'), actor(viewer, undefined, 'Web UI')),

    'POST /api/settings/autoplay': ({ on }, viewer) => engine.setAutoplay(flag(on, 'on'), actor(viewer, undefined, 'Web UI')),

    'POST /api/settings/secret': ({ on }, viewer) => {
      need('secret');
      return engine.setSecret(flag(on, 'on'), actor(viewer, undefined, 'Web UI'));
    },

    'POST /api/settings/feature': adminOnly(({ name, on }, viewer) => {
      const who = actor(viewer, undefined, 'Web UI');
      const res = features.set(name, flag(on, 'on'), who);
      if (engine.secret && !features.on('secret')) engine.setSecret(false, who);
      return res;
    }),

    // Every song, sound and name that was kept. This one can't be taken back.
    'POST /api/history/erase': adminOnly((_body, viewer) => {
      diary.erase();
      eventBus.log('engine', `The history was erased (${actor(viewer, undefined, 'Web UI')}).`, 'warn');
      eventBus.emit('features'); // so every page draws itself anew
      return { ok: true };
    }),

    'POST /api/settings/cookies': simOnly(({ status, note }) => {
      const updated = ytDlp.setCookieStatus(status, note === undefined ? '' : text(note, 'note'));
      eventBus.emit('state', engine.getState());
      return { ok: true, ytDlp: updated };
    }),

    'POST /api/voice/listeners': simOnly(({ listeners }) => {
      if (!Array.isArray(listeners) || listeners.length > 50) {
        throw new UserError('"listeners" must be an array of at most 50 names.');
      }
      engine.setVoiceListeners(listeners.map((name) => userName(name)));
      return { ok: true };
    }),

    // To the voice channel of whoever asks: only possible for a signed-in Discord member.
    'POST /api/voice/join': async (_body, viewer) => {
      if (config.mode !== 'production') return engine.joinVoice();
      if (!viewer.id) throw new UserError('Sign in with Discord first: FleetSound comes to the voice channel you are in.');
      if (!discord.joinMember) throw new UserError('FleetSound is still connecting to Discord. Try again in a moment.');
      return discord.joinMember(viewer.id);
    },

    'POST /api/voice/connection': simOnly(({ connected }) => {
      if (typeof connected !== 'boolean') throw new UserError('"connected" must be a boolean.');
      return connected ? engine.joinVoice() : engine.leaveVoice();
    }),
  };

  async function openEventStream(req, res, viewer) {
    await auth.meet(viewer);
    if (res.destroyed) return; // gone while Discord was asked: its "close" is already past
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send('snapshot', snapshot(viewer));

    // Comment lines keep reverse proxies from closing an idle stream. Meanwhile, someone who
    // became an admin, or no longer is one, gets the page that goes with it, and who was
    // removed from the server is sent away.
    const heartbeat = setInterval(async () => {
      res.write(': ping\n\n');
      if (!(await auth.stillWelcome(viewer))) {
        cleanup();
        return res.end();
      }
      await auth.meet(viewer);
      const admin = await auth.isAdmin(viewer);
      if (admin === viewer.admin || !sseClients.has(client)) return;
      viewer.admin = admin;
      send('snapshot', snapshot(viewer));
    }, sseHeartbeatMs);
    const client = { res, heartbeat, viewer, send };
    sseClients.add(client);

    const cleanup = () => {
      clearInterval(heartbeat);
      sseClients.delete(client);
    };
    req.on('close', cleanup);
    res.on('error', cleanup);
  }

  async function serveStatic(req, res, pathname) {
    const filePath = path.join(PUBLIC_DIR, path.normalize(pathname === '/' ? '/index.html' : pathname));
    const stat = filePath.startsWith(PUBLIC_DIR + path.sep) && (await fs.stat(filePath).catch(() => null));
    if (!stat?.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    // Behind a login, so never kept by a proxy or CDN (Cloudflare would otherwise serve an
    // old app.js after an update); the browser asks again each time and gets a 304 when
    // nothing changed.
    const etag = `"${VERSION}-${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`;
    const headers = { ...SECURITY_HEADERS, 'Cache-Control': 'private, no-cache', ETag: etag };
    const asked = String(req.headers['if-none-match'] ?? '').split(',').map((t) => t.trim().replace(/^W\//, ''));
    if (asked.includes(etag)) {
      res.writeHead(304, headers);
      return res.end();
    }
    res.writeHead(200, { ...headers, 'Content-Type': MIME_TYPES[path.extname(filePath)] || 'application/octet-stream' });
    if (req.method === 'HEAD') return res.end(); // headers only
    const file = await fs.readFile(filePath);
    // The page asks for its scripts and styles by version: a browser that was once told to
    // keep app.js for hours (Cloudflare's default) still gets the new one after an update.
    const versioned = { '.html': /"(\/(?:app\.js|styles\.css))(?=")/g, '.js': /^import .* from '(\.\/[\w-]+\.js)(?=')/gm }[path.extname(filePath)];
    res.end(versioned ? String(file).replace(versioned, `$&?v=${VERSION}`) : file);
  }

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      // An unparsable request target must not become an unhandled rejection (a crash).
      res.writeHead(400);
      return res.end();
    }
    const { pathname } = url;

    try {
      if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/health') {
        const state = engine.getState();
        return sendJson(res, 200, {
          status: 'ok',
          version: VERSION,
          mode: config.mode,
          uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
          activeSource: state.activeSource,
          voiceConnected: state.voiceChannel.connected,
        });
      }

      if (await auth.handle(req, res, url)) return;
      // A phone asks for these without its sign-in, when someone puts FleetSound on the home screen.
      if (/^\/(app\.webmanifest|icons\/\d+\.png)$/.test(pathname)) return await serveStatic(req, res, pathname);
      const viewer = auth.viewer(req, url);
      if (!viewer || !(await auth.stillWelcome(viewer))) return auth.refuse(res, pathname);
      viewer.admin = await auth.isAdmin(viewer);

      if (req.method === 'GET' && pathname === '/api/events') return await openEventStream(req, res, viewer);
      if (req.method === 'GET' && pathname === '/api/state') {
        await auth.meet(viewer);
        return sendJson(res, 200, snapshot(viewer));
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/listen') {
        if (!broadcast) return sendJson(res, 404, { ok: false, error: 'Listening along needs the live bot.' });
        // It plays for hours: like the page itself, not for someone who was removed meanwhile.
        const check = setInterval(async () => (await auth.stillWelcome(viewer)) || res.destroy(), sseHeartbeatMs);
        res.on('close', () => clearInterval(check));
        return broadcast.attach(req, res);
      }

      if (req.method === 'GET' && pathname === '/api/suggest') {
        const query = url.searchParams.get('q') ?? '';
        if (query.length > 100) throw new UserError('"q" is longer than 100 characters.');
        return sendJson(res, 200, { ok: true, items: await suggestions.for(query, personOrNobody(viewer, url.searchParams.get('user') ?? undefined)) });
      }

      // Songs to choose from: `known` are favourites and what played before, `found` is YouTube's answer.
      if (req.method === 'GET' && pathname === '/api/search') {
        const query = (url.searchParams.get('q') ?? '').trim();
        if (query.length > 200) throw new UserError('"q" is longer than 200 characters.');
        const who = personOrNobody(viewer, url.searchParams.get('user') ?? undefined);
        const known = suggestions.known(query, who, query ? 3 : 20).map(({ song, kind }) => ({ ...asRow(song), kind }));
        if (url.searchParams.get('only') === 'known' || !query) return sendJson(res, 200, { ok: true, known, found: [] });
        return sendJson(res, 200, { ok: true, known, found: (await search.for(query, actor(viewer, url.searchParams.get('user') ?? undefined, 'Web UI'))).map((s) => ({ ...asRow(s), studio: s.studio })) });
      }

      // What played, newest first, a page at a time.
      if (req.method === 'GET' && pathname === '/api/played') {
        const before = Number(url.searchParams.get('before') ?? Infinity);
        const plays = diary.plays.filter((p) => p.at < before);
        return sendJson(res, 200, {
          ok: true,
          more: plays.length > PLAYS_PER_PAGE,
          plays: plays.slice(-PLAYS_PER_PAGE).reverse().map((p) => ({ ...asRow(p), by: p.by, at: p.at, played: p.played, skipped: Boolean(p.skipped) })),
        });
      }

      // The numbers of a month or a year: its first and last moment, where whoever asks is.
      if (req.method === 'GET' && pathname === '/api/stats') {
        need('stats');
        const [from, to] = ['from', 'to'].map((field) => number(Number(url.searchParams.get(field) ?? NaN), field));
        const timeZone = url.searchParams.get('zone') ?? 'UTC';
        if (!isTimeZone(timeZone)) throw new UserError('"zone" must be a time zone.');
        const emoji = new Map(soundboard.board().map((s) => [s.name, s.emoji]));
        const stats = statistics(diary, { from, to, timeZone, emojiOf: (sound) => emoji.get(sound) ?? null });
        const topSongs = stats.topSongs.map((song) => ({ key: songKey(song), ...song }));
        return sendJson(res, 200, { ok: true, since: diary.plays[0]?.at ?? null, ...stats, topSongs });
      }

      // The last half minute of the song that plays, to make a sound of.
      if (req.method === 'GET' && pathname === '/api/clip') {
        need('clips');
        const clip = await output?.clip?.();
        if (!clip?.length) throw new UserError('There is nothing to clip: a song from the queue has to play. Try again in a moment.');
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'audio/mpeg', 'Content-Length': clip.length, 'Cache-Control': 'private, no-store' });
        return res.end(clip);
      }

      if (req.method === 'GET' && pathname === '/api/favorites') {
        const saved = profiles.favorites(person(viewer, url.searchParams.get('user') ?? undefined)).reverse(); // newest first
        return sendJson(res, 200, { ok: true, items: saved.map(asRow) });
      }

      // Every playlist, or the songs of the one with this id.
      if (req.method === 'GET' && pathname === '/api/playlists') {
        need('playlists');
        const who = maker(viewer, url.searchParams.get('user') ?? undefined);
        const summary = (l) => ({
          id: l.id, name: l.name, by: l.by, mine: playlists.mayChange(l, who),
          songs: l.songs.length, seconds: l.songs.reduce((sum, s) => sum + (s.duration || 0), 0), thumbnail: l.songs[0] && coverOf(l.songs[0]),
        });
        const id = url.searchParams.get('id');
        if (!id) return sendJson(res, 200, { ok: true, playlists: playlists.all().map(summary) });
        const list = playlists.get(id);
        return sendJson(res, 200, { ok: true, ...summary(list), items: list.songs.map(asRow) });
      }

      if (req.method === 'GET' && pathname === '/api/lyrics') {
        const track = engine.currentTrack;
        const lines = await lyrics.get(track);
        lyrics.get(engine.queue[0]).catch(() => {}); // the next song's, ready when it starts
        return sendJson(res, 200, { ok: true, trackId: track?.id ?? null, lines });
      }

      if (req.method === 'POST' && pathname === '/api/sounds/upload') {
        const asked = (field) => url.searchParams.get(field) ?? undefined;
        const name = text(asked('name'), 'name', { max: 40 });
        const seconds = (field, fallback, max) => Math.max(0, Math.min(max, number(Number(asked(field) ?? fallback), field)));
        const part = { start: seconds('start', 0, 3600), length: seconds('length', 15, 15) || 15, emoji: asked('emoji') };
        const added = await uploads.run(async () => soundboard.add(name, await readUpload(req), actor(viewer, undefined, 'Web UI'), { replace: viewer.admin, ...part }));
        return sendJson(res, 200, added);
      }

      const route = routes[`${req.method} ${pathname}`];
      if (route) return sendJson(res, 200, await route(await readBody(req), viewer));

      if (pathname.startsWith('/api/')) return sendJson(res, 404, { ok: false, error: 'Unknown endpoint.' });
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, { ok: false, error: 'Method not allowed.' });
      }
      return await serveStatic(req, res, pathname);
    } catch (err) {
      if (err instanceof UserError) {
        return sendJson(res, err.statusCode, { ok: false, error: err.message });
      }
      console.error(err);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Internal server error.' });
    }
  });

  function close() {
    store?.flush();
    broadcast?.close();
    engine.destroy();
    for (const { res, heartbeat } of sseClients) {
      clearInterval(heartbeat);
      res.end();
    }
    sseClients.clear();
    return new Promise((resolve) => server.close(resolve));
  }

  return { server, engine, eventBus, discord, diary, soundboard, output, auth, close };
}

/** Some fictional weeks of listening, so the history, /recap and the statistics have something to show in the simulation. */
function sampleHistory() {
  const songs = [
    ['Golden Hour', 'Neon Harbor', 2, 337], ['Rain on the Window', 'Paper Lanterns', 1, 215], ['Midnight Overpass', 'Velvet Circuit', 3, 258],
    ['Pines at Dawn', 'Quiet Fields', 4, 215], ['The Lantern Tavern', 'Bardcore Collective', 5, 284], ['Paper Planes in July', 'Coastline', 6, 251],
  ];
  const people = ['Sam', 'Alex', 'Robin', 'You (Admin)'];
  const HOUR = 3600_000;
  let seed = 7;
  const pick = (list) => list[(seed = (seed * 16807) % 2147483647) % list.length]; // the same "random" history every time
  const history = [];
  const play = (at, by) => {
    const [title, artist, cover, duration] = pick([...songs, songs[0], songs[2]]);
    const skipped = pick([1, 2, 3, 4, 5, 6]) === 1;
    history.push({
      title, artist, by, thumbnail: `/covers/${cover}.svg`, duration, at, played: skipped ? pick([14, 31, 52]) : duration, skipped,
      ...(skipped && { skippedBy: pick(people.filter((p) => p !== by)) }),
    });
  };
  for (let day = 45; day > 0; day -= pick([1, 2, 2, 3])) {
    const evening = new Date().setHours(pick([20, 21, 21, 22]), 0, 0, 0) - day * 24 * HOUR;
    const count = pick([5, 9, 16, 24]);
    for (let i = 0; i < count; i += 1) play(evening + i * 5 * 60_000, pick([...people, 'Sam', 'Autoplay']));
    for (const sound of ['airhorn', 'wow', 'airhorn', 'sad trombone']) history.push({ sound, by: pick(people), at: evening + pick([1, 2, 3]) * 60_000 });
  }
  for (let i = 4; i > 0; i -= 1) play(Date.now() - (i * 5 + 1) * 60_000, pick(people));
  return history;
}
