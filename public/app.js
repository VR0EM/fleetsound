const BAR_COUNT = 44;

let currentUser = 'You (Admin)';
let viewer = null; // { id, name, admin }: who is signed in, as the server says
let viewerKey = null; // the signed-in Discord member: their id (an older sign-in: their name)
let profiles = {}; // name → { intro, liked: [song keys] }
let sounds = []; // { name, emoji, plays }
let features = {}; // what admins left on: { notes: true, … }
let latestState = null;
let lastTrackId = null;
let lastQueueKey = null;
let dragging = null; // the queue row being dragged: the list is not rebuilt meanwhile
let lastSpotifyKey = null;
let lastJamKey = null;
let lastArtistLine = null;
let draggingVolume = false;

/** localStorage that a browser blocking storage (private mode) can't turn into a dead page. */
const stored = {
  get(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // not remembered, that's all
    }
  },
};

const el = (id) => document.getElementById(id);
const root = document.documentElement;
const oneColumn = matchMedia('(max-width: 900px)'); // a phone or a small tablet: one page at a time, the tabs below

/** A cover we may show: our own (the demo's) or over https; else null. */
const coverUrl = (url) => (/^(https:\/\/|\/covers\/)/.test(url ?? '') ? url : null);

function formatTime(seconds = 0) {
  const s = Math.max(0, Math.floor(seconds));
  const two = (n) => String(n).padStart(2, '0');
  const mins = Math.floor(s / 60);
  return mins < 60 ? `${mins}:${two(s % 60)}` : `${Math.floor(mins / 60)}:${two(mins % 60)}:${two(s % 60)}`;
}

// --- One line for every message: what went wrong, what was done, and Undo where it can be taken back ---
let sayTimer = null;
let undoToken = null;

function say(text = '', undo = null) {
  el('status').textContent = text;
  el('undoBtn').hidden = !undo;
  undoToken = undo;
  clearTimeout(sayTimer);
  if (!text.endsWith('…')) hush(undo ? 10000 : 6000); // "Searching…" stays until its outcome takes its place
}
/** Clears the line after a while, but not under someone's pointer or focus. */
function hush(ms) {
  clearTimeout(sayTimer);
  sayTimer = setTimeout(() => (el('dockStatus').matches(':hover, :focus-within') ? hush(2000) : say()), ms);
}
async function undo() {
  const token = undoToken;
  if (!token) return;
  say();
  const res = await apiPost('/api/undo', { token });
  if (res.ok) say('Put back.');
}

/** POST JSON; never throws, so a dropped connection can't leave the UI stuck. A refusal shows in the status line. */
async function apiPost(url, body = {}) {
  const data = await post(url, body);
  if (data.ok === false && (data.error ?? data.reason)) say(data.error ?? data.reason);
  return data;
}

async function post(url, body) {
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    return { ok: false, error: 'Connection lost. Try again in a moment.' };
  }
  if (res.status === 401) location.assign('/'); // the session ran out: sign in again
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    data.ok = false;
    data.error ??= res.statusText || `HTTP ${res.status}`;
    console.warn(`${url}: ${data.error}`);
  }
  return data;
}

function escapeHtml(value = '') {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const LOG_LEVELS = new Set(['info', 'warn', 'error', 'success']);
const logLevel = (level) => (LOG_LEVELS.has(level) ? level : 'info');

// --- Live bars -----------------------------------------------------------------------
// In production the server sends the loudness of 24 frequency bands about 23 times a
// second, measured as the audio goes out to Discord. The bars mirror them around the
// centre (bass in the middle, highs at the edges), and still show progress and seek.
const LIVE_DELAY_MS = 250; // Discord plays a little behind the meter
const LIVE_STALE_MS = 400;
const liveFrames = [];
const bars = { el: [], height: new Float32Array(BAR_COUNT), rest: new Float32Array(BAR_COUNT) };
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let drawnAt = 0;

/** A calm, track-specific shape for when nothing is measured (paused, idle). */
function buildWaveform(seedStr = 'idle') {
  let seed = 0;
  for (let i = 0; i < seedStr.length; i += 1) seed = (seed * 31 + seedStr.charCodeAt(i)) % 9973;
  const container = el('waveform');
  if (!bars.el.length) {
    container.innerHTML = '<span class="wave-bar"></span>'.repeat(BAR_COUNT);
    bars.el = [...container.children];
  }
  for (let i = 0; i < BAR_COUNT; i += 1) {
    const envelope = Math.sin((i / (BAR_COUNT - 1)) * Math.PI);
    const wave = 0.5 + 0.32 * Math.sin(i * 0.55 + seed * 0.13) + 0.18 * Math.cos(i * 1.25 + seed * 0.07);
    bars.rest[i] = Math.max(0.12, Math.min(0.92, ((18 + wave * 74) * (0.35 + 0.65 * envelope)) / 100));
  }
}

function receiveLevels(levels) {
  const now = performance.now();
  liveFrames.push({ t: now, levels });
  while (liveFrames.length && now - liveFrames[0].t > 8000) liveFrames.shift();
  wakeBars();
}

/** The measured levels people are hearing right now, or null. */
function liveLevels(now) {
  // Listening here? Then the bars follow this browser's audio, which runs further behind.
  const due = now - (listenAudio ? listenDelayMs() : LIVE_DELAY_MS);
  let frame = null;
  for (const f of liveFrames) {
    if (f.t > due) break;
    frame = f;
  }
  return frame && due - frame.t < LIVE_STALE_MS ? frame.levels : null;
}

/** The simulation has no audio: a plausible spectrum at 120 BPM, so the demo moves too. */
function simulatedLevels(now) {
  const beat = Math.max(0, Math.sin((now / 1000) * Math.PI * 2)) ** 8;
  return Array.from({ length: 24 }, (_, b) => {
    const v = 0.6 - b * 0.013 + 0.16 * Math.sin(now * 0.0031 + b * 0.9) + 0.1 * Math.sin(now * 0.0077 + b * 2.1) + (b < 6 ? beat * 0.3 : 0);
    return Math.max(0, Math.min(1, v)) * 100;
  });
}

let barsAwake = false;
function wakeBars() {
  if (barsAwake) return;
  barsAwake = true;
  requestAnimationFrame(drawBars);
}

/** Draws while there is something to move; once everything rests it stops until wakeBars(). */
function drawBars(now) {
  if (now - drawnAt < 30) { // some 30 times a second is smooth enough, and half the work
    requestAnimationFrame(drawBars);
    return;
  }
  drawnAt = now;
  const playing = Boolean(latestState?.isPlaying && latestState.currentTrack);
  let levels = null;
  if (playing && !reducedMotion.matches) {
    levels = liveLevels(now) ?? (latestState.mode === 'simulation' ? simulatedLevels(now) : null);
  }
  let moving = playing && !reducedMotion.matches;
  const mid = (BAR_COUNT - 1) / 2;
  for (let i = 0; i < BAR_COUNT; i += 1) {
    let target = bars.rest[i] * (playing ? 1 : 0.7);
    if (levels) {
      const pos = (Math.abs(i - mid) / mid) * (levels.length - 1);
      const lo = Math.floor(pos);
      const hi = Math.min(lo + 1, levels.length - 1);
      target = 0.06 + 0.9 * ((levels[lo] * (1 - (pos - lo)) + levels[hi] * (pos - lo)) / 100);
    }
    // Quick to rise, slow to fall: how a level meter reads naturally.
    const h = bars.height[i];
    const next = h + (target - h) * (target > h ? 0.75 : 0.26);
    if (Math.abs(next - h) > 0.001) {
      moving = true;
      bars.height[i] = next;
      bars.el[i].style.height = `${(next * 100).toFixed(1)}%`;
    }
  }
  if (moving) requestAnimationFrame(drawBars);
  else barsAwake = false;
}

// --- Listen along ---------------------------------------------------------------------
// The server sends the same audio as Discord gets as an MP3 stream, for whoever can't
// be in the voice channel. The phone's lock screen shows the song.
let listenAudio = null;
let latestListen = null; // { available, listeners } from the server

/** How far this browser plays behind the server: what it has buffered but not played yet. */
function listenDelayMs() {
  const { buffered, currentTime } = listenAudio;
  const ahead = buffered.length ? buffered.end(buffered.length - 1) - currentTime : 0;
  return Math.max(0, ahead) * 1000 + 100;
}

function setListening(on) {
  if (on && !listenAudio) {
    const audio = new Audio('/api/listen');
    listenAudio = audio;
    audio.addEventListener('error', () => listenAudio === audio && setListening(false));
    audio.play().catch(() => listenAudio === audio && setListening(false));
    renderMediaSession.key = null;
    renderMediaSession(latestState?.currentTrack);
  } else if (!on && listenAudio) {
    const audio = listenAudio;
    listenAudio = null;
    audio.pause();
    audio.removeAttribute('src');
    audio.load(); // closes the connection
  }
  renderListen();
}

function renderListen(listen = latestListen) {
  latestListen = listen;
  const btn = el('listenBtn');
  btn.hidden = !listen?.available;
  btn.classList.toggle('listening', Boolean(listenAudio));
  btn.setAttribute('aria-pressed', String(Boolean(listenAudio)));
  const others = (listen?.listeners ?? 0) - (listenAudio ? 1 : 0);
  btn.title = `${listenAudio ? 'Stop listening' : 'Listen along in this browser'}${others > 0 ? ` · ${others} listening` : ''}`;
}

function renderMediaSession(track) {
  if (!listenAudio || !('mediaSession' in navigator)) return;
  const key = track ? track.id : '';
  if (renderMediaSession.key === key) return;
  renderMediaSession.key = key;
  navigator.mediaSession.metadata = track
    ? new MediaMetadata({
      title: track.title,
      artist: track.artist,
      album: 'FleetSound',
      artwork: coverUrl(track.thumbnail) ? [{ src: track.thumbnail }] : [],
    })
    : null;
}

el('listenBtn').addEventListener('click', () => setListening(!listenAudio));
if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('pause', () => setListening(false));
  navigator.mediaSession.setActionHandler('stop', () => setListening(false));
}

// --- Artwork and ambient glow ---------------------------------------------------------
let artworkUrl; // null: a song without a cover
let goneUrl = null; // a cover that did not load
let ambientIndex = 0;

function renderArtwork(thumbnail) {
  const small = coverUrl(thumbnail);
  const video = small?.match(/^https:\/\/i\.ytimg\.com\/vi\/[\w-]{11}\//)?.[0]; // the cover YouTube names is too coarse here
  let url = video ? `${video}hqdefault.jpg` : small;
  if (url === goneUrl) url = null;
  if (url === artworkUrl) return;
  artworkUrl = url;
  const art = el('npArt');
  art.hidden = !url;
  if (url) art.src = url;
  else art.removeAttribute('src');
  el('dockArt').hidden = !url;
  if (url) el('dockArt').src = small;
  el('stage').classList.toggle('bare', !url); // without a cover the waveform takes the stage
  el('stage').style.setProperty('--cover', url ? `url(${JSON.stringify(small)})` : 'none');
  if (url && video) { // the sharp one, as soon as it is here: not every video has it
    const sharp = new Image();
    sharp.onload = () => { if (url === artworkUrl && sharp.naturalWidth > 480) art.src = sharp.src; };
    sharp.src = `${video}maxresdefault.jpg`;
  }
  // Two layers cross-fade, so a new cover blends in instead of popping.
  const layers = document.querySelectorAll('.ambient-layer');
  ambientIndex ^= 1;
  const next = layers[ambientIndex];
  if (url) next.style.backgroundImage = `url(${JSON.stringify(small)})`;
  next.classList.toggle('on', Boolean(url));
  layers[ambientIndex ^ 1].classList.remove('on');
}

el('npArt').addEventListener('error', () => { // gone from YouTube: as if there is none
  goneUrl = artworkUrl;
  renderArtwork(null);
});
// Older videos come as 4:3 with black bars above and below: shown as 16:9, without the bars.
el('npArt').addEventListener('load', ({ target }) => target.classList.toggle('wide', target.naturalWidth > target.naturalHeight * 1.2));
// A small picture that is gone leaves its quiet background, not a broken-image icon.
document.addEventListener('error', ({ target }) => target.matches?.('.queue-item .queue-cover, .face') && target.replaceWith(Object.assign(document.createElement('span'), { className: target.className })), true);

/** Out of voice, whoever is signed in can bring FleetSound to their own channel. */
const mayJoin = () => latestState?.voiceChannel.connected === false && Boolean(viewer?.id || latestState.mode === 'simulation');

/** The clock: the waveform and the times (every tick, not only on changes). */
function renderProgress(track) {
  const at = seekAt ?? track?.elapsed ?? 0;
  const ratio = track?.duration ? Math.min(1, at / track.duration) : 0;
  document.documentElement.style.setProperty('--played', ratio);
  bars.el.forEach((bar, i) => bar.classList.toggle('played', i < ratio * BAR_COUNT));
  const seek = el('seek');
  seek.hidden = !track && mayJoin(); // the join button takes its place
  seek.setAttribute('aria-disabled', String(!track?.duration));
  seek.setAttribute('aria-valuemax', track?.duration ?? 0);
  seek.setAttribute('aria-valuenow', Math.round(at));
  seek.setAttribute('aria-valuetext', track ? `${formatTime(at)} of ${formatTime(track.duration)}` : 'Nothing playing');
  el('elapsedTime').textContent = track ? formatTime(at) : '';
  el('remainingTime').textContent = track ? `-${formatTime(track.duration - at)}` : '';
}

/** A colour of its own for a name, always the same one. */
const hueOf = (name) => [...name].reduce((sum, c) => (sum * 31 + c.codePointAt(0)) % 360, 7);

/** A person as a small round picture: their Discord avatar, else their first letter on a colour of their own. */
function face(name, avatar = latestState?.voiceChannel.avatars?.[latestState.voiceChannel.listeners.indexOf(name)]) {
  const url = coverUrl(avatar);
  if (url) return `<img class="face" src="${escapeHtml(url)}" alt="" />`;
  return `<span class="face" style="--hue:${hueOf(name)}" aria-hidden="true">${escapeHtml([...name.trim()][0]?.toUpperCase() ?? '?')}</span>`;
}

/** Whoever picked a song, unless that is a secret for now. */
const pickerFace = (track) => (track.secret ? '<span class="face secret" aria-hidden="true">?</span>' : face(track.requestedBy));

const MAX_FACES = 4;
/** Who is listening, beside the channel's name; with nobody there, when FleetSound leaves. Rebuilt only when it changed. */
function renderFaces({ connected, listeners, avatars = [] }, leaving) {
  const key = JSON.stringify([connected, listeners, avatars, leaving]);
  if (key === renderFaces.key) return;
  renderFaces.key = key;
  if (leaving !== null) {
    el('faces').innerHTML = `<span class="leaving">empty, leaves in ${formatTime(leaving)}</span>`;
    return;
  }
  const shown = connected ? listeners.slice(0, listeners.length > MAX_FACES ? MAX_FACES - 1 : MAX_FACES) : [];
  const more = connected ? listeners.length - shown.length : 0;
  el('faces').innerHTML = shown.map((name, i) => face(name, avatars[i])).join('') + (more ? `<span class="face more">+${more}</span>` : '');
}

/** The list behind the faces: who is in the channel, and how many songs of each are waiting. */
function renderWho() {
  if (!latestState) return;
  const { connected, name, listeners, avatars = [] } = latestState.voiceChannel;
  const waiting = (person) => latestState.queue.filter((t) => t.requestedBy === person).length;
  const online = latestListen?.listeners ?? 0;
  el('who').innerHTML = `
    <h2>${connected ? escapeHtml(name) : 'Not in a voice channel'}</h2>
    ${connected && listeners.length ? `<ul>${listeners.map((person, i) => `
      <li>${face(person, avatars[i])}<span class="who-name">${escapeHtml(person)}</span>${waiting(person) ? `<span class="who-songs">${plural(waiting(person), 'song')} waiting</span>` : ''}</li>`).join('')}</ul>` : ''}
    ${connected && !listeners.length ? '<p>Nobody is listening.</p>' : ''}
    ${online ? `<p>${online} listening along in the browser</p>` : ''}`;
}
el('who').addEventListener('beforetoggle', (e) => {
  if (e.newState !== 'open') return;
  renderWho();
  const { left, bottom } = el('voiceIndicator').getBoundingClientRect();
  el('who').style.top = `${bottom + 8}px`;
  el('who').style.left = `${Math.max(12, Math.min(left, innerWidth - 292))}px`;
});

function renderEngine(engine) {
  const before = latestState?.currentTrack;
  latestState = engine;
  root.dataset.mode = engine.mode;

  // Topbar
  const vc = engine.voiceChannel;
  el('voiceIndicator').classList.toggle('offline', !vc.connected);
  el('voiceStatusText').textContent = vc.connected ? vc.name : 'Not in voice';
  renderFaces(vc, engine.autoDisconnectCountdown);
  renderWho();
  el('voiceIndicator').title = !vc.connected ? 'Not in a voice channel' : vc.listeners.length ? `Listening: ${vc.listeners.join(', ')}` : vc.name;

  // Stage & Now Playing
  const track = engine.currentTrack;
  const trackKey = track ? track.id : 'idle';
  if (trackKey !== lastTrackId) {
    lastTrackId = trackKey;
    stopSeeking(); // that was for the song before
    buildWaveform(trackKey);
    loadPlayed(); // the song before is in it now
    const over = before?.secret && engine.recent?.find((t) => t.id === before.id);
    if (over) say(`${over.title} was ${over.requestedBy}'s pick.`);
  }

  renderArtwork(track?.thumbnail);
  renderMediaSession(track);

  renderProgress(track);

  const title = track ? track.title : 'Nothing playing';
  el('npTitle').textContent = title;
  el('npTitle').title = title;
  el('dockTitle').textContent = title;
  el('dockArtist').textContent = track?.artist ?? '';
  const by = track?.origin === 'spotify_connect' ? '<span class="by">via Spotify Connect</span>' : track && `<span class="by">${pickerFace(track)}<span>${escapeHtml(track.requestedBy)}</span></span>`;
  const line = track
    ? `<span class="artist">${escapeHtml(track.artist)}</span>${by}`
    : engine.queue.length ? `${plural(engine.queue.length, 'song')} waiting`
      : !vc.connected && !mayJoin() ? 'Use /join in Discord to bring FleetSound to your channel' : 'Add a track to get started';
  if (line !== lastArtistLine) el('npArtist').innerHTML = lastArtistLine = line;
  el('joinBtn').hidden = !mayJoin();
  showDock();

  for (const btn of document.querySelectorAll('[data-player-action="toggle"]')) {
    btn.classList.toggle('is-playing', Boolean(engine.isPlaying && track));
    btn.setAttribute('aria-label', engine.isPlaying && track ? 'Pause' : 'Play');
  }
  const loop = el('loopBtn');
  loop.classList.toggle('active', engine.loopMode !== 'off');
  loop.dataset.loop = engine.loopMode;
  loop.title = { off: 'Repeat off', track: 'Repeating this song', queue: 'Repeating the queue' }[engine.loopMode];
  loop.setAttribute('aria-label', loop.title);
  el('quickSpotifyBtn').classList.toggle('active', Boolean(engine.spotify.playing));

  const volSlider = el('volumeSlider');
  if (!draggingVolume) {
    volSlider.value = engine.volume;
    volSlider.style.setProperty('--vol', `${engine.volume}%`);
    el('volumeValue').textContent = `${engine.volume}%`;
  }

  // Queue: state arrives every second, so only rebuild the list when it actually changed
  // (rebuilding drops hover and focus, and can swallow clicks).
  const row = (t) => t && [t.id, t.title, t.artist, t.requestedBy, t.duration, t.thumbnail];
  const queueKey = JSON.stringify([viewer?.admin, me(), vc.avatars, engine.queue.map(row), (engine.recent ?? []).map(row)]);
  if (queueKey !== lastQueueKey && !dragging) {
    lastQueueKey = queueKey;
    renderQueue(engine.queue, engine.recent ?? []);
  }
  const until = el('queueUntil');
  if (until) {
    const left = (track?.duration ?? 0) - (track?.elapsed ?? 0) + engine.queue.reduce((sum, t) => sum + (t.duration || 0), 0);
    until.textContent = engine.isPlaying && track && engine.loopMode === 'off' ? ` · until ${clock(Date.now() + left * 1000)}` : '';
  }

  renderMine(); // the heart follows the song
  showSoundVolume(engine.soundVolume ?? 100); // not while someone moves it
  stateAt = performance.now();
  el('lyricsBtn').hidden = !engine.currentTrack && !lyricsOn;
  if (lyricsOn) loadLyrics();
  el('fairBtn').setAttribute('aria-pressed', String(engine.fairQueue));
  el('autoplayBtn').setAttribute('aria-pressed', String(engine.autoplay));
  el('secretBtn').setAttribute('aria-pressed', String(engine.secret));
  el('soundClip').hidden = !latestListen?.available || engine.activeSource !== 'QUEUE' || !engine.currentTrack;

  renderSettings(engine);
  wakeBars();
}

const ICON = {
  grip: '<circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/>',
  remove: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  add: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
  next: '<path d="M4 7h9M4 12h6M4 17h6M17.5 7v10M14 13.5l3.5 3.5 3.5-3.5"/>',
  heart: '<path d="M12 20s-7.5-4.4-7.5-10.1A4.4 4.4 0 0 1 12 7.3a4.4 4.4 0 0 1 7.5 2.6C19.5 15.6 12 20 12 20z"/>',
  done: '<polyline points="5 12.5 10 17.5 19 7"/>',
  back: '<polyline points="14.5 5.5 8 12 14.5 18.5"/>',
};
const icon = (name) =>
  `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICON[name]}</svg>`;

/** A cover, if the track has one we may show (our own or https), else a quiet placeholder. */
function cover(track) {
  const src = coverUrl(track.thumbnail);
  return src
    ? `<img class="queue-cover" src="${escapeHtml(src)}" alt="" loading="lazy" referrerpolicy="no-referrer" />`
    : '<span class="queue-cover"></span>';
}

/** Its cover, as the button that plays it right away. The server knows it by its key, or by its id while it waits. */
const playCover = (track, id) => `
        <button class="cover-btn" ${id ? `data-now-id="${escapeHtml(id)}"` : `data-now="${escapeHtml(track.key ?? songKey(track))}"`} type="button" aria-label="Play ${escapeHtml(track.title)} now" title="Play now">
          ${cover(track)}<svg class="cover-play" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><use href="#iconPlay" /></svg>
        </button>`;

/** One song in a list. `meta` and `actions` are HTML; `id` is that of a waiting song. */
function songRow(track, { meta = escapeHtml(track.artist), actions = '', className = '', attrs = '', id } = {}) {
  return `
      <li class="queue-item ${className}" ${attrs}>
        ${playCover(track, id)}
        <div class="queue-main">
          <div class="queue-title">${escapeHtml(track.title)}</div>
          <div class="queue-meta">${meta}</div>
        </div>
        <span class="queue-duration">${formatTime(track.duration)}</span>
        <div class="queue-actions">${actions}</div>
      </li>`;
}

/** Who asked for a song, and its artist. `when` comes first: on a phone the end of the line is cut off. */
const askedBy = (track, by = track.requestedBy, when = '') =>
  by === 'Autoplay'
    ? `${when}${escapeHtml(track.artist)} · picked by Autoplay`
    : `${track.secret ? pickerFace(track) : face(by)}${when}${escapeHtml(track.artist)}<span class="asker"> · ${escapeHtml(by)}</span>`;

// What you can do with a song in any list. The server knows it by its key.
const heart = (key) => (me() ? `<button class="row-icon-btn heart" data-like="${escapeHtml(key)}" type="button">${icon('heart')}</button>` : '');
const nextBtn = (key, title) => `<button class="row-icon-btn" data-next="${escapeHtml(key)}" type="button" aria-label="Play ${escapeHtml(title)} next" title="Play next">${icon('next')}</button>`;
const addBtn = (key, title) => `<button class="row-icon-btn" data-add="${escapeHtml(key)}" type="button" aria-label="Add ${escapeHtml(title)} to the queue" title="Add to the queue">${icon('add')}</button>`;

/** 21:46, the way this device writes it. */
const clock = (at) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Admins remove any song, everyone else their own (the server checks it too). */
const mayRemove = (item) =>
  viewer?.admin || (item.requesterId ? item.requesterId === viewer?.id : item.requestedBy === viewer?.name);

function renderQueue(queue, recent) {
  // Keep the keyboard where it was: on the same button of the same song, or of the one now in its place.
  const focused = el('queueList').contains(document.activeElement) && document.activeElement.closest('.queue-item[data-id]');
  const focus = focused && { id: focused.dataset.id, index: upcoming().indexOf(focused), grip: document.activeElement.matches('[data-q-grip]') };
  el('queueCount').textContent = queue.length;
  const parts = [];

  if (queue.length) {
    const total = queue.reduce((sum, t) => sum + (t.duration || 0), 0);
    parts.push(`
      <li class="queue-heading">
        <span>Up next <span class="queue-sum">· ${plural(queue.length, 'song')} · ${formatTime(total)}<span id="queueUntil"></span></span></span>
        <button class="queue-clear" data-q-clear data-admin-only type="button">Clear</button>
      </li>`);
    queue.forEach((item, i) => {
      const id = escapeHtml(item.id);
      const title = escapeHtml(item.title);
      parts.push(songRow(item, {
        id: item.id,
        attrs: `data-id="${id}"`,
        meta: `${askedBy(item)}${item.origin === 'spotify_matched' ? ' · via Spotify' : ''}`,
        actions: `
          ${heart(songKey(item))}
          ${i ? `<button class="row-icon-btn to-top" data-q-first="${id}" type="button" aria-label="Play ${title} next" title="Play next">${icon('next')}</button>` : ''}
          ${mayRemove(item) ? `<button class="row-icon-btn" data-q-remove="${id}" type="button" aria-label="Remove ${title}">${icon('remove')}</button>` : ''}
          <button class="row-icon-btn queue-grip" data-q-grip type="button" aria-label="Move ${title}: drag, or use the arrow keys">${icon('grip')}</button>`,
      }));
    });
  } else {
    parts.push(`
      <li class="queue-empty">
        <div class="queue-empty-title">Nothing up next.</div>
        <div class="queue-empty-hint">Search a song, or <code>/play</code> in Discord.</div>
        <button class="btn-outline" id="favoritesBtn" data-q-favorites type="button" hidden>Play your favourites</button>
        <div class="queue-empty-actions" data-sim-only>
          <button class="btn-outline" data-quick-add="lofi chill beats" type="button">+ Lofi Beats</button>
          <button class="btn-outline" data-quick-add="Neon Harbor Golden Hour" type="button">+ Golden Hour</button>
          <button class="btn-outline" data-quick-add="Velvet Circuit Midnight Overpass" type="button">+ Midnight Overpass</button>
        </div>
      </li>`);
  }
  if (recent.length) {
    parts.push('<li class="queue-heading past">Played earlier</li>');
    for (const item of recent) {
      parts.push(songRow(item, {
        className: 'past',
        meta: askedBy(item),
        actions: heart(songKey(item)) + addBtn(songKey(item), item.title),
      }));
    }
  }
  el('queueList').innerHTML = parts.join('');
  if (focus) {
    const rows = upcoming();
    const row = rows.find((r) => r.dataset.id === focus.id) ?? rows[Math.min(focus.index, rows.length - 1)];
    (row?.querySelector(focus.grip ? '[data-q-grip]' : '[data-q-remove]') ?? el('webQueueInput')).focus({ preventScroll: true });
  }
  renderMine();
}

function renderSettings(engine) {
  const vc = engine.voiceChannel;
  const sp = engine.spotify;
  // No Connect device (turned off): no Spotify controls, and no handover to choose.
  el('spotifyRow').hidden = !sp.available;
  el('policyRow').hidden = !sp.available;
  el('quickSpotifyBtn').hidden = !sp.available;
  // Rebuilt only on change: state arrives every second, and a rebuilt link loses clicks.
  const spotifyKey = JSON.stringify([sp.pairing, sp.playing, sp.connected, sp.deviceName, engine.mode]);
  if (spotifyKey !== lastSpotifyKey) {
    lastSpotifyKey = spotifyKey;
    renderSpotifyDesc(sp, engine.mode);
  }
  el('spJamBtn').textContent = sp.jamActive ? 'End Jam' : 'Start Jam';

  const jamKey = JSON.stringify([sp.jamActive, sp.jamUrl, sp.jamParticipants]);
  if (jamKey !== lastJamKey) {
    lastJamKey = jamKey;
    const jamBanner = el('jamBanner');
    jamBanner.classList.toggle('hidden', !sp.jamActive);
    jamBanner.innerHTML = sp.jamActive
      ? `<strong>Spotify Jam active</strong> · ${escapeHtml(sp.jamUrl)} · Listeners: ${escapeHtml(sp.jamParticipants.join(', '))}`
      : '';
  }

  const policyDescriptions = {
    queue_priority: '/play pauses Spotify and takes over.',
    spotify_priority: 'Spotify keeps playing; songs wait in the queue.',
    strict_lock: 'Whoever plays first goes on until it is stopped.',
  };
  el('policyDesc').textContent = policyDescriptions[engine.handoverPolicy] || '';
  document.querySelectorAll('#policySegmented .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.policy === engine.handoverPolicy);
  });

  const cookieDescriptions = {
    valid_premium: 'Signed in with your Premium cookies: the best sound quality.',
    none: 'No cookies: standard sound quality.',
    expired: 'Your cookies expired: standard sound quality until you replace them.',
  };
  el('cookieDesc').textContent = cookieDescriptions[engine.ytDlp.cookieStatus] || '';
  document.querySelectorAll('#cookieSegmented .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.cookie === engine.ytDlp.cookieStatus);
  });

  const stream = engine.currentTrack?.streamInfo;
  el('audioDesc').textContent = [stream?.engine, stream?.bitrate, engine.pipeline.codec, `${engine.pipeline.ramMb} MB RAM`].filter(Boolean).join(' · ');

  el('toggleVoiceBtn').textContent = vc.connected ? 'Leave' : 'Join';
  el('toggleEmptyBtn').textContent = vc.listeners.length === 0 ? 'Add listeners' : 'Empty channel';
}

function renderSpotifyDesc(sp, mode) {
  const desc = el('spotifyDesc');
  if (sp.pairing && /^https:\/\//.test(sp.pairing.url)) {
    desc.innerHTML = `Pair your Spotify account: <a href="${escapeHtml(sp.pairing.url)}" target="_blank" rel="noopener noreferrer">open the link</a> · code <strong>${escapeHtml(sp.pairing.code)}</strong>`;
    return;
  }
  desc.textContent = sp.playing
    ? `Streaming on "${sp.deviceName}"`
    : sp.connected
      ? `Paused on "${sp.deviceName}"`
      : mode === 'production'
        ? `Pick "${sp.deviceName}" under "Connect to a device" in the Spotify app`
        : `Standby as "${sp.deviceName}"`;
}

const spotifyAction = (action) => apiPost('/api/spotify/connect', { action });

/** What every slash command does, behind the ? (the same list /help shows). */
function renderCommands(commands) {
  el('commandList').innerHTML = commands.map(([command, what]) => `<dt>${escapeHtml(command)}</dt><dd>${escapeHtml(what)}</dd>`).join('');
}

function renderDiscordMessages(messages) {
  const feed = el('chatFeed');
  const atBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 24;
  if (!messages.length) {
    feed.innerHTML = '<p class="chat-empty">Commands from Discord show up here.</p>';
    return;
  }
  feed.innerHTML = messages
    .map((m) => {
      // A user's slash command as a chip, its name in bold: "/play never gonna…"
      const command = !m.isBot && /^\/\S+/.exec(m.text);
      const body = command
        ? `<div class="chat-command"><b>${escapeHtml(command[0])}</b>${escapeHtml(m.text.slice(command[0].length))}</div>`
        : `<div class="chat-text">${escapeHtml(m.text)}</div>`;
      return `
    <div class="chat-msg ${m.isBot ? 'bot-msg' : 'user-msg'}">
      <span class="chat-avatar" aria-hidden="true">${escapeHtml([...m.author.trim()][0]?.toUpperCase() ?? '?')}</span>
      <div class="chat-head">
        <span class="chat-author">${escapeHtml(m.author)}</span>
        <span class="chat-time">${escapeHtml(m.time)}</span>
      </div>
      ${body}
    </div>`;
    })
    .join('');
  if (atBottom) feed.scrollTop = feed.scrollHeight;
}

function renderLogs(logs) {
  el('logFeed').innerHTML = logs
    .map(
      (entry) => `
    <div class="log-entry log-${logLevel(entry.level)}">
      <span class="log-time">${escapeHtml(entry.time)}</span>
      <span class="log-src">${escapeHtml(entry.source)}</span>
      <span class="log-msg">${escapeHtml(entry.message)}</span>
    </div>`
    )
    .join('');
}

function prependLog(entry) {
  const feed = el('logFeed');
  const div = document.createElement('div');
  div.className = `log-entry log-${logLevel(entry.level)}`;
  div.innerHTML = `
    <span class="log-time">${escapeHtml(entry.time)}</span>
    <span class="log-src">${escapeHtml(entry.source)}</span>
    <span class="log-msg">${escapeHtml(entry.message)}</span>`;
  feed.prepend(div);
  while (feed.children.length > 60) {
    feed.lastElementChild.remove();
  }
}

// Theme (dark / light): the button at the top, or in the settings.
function setTheme(theme) {
  root.setAttribute('data-theme', theme);
  document.querySelector('meta[name="theme-color"]').content = theme === 'dark' ? '#14171c' : '#f6f7f9';
  for (const btn of el('themeSegmented').children) btn.classList.toggle('active', btn.dataset.themePick === theme);
}
function pickTheme(theme) {
  setTheme(theme);
  stored.set('fleetsound-theme', theme);
}
el('themeToggle').addEventListener('click', () => pickTheme(root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark'));
el('themeSegmented').addEventListener('click', ({ target }) => target.dataset.themePick && pickTheme(target.dataset.themePick));
const savedTheme = stored.get('fleetsound-theme');
setTheme(/^(light|dark)$/.test(savedTheme) ? savedTheme : matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');

// Commands and shortcuts; a click beside the window closes it too.
el('helpBtn').addEventListener('click', () => el('help').showModal());
el('help').addEventListener('click', (e) => {
  if (e.target === el('help')) el('help').close();
});

/** Shows a page. Settings, and on a computer the search results, have no tab of their own. */
function openTab(name) {
  if (name !== root.dataset.tab && oneColumn.matches) scrollTo(0, 0);
  root.dataset.tab = name;
  for (const tab of document.querySelectorAll('.tab')) {
    tab.classList.toggle('active', tab.dataset.tab === name);
    tab.setAttribute('aria-selected', String(tab.dataset.tab === name));
  }
  for (const view of document.querySelectorAll('.tab-view')) view.classList.toggle('active', view.id === `view-${name}`);
  el('settingsBtn').setAttribute('aria-pressed', String(name === 'settings'));
  loadFavourites();
  loadPlaylists();
  loadPlayed();
  if (name === 'search' && searchedFor === null) searchFor('');
}
document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => openTab(tab.dataset.tab)));
el('settingsBtn').addEventListener('click', () => openTab(root.dataset.tab === 'settings' ? 'queue' : 'settings'));

// The arrow keys move between the tabs.
document.querySelector('.tabs').addEventListener('keydown', (e) => {
  const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
  if (!step) return;
  e.preventDefault();
  const tabs = [...document.querySelectorAll('.tab')].filter((t) => t.checkVisibility?.() ?? t.offsetParent);
  const next = tabs[(tabs.indexOf(document.activeElement) + step + tabs.length) % tabs.length];
  next.focus();
  next.click();
});

// Transport & Volume
document.querySelectorAll('[data-player-action]').forEach((btn) => {
  btn.addEventListener('click', () => {
    apiPost('/api/player/control', { action: btn.dataset.playerAction, actor: 'Web UI' });
  });
});

el('joinBtn').addEventListener('click', async () => {
  el('joinBtn').disabled = true;
  say('Joining…');
  const res = await apiPost('/api/voice/join');
  el('joinBtn').disabled = false;
  if (res.ok) say();
});

el('quickSpotifyBtn').addEventListener('click', () => {
  spotifyAction(latestState?.spotify.playing ? 'stop' : 'start');
});

el('volumeSlider').addEventListener('pointerdown', () => (draggingVolume = true));
// A click that leaves the value as it was fires no "change": let go of the slider anyway.
for (const type of ['pointerup', 'pointercancel']) el('volumeSlider').addEventListener(type, () => (draggingVolume = false));
el('volumeSlider').addEventListener('input', (e) => {
  e.target.style.setProperty('--vol', `${e.target.value}%`);
  el('volumeValue').textContent = `${e.target.value}%`;
});

el('volumeSlider').addEventListener('change', (e) => {
  draggingVolume = false;
  apiPost('/api/player/control', { action: 'volume', value: Number(e.target.value), actor: 'Web UI' });
});
/** The arrow keys: quick presses are sent once, at the end. */
let volumeTimer = null;
function volumeBy(step) {
  const slider = el('volumeSlider');
  draggingVolume = true; // the server's state doesn't move it back meanwhile
  slider.value = Number(slider.value) + step;
  slider.dispatchEvent(new Event('input'));
  clearTimeout(volumeTimer);
  volumeTimer = setTimeout(() => slider.dispatchEvent(new Event('change')), 300);
}

// --- Seeking: the waveform is the slider. Drag it, or use the arrow keys; it is sent once, at the end ---
let seekAt = null; // where someone is seeking to, in seconds; shown until it is sent
let seekTimer = null;
let seekPointer = null; // the finger or mouse that drags

function seekTo(seconds, { wait = 0, hold = false } = {}) {
  const track = latestState?.currentTrack;
  if (!track?.duration) return;
  seekAt = Math.max(0, Math.min(track.duration - 1, Math.floor(seconds)));
  renderProgress(track);
  clearTimeout(seekTimer);
  if (hold) return;
  seekTimer = setTimeout(async () => {
    const before = track.elapsed;
    track.elapsed = seekAt;
    stateAt = performance.now();
    seekAt = null;
    const res = await apiPost('/api/player/control', { action: 'seek', value: track.elapsed, actor: 'Web UI' });
    if (res.ok !== false) return;
    track.elapsed = before; // refused (Spotify is only moved in its own app): back to where it is
    renderProgress(latestState?.currentTrack);
  }, wait);
}
/** Ten seconds back or ahead; quick presses add up to one jump. */
const seekBy = (seconds) => seekTo((seekAt ?? latestState?.currentTrack?.elapsed ?? 0) + seconds, { wait: 300 });

function stopSeeking() {
  clearTimeout(seekTimer);
  seekAt = null;
  seekPointer = null;
}

function seekToPointer(e, hold) {
  if (e.pointerId !== seekPointer) return;
  const { left, width } = el('waveform').getBoundingClientRect();
  seekTo(((e.clientX - left) / width) * (latestState?.currentTrack?.duration ?? 0), { hold });
}
el('seek').addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  el('seek').setPointerCapture(e.pointerId);
  seekPointer = e.pointerId;
  seekToPointer(e, true);
});
el('seek').addEventListener('pointermove', (e) => seekToPointer(e, true));
el('seek').addEventListener('pointerup', (e) => {
  seekToPointer(e, false);
  seekPointer = null;
});
el('seek').addEventListener('pointercancel', () => { // the finger was scrolling the page
  stopSeeking();
  renderProgress(latestState?.currentTrack);
});
el('seek').addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const step = { ArrowRight: 10, ArrowUp: 10, ArrowLeft: -10, ArrowDown: -10, PageUp: 30, PageDown: -30, Home: -Infinity, End: Infinity }[e.key];
  if (!step) return;
  e.preventDefault();
  seekBy(step);
});

// --- The dock: only while a song plays and the player's own buttons are out of view ---
let playerInView = true;
function showDock() {
  el('dockSong').hidden = playerInView || !latestState?.currentTrack;
}
new IntersectionObserver(([entry]) => {
  playerInView = entry.isIntersecting;
  showDock();
}, { rootMargin: '-60px 0px 0px' }).observe(document.querySelector('.transport'));
el('dockBack').addEventListener('click', () => {
  openTab('queue');
  scrollTo({ top: 0, behavior: reducedMotion.matches ? 'auto' : 'smooth' });
  el('playPauseBtn').focus({ preventScroll: true });
});
el('undoBtn').addEventListener('click', undo);

// Keyboard shortcuts: the list is in index.html, behind the ?.
document.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]')) return;
  const active = document.activeElement;
  const isTyping = active?.matches('input:not([type="range"]), textarea') || active?.isContentEditable;

  if (e.key === 'Escape') {
    if (isTyping) active.blur();
    else if (root.dataset.tab === 'search' && !oneColumn.matches) openTab('queue'); // the results have no tab there
    return;
  }
  if (undoToken && e.key === 'z' && (e.ctrlKey || e.metaKey) && !isTyping) {
    e.preventDefault();
    undo();
    return;
  }
  // Leave typing, browser shortcuts (Alt+← is Back) and focused controls alone.
  if (isTyping || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === '/') {
    e.preventDefault();
    if (!el('webQueueForm').checkVisibility()) openTab('search');
    el('webQueueInput').focus();
    return;
  }
  const pad = /^[1-9]$/.test(e.key) && el('soundGrid').offsetParent && el('soundGrid').children[e.key - 1];
  if (pad?.dataset?.sound) {
    apiPost('/api/sounds/play', { name: pad.dataset.sound });
    return;
  }
  if (active?.closest('button, a, select, summary, input, [role="tab"], [role="slider"]')) return;

  const fits = root.scrollHeight <= innerHeight; // else the arrows scroll the page
  if (e.code === 'Space') {
    e.preventDefault();
    apiPost('/api/player/control', { action: 'toggle', actor: 'Keyboard' });
  } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    e.preventDefault();
    seekBy(e.key === 'ArrowRight' ? 10 : -10);
  } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && viewer?.admin && fits) {
    e.preventDefault();
    volumeBy(e.key === 'ArrowUp' ? 5 : -5);
  }
});

// --- The search field: a link or a song you know goes into the queue, words give a list to choose from ---
const isLink = (query) => /^(https?:\/\/|spotify:)/i.test(query);
const choose = ({ value, kind }) => (kind === 'search' && !isLink(value) ? searchFor(value) : addToQueue(value));

el('webQueueForm').addEventListener('submit', (e) => {
  e.preventDefault();
  choose(suggestions[suggestAt] ?? { value: el('webQueueInput').value.trim(), kind: 'search' });
});

let searchedFor = null; // the search whose songs show ('' for the ones you know)

async function searchFor(query) {
  const input = el('webQueueInput');
  closeSuggestions();
  if (!query && searchedFor) return; // an empty field: what was found stays
  if (query) input.value = query;
  if (oneColumn.matches) input.blur(); // the keyboard makes room for the songs
  searchedFor = query;
  if (root.dataset.tab !== 'search') openTab('search');
  const ask = (more) =>
    fetch(`/api/search?${new URLSearchParams({ q: query, user: currentUser, ...more })}`).then((r) => r.json()).catch(() => ({ error: 'Connection lost. Try again in a moment.' }));
  const youTube = query && ask();
  // The songs you know are there at once; YouTube takes a few seconds.
  const { known = [] } = await ask({ only: 'known' });
  if (query === searchedFor) renderResults(query, known);
  if (!query) return;
  const res = await youTube;
  if (query !== searchedFor) return;
  if (!res.ok) searchedFor = null; // asked again next time
  renderResults(query, known, res.found ?? [], res.ok ? `Nothing found for "${query}".` : res.error);
  // Type, Enter, Enter: the first song is ready to be added.
  if (!oneColumn.matches && [input, document.body].includes(document.activeElement)) el('searchList').querySelector('[data-add]')?.focus();
}

function renderResults(query, known, found = null, nothing = '') {
  const rows = (songs) => songs.map((s) => songRow(s, { actions: heart(s.key) + nextBtn(s.key, s.title) + addBtn(s.key, s.title) })).join('');
  const others = found?.filter((s) => !known.some((k) => k.key === s.key));
  const note = (text) => `<li class="queue-note">${escapeHtml(text)}</li>`;
  el('searchList').innerHTML = [
    known.length ? `<li class="queue-heading">${query ? 'Played before' : 'Songs you know'}</li>${rows(known)}` : '',
    query ? `<li class="queue-heading">YouTube</li>${!found ? note('Searching…') : others.length ? rows(others) : note(nothing)}` : '',
    !query && !known.length ? note('Type a song or an artist, or paste a YouTube or Spotify link.') : '',
  ].join('');
  markLiked();
}

// The buttons of a song, in any list.
document.addEventListener('click', async ({ target }) => {
  const btn = target.closest?.('[data-now], [data-now-id], [data-add], [data-next], [data-like]');
  if (!btn) return;
  const { now, nowId, add: last, next, like } = btn.dataset;
  btn.disabled = true; // one song per click, however long it takes
  if (btn.matches('.cover-btn')) {
    const res = await apiPost('/api/queue/play', { id: nowId, key: now, user: currentUser });
    if (res.ok) say(`${res.title} plays now.`);
  } else if (like !== undefined) await apiPost('/api/profile/like', { key: like, user: currentUser });
  else {
    const res = await apiPost('/api/queue/song', { key: next ?? last, next: next !== undefined, user: currentUser });
    if (res.ok) {
      say(next === undefined ? added(res.added) : `${res.added[0].title} plays next.`);
      const before = btn.innerHTML;
      btn.innerHTML = icon('done');
      setTimeout(() => (btn.innerHTML = before), 1500);
    }
  }
  btn.disabled = false;
});

async function addToQueue(query) {
  const input = el('webQueueInput');
  closeSuggestions();
  if (!query || input.readOnly) return; // still busy with the one before
  input.value = query;
  input.readOnly = true;
  if (await add(query)) input.value = ''; // what was typed stays when it failed
  input.readOnly = false;
}

/** Resolving a real track takes a few seconds, and can fail. */
async function add(query) {
  say('Searching…');
  const res = await apiPost('/api/queue/add', { query, user: currentUser });
  if (res.ok) say(added(res.added));
  return res.ok;
}
const added = (tracks = []) => (tracks.length === 1 ? `Added ${tracks[0].title}.` : `Added ${tracks.length} songs.`);

// --- Suggestions while typing: your favourites and recent songs first, then YouTube's ---
let suggestions = [];
let suggestAt = -1; // the highlighted suggestion, or -1 for what was typed
let suggestAsked = 0; // only the newest answer is shown
let suggestTimer = null;
const SUGGEST_MARK = { favorite: '♥', recent: '↺', search: '' };

function closeSuggestions() {
  suggestions = [];
  suggestAt = -1;
  suggestAsked += 1;
  el('suggestList').hidden = true;
  el('webQueueInput').setAttribute('aria-expanded', 'false');
  el('webQueueInput').removeAttribute('aria-activedescendant');
}

function showSuggestions(items) {
  suggestions = items;
  suggestAt = -1;
  const list = el('suggestList');
  list.innerHTML = items
    .map((s, i) => `<li role="option" id="suggest-${i}" data-suggest="${i}" class="suggest-${s.kind}">`
      + `<span class="suggest-mark" aria-hidden="true">${SUGGEST_MARK[s.kind] ?? ''}</span>`
      + `<span class="suggest-label">${escapeHtml(s.label)}</span>`
      + (s.detail ? `<span class="suggest-detail">${escapeHtml(s.detail)}</span>` : '')
      + '</li>')
    .join('');
  list.hidden = !items.length;
  el('webQueueInput').setAttribute('aria-expanded', String(Boolean(items.length)));
}

function highlightSuggestion(index) {
  suggestAt = index;
  for (const row of el('suggestList').children) row.classList.toggle('active', Number(row.dataset.suggest) === index);
  const input = el('webQueueInput');
  if (index >= 0) input.setAttribute('aria-activedescendant', `suggest-${index}`);
  else input.removeAttribute('aria-activedescendant');
}

async function askSuggestions() {
  const asked = ++suggestAsked;
  const q = el('webQueueInput').value.slice(0, 100);
  const params = new URLSearchParams({ q, user: currentUser });
  const res = await fetch(`/api/suggest?${params}`).then((r) => r.json()).catch(() => null);
  if (asked !== suggestAsked || document.activeElement !== el('webQueueInput')) return;
  showSuggestions(res?.items ?? []);
}

el('webQueueInput').addEventListener('input', () => {
  clearTimeout(suggestTimer);
  suggestTimer = setTimeout(askSuggestions, 150);
});
el('webQueueInput').addEventListener('focus', ({ target }) => {
  target.select(); // the search before makes way for the next one
  if (!target.value && root.dataset.tab !== 'search') askSuggestions(); // the songs you know, unless the page shows them
});
el('webQueueInput').addEventListener('blur', () => setTimeout(closeSuggestions, 120));
el('webQueueInput').addEventListener('keydown', (e) => {
  if (el('suggestList').hidden) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const step = e.key === 'ArrowDown' ? 1 : -1;
    highlightSuggestion(Math.max(-1, Math.min(suggestions.length - 1, suggestAt + step)));
  } else if (e.key === 'Escape') {
    e.stopPropagation(); // the first one only closes the list, the next one leaves the field
    closeSuggestions();
  }
});
// mousedown, not click: it comes before the field loses focus.
el('suggestList').addEventListener('mousedown', (e) => {
  const row = e.target.closest('[data-suggest]');
  if (!row) return;
  e.preventDefault();
  choose(suggestions[Number(row.dataset.suggest)]);
});

el('queueList').addEventListener('click', (e) => {
  const quickBtn = e.target.closest('[data-quick-add]');
  if (quickBtn) {
    quickBtn.disabled = true; // one song per click, however long it takes
    add(quickBtn.dataset.quickAdd).then(() => (quickBtn.disabled = false));
    return;
  }
  if (e.target.closest('[data-q-favorites]')) {
    apiPost('/api/profile/favorites', { user: currentUser });
    return;
  }
  if (e.target.closest('[data-q-clear]')) {
    apiPost('/api/queue/clear').then((res) => res.ok && say(`Cleared ${plural(res.removed, 'song')}.`, res.undo));
    return;
  }
  const firstBtn = e.target.closest('[data-q-first]');
  if (firstBtn) {
    apiPost('/api/queue/move', { id: firstBtn.dataset.qFirst, to: 0 });
    return;
  }
  const removeBtn = e.target.closest('[data-q-remove]');
  if (removeBtn) {
    const { title } = latestState.queue.find((t) => t.id === removeBtn.dataset.qRemove) ?? {};
    apiPost('/api/queue/remove', { id: removeBtn.dataset.qRemove }).then((res) => res.ok && say(`Removed ${title}.`, res.undo));
    return;
  }
});

// Reordering: drag a song by its grip (mouse or touch), or focus the grip and use ↑ ↓.
const upcoming = () => [...el('queueList').querySelectorAll('.queue-item[data-id]')];

el('queueList').addEventListener('pointerdown', (e) => {
  const grip = e.target.closest('[data-q-grip]');
  if (!grip || e.button !== 0) return;
  e.preventDefault();
  dragging = grip.closest('.queue-item');
  dragging.classList.add('dragging');
  // By the list, not the grip: that one moves along with its row, and loses the pointer by it.
  el('queueList').setPointerCapture(e.pointerId);
});

el('queueList').addEventListener('pointermove', (e) => {
  if (!dragging) return;
  // The row goes before the first other row whose middle is below the pointer.
  const others = upcoming().filter((row) => row !== dragging);
  const before = others.find((row) => {
    const box = row.getBoundingClientRect();
    return e.clientY < box.top + box.height / 2;
  });
  if (before) before.before(dragging);
  else others.at(-1)?.after(dragging);
  // A long list moves along: its neighbours stay in view.
  for (const near of [dragging.previousElementSibling, dragging.nextElementSibling]) near?.scrollIntoView({ block: 'nearest' });
});

/** Shows the queue as the server has it. */
function redrawQueue() {
  lastQueueKey = null;
  if (latestState) renderEngine(latestState);
}

el('queueList').addEventListener('pointerup', () => {
  if (!dragging) return;
  const row = dragging;
  dragging = null;
  row.classList.remove('dragging');
  lastQueueKey = null; // show the server's order once it answers
  apiPost('/api/queue/move', { id: row.dataset.id, to: upcoming().indexOf(row) }).then((res) => res.ok || redrawQueue());
});
// Always comes last. Still dragging then? The browser took the pointer away: nothing moves.
el('queueList').addEventListener('lostpointercapture', (e) => {
  if (!dragging || e.target !== el('queueList')) return;
  dragging = null;
  redrawQueue();
});

el('queueList').addEventListener('keydown', (e) => {
  const grip = e.target.closest('[data-q-grip]');
  if (!grip || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
  e.preventDefault();
  const row = grip.closest('.queue-item');
  const to = upcoming().indexOf(row) + (e.key === 'ArrowUp' ? -1 : 1);
  if (to < 0 || to >= upcoming().length) return;
  lastQueueKey = null;
  apiPost('/api/queue/move', { id: row.dataset.id, to }).then(() =>
    // Keep the keyboard on the song that moved.
    requestAnimationFrame(() => el('queueList').querySelector(`[data-id="${CSS.escape(row.dataset.id)}"] [data-q-grip]`)?.focus())
  );
});

// Taking turns, autoplay and the secret queue: the switches under the queue.
for (const [id, url] of [['fairBtn', '/api/settings/fair'], ['autoplayBtn', '/api/settings/autoplay'], ['secretBtn', '/api/settings/secret']]) {
  el(id).addEventListener('click', () => apiPost(url, { on: el(id).getAttribute('aria-pressed') !== 'true' }));
}

// Discord tab
el('userPills').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-user]');
  if (!btn) return;
  currentUser = btn.dataset.user;
  renderMine();
  document.querySelectorAll('#userPills .seg-btn').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
});

el('discordForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = el('discordInput');
  let cmd = input.value.trim();
  if (!cmd) return;
  if (!cmd.startsWith('/')) cmd = `/${cmd}`;
  input.value = '';
  await apiPost('/api/discord/command', { user: currentUser, command: cmd });
});

document.querySelectorAll('[data-cmd]').forEach((btn) => {
  btn.addEventListener('click', () => {
    apiPost('/api/discord/command', { user: currentUser, command: btn.dataset.cmd });
  });
});

// Settings
el('spStartBtn').addEventListener('click', () => spotifyAction('start'));
el('spJamBtn').addEventListener('click', () => spotifyAction('jam'));
el('spStopBtn').addEventListener('click', () => spotifyAction('stop'));

el('policySegmented').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-policy]');
  if (!btn) return;
  apiPost('/api/settings/policy', { policy: btn.dataset.policy });
});

el('cookieSegmented').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-cookie]');
  if (!btn) return;
  apiPost('/api/settings/cookies', { status: btn.dataset.cookie });
});

el('toggleVoiceBtn').addEventListener('click', () => {
  if (!latestState) return;
  apiPost('/api/voice/connection', { connected: !latestState.voiceChannel.connected });
});

el('toggleEmptyBtn').addEventListener('click', () => {
  if (!latestState) return;
  const next = latestState.voiceChannel.listeners.length === 0 ? ['You (Admin)', 'Alex', 'Sam'] : [];
  apiPost('/api/voice/listeners', { listeners: next });
});

// --- Lyrics: the song's lines in the stage, the current one lit, as the song plays ---------
let lyricsOn = stored.get('fleetsound-lyrics') === 'on';
let lyricsFor; // the track id the shown lines belong to
let lyricLines = [];
let litLine = -1;
let stateAt = performance.now(); // when the last elapsed time arrived, to move between ticks

function songSeconds() {
  const t = latestState?.currentTrack;
  if (!t) return 0;
  return t.elapsed + (latestState.isPlaying ? (performance.now() - stateAt) / 1000 : 0);
}

async function loadLyrics() {
  const id = latestState?.currentTrack?.id ?? null;
  if (!lyricsOn || id === lyricsFor) return;
  lyricsFor = id;
  lyricLines = [];
  litLine = -1;
  const box = el('lyrics');
  box.innerHTML = id ? '<p class="lyrics-note">Looking for lyrics…</p>' : '<p class="lyrics-note">Nothing playing.</p>';
  if (!id) return;
  const res = await fetch('/api/lyrics').then((r) => r.json()).catch(() => null);
  if (!res?.ok && id === lyricsFor) {
    lyricsFor = undefined; // asked again with the next change, or once the connection is back
    box.innerHTML = '<p class="lyrics-note">Could not load the lyrics.</p>';
    return;
  }
  if (res?.trackId !== lyricsFor) return; // the song changed meanwhile
  lyricLines = res.lines ?? [];
  box.innerHTML = lyricLines.length
    ? lyricLines.map((l) => `<p data-at="${l.at}">${escapeHtml(l.text)}</p>`).join('')
    : '<p class="lyrics-note">No lyrics found for this song.</p>';
  box.scrollTop = 0;
}

function showLyrics(on) {
  lyricsOn = on;
  stored.set('fleetsound-lyrics', on ? 'on' : 'off');
  el('lyricsBtn').setAttribute('aria-pressed', String(on));
  el('stage').classList.toggle('show-lyrics', on);
  el('lyrics').hidden = !on;
  lyricsFor = undefined;
  loadLyrics();
}

// The lit line follows the song; the view scrolls it to the middle, gently.
setInterval(() => {
  if (!lyricsOn || !lyricLines.length) return;
  const now = songSeconds();
  let index = -1;
  while (index + 1 < lyricLines.length && lyricLines[index + 1].at <= now) index += 1;
  if (index === litLine) return;
  const rows = el('lyrics').children;
  rows[litLine]?.classList.remove('lit');
  litLine = index;
  const row = rows[index];
  if (!row) return;
  row.classList.add('lit');
  const box = el('lyrics');
  box.scrollTo({ top: row.offsetTop - box.clientHeight / 2 + row.offsetHeight / 2, behavior: reducedMotion.matches ? 'auto' : 'smooth' });
}, 200);

el('lyricsBtn').addEventListener('click', () => showLyrics(!lyricsOn));
el('lyrics').addEventListener('click', (e) => {
  const row = e.target.closest('[data-at]');
  if (row) seekTo(Number(row.dataset.at));
});

// --- Intros and favourites: yours, as a signed-in member (or who you send as, in the simulation) ---
const me = () => viewerKey ?? (latestState?.mode === 'simulation' ? currentUser : null);
const songKey = (t) => (/^https:\/\//.test(t.sourceUrl ?? '') ? t.sourceUrl : `${t.artist}|${t.title}`.toLowerCase());

// Own keys only: a member called "constructor" must not find Object's.
const myProfile = () => (Object.hasOwn(profiles, me() ?? '') ? profiles[me()] : { intro: null, outro: null, liked: [] });

/** The hearts in the lists: filled for your favourites. */
function markLiked() {
  const liked = new Set(myProfile().liked);
  for (const btn of document.querySelectorAll('[data-like]')) {
    const on = liked.has(btn.dataset.like);
    btn.setAttribute('aria-pressed', String(on));
    btn.title = on ? 'In your favourites · remove' : 'Save to your favourites';
    btn.setAttribute('aria-label', btn.title);
  }
}

function renderMine() {
  const mine = myProfile();
  const track = latestState?.currentTrack;
  const like = el('likeBtn');
  like.hidden = !me() || !track;
  const liked = Boolean(track && mine.liked.includes(songKey(track)));
  like.setAttribute('aria-pressed', String(liked));
  like.title = liked ? 'In your favourites · remove' : 'Save to your favourites';
  like.setAttribute('aria-label', like.title);

  const options = ['', ...sounds.map((s) => s.name).sort()];
  for (const which of ['intro', 'outro']) {
    el(`${which}Pick`).hidden = !me() || !sounds.length;
    const select = el(`${which}Select`);
    if (select.dataset.options !== options.join('|')) {
      select.dataset.options = options.join('|');
      select.innerHTML = options.map((n) => `<option value="${escapeHtml(n)}">${n ? escapeHtml(n) : 'None'}</option>`).join('');
    }
    select.value = mine[which] ?? '';
  }

  const fav = el('favoritesBtn');
  if (fav) fav.hidden = !mine.liked.length;
  el('favouritesTab').hidden = !me() && !features.playlists;
  el('libraryBar').hidden = !me(); // without a name there are no favourites, only the playlists
  if (!me() && features.playlists) showLibrary('playlists');
  favouritesKey = JSON.stringify([me(), mine.liked]);
  loadFavourites();
  markLiked();
}

// --- Favourites: your saved songs, newest first; fetched when the tab shows and they changed ---
let favouritesKey = null; // what the list should show
let favouritesShown = null; // what it shows

async function loadFavourites() {
  if (!el('view-favourites').classList.contains('active') || favouritesKey === favouritesShown) return;
  const key = favouritesKey;
  favouritesShown = key;
  const res = await fetch(`/api/favorites?${new URLSearchParams({ user: currentUser })}`).then((r) => r.json()).catch(() => null);
  if (key !== favouritesShown) return; // changed meanwhile: a newer answer is on its way
  if (!res?.ok) {
    favouritesShown = null; // asked again next time
    el('favouritesList').innerHTML = '<li class="queue-empty">Could not load your favourites. Open this tab again in a moment.</li>';
    return;
  }
  el('favouritesList').innerHTML = res.items.length
    ? `
      <li class="queue-heading">
        <span>Your favourites <span class="queue-sum">· ${plural(res.items.length, 'song')}</span></span>
        <button class="queue-clear" data-fav-all type="button" title="Add your favourites to the queue, shuffled (50 at most)">Shuffle all</button>
      </li>${res.items.map((f) => {
        const title = escapeHtml(f.title);
        const favKey = escapeHtml(f.key);
        return songRow(f, {
          actions: `
          <button class="row-icon-btn" data-fav-remove="${favKey}" data-title="${title}" type="button" aria-label="Remove ${title} from your favourites" title="Remove">${icon('remove')}</button>
          <button class="row-icon-btn" data-fav-add="${favKey}" type="button" aria-label="Add ${title} to the queue" title="Add to the queue">${icon('add')}</button>`,
        });
      }).join('')}`
    : `
      <li class="queue-empty">
        <div class="queue-empty-title">No favourites yet.</div>
        <div class="queue-empty-hint">Tap the heart beside a song, or <code>/like</code> in Discord.</div>
      </li>`;
}

// --- Playlists: the other half of the library ---
let libraryPage = 'favourites'; // or 'playlists'
let playlists = null; // the script behind them, once someone opened them

function showLibrary(page) {
  if (page === libraryPage) return;
  libraryPage = page;
  for (const btn of el('libraryPages').children) btn.classList.toggle('active', btn.dataset.page === page);
  el('favouritesList').hidden = page !== 'favourites';
  el('playlistForm').hidden = el('playlistList').hidden = page !== 'playlists';
  loadPlaylists();
}
el('libraryPages').addEventListener('click', ({ target }) => target.dataset.page && showLibrary(target.dataset.page));

async function loadPlaylists() {
  if (root.dataset.tab !== 'favourites' || libraryPage !== 'playlists') return;
  playlists ??= import(`/playlists.js?${el('version').textContent}`).then(({ createPlaylists }) =>
    createPlaylists({ el, escapeHtml, face, cover, songRow, heart, addBtn, icon, markLiked, longTime, plural, apiPost, added, say, user: () => currentUser }));
  await playlists.then((p) => p.load()).catch(() => {
    playlists = null; // asked again next time
    el('playlistList').innerHTML = '<li class="queue-empty">Could not load the playlists. Open this page again in a moment.</li>';
  });
}

// --- What played, evening by evening; fetched when the page shows, and again after each song ---
let playedPage = 'evenings'; // or 'stats'
let statistics = null; // the script behind the statistics, once someone opened them
let plays = null; // newest first
let playsMore = false; // the server has older ones

/** The evenings, or their numbers. */
function showPlayed(page) {
  if (page === playedPage) return;
  playedPage = page;
  for (const btn of el('playedPages').children) btn.classList.toggle('active', btn.dataset.page === page);
  el('playedList').hidden = page !== 'evenings';
  el('stats').hidden = el('statsPeriod').hidden = page !== 'stats';
  loadPlayed();
}
el('playedPages').addEventListener('click', ({ target }) => target.dataset.page && showPlayed(target.dataset.page));

async function loadStats() {
  statistics ??= import(`/stats.js?${el('version').textContent}`).then(({ createStats }) =>
    createStats({ el, escapeHtml, face, playCover, longTime, plural, clock, hueOf, addBtn, say }));
  await statistics.then((s) => s.load()).catch(() => {
    statistics = null; // asked again next time
    el('stats').innerHTML = '<p class="queue-empty">Could not load the statistics. Open this page again in a moment.</p>';
  });
}

async function loadPlayed(older = false) {
  if (root.dataset.tab !== 'played') return;
  if (playedPage === 'stats') return loadStats();
  const res = await fetch(`/api/played${older ? `?before=${plays?.at(-1).at ?? ''}` : ''}`).then((r) => r.json()).catch(() => null);
  if (!res?.ok) {
    if (!plays) el('playedList').innerHTML = '<li class="queue-empty">Could not load what played. Open this page again in a moment.</li>';
    return;
  }
  if (older || !plays) {
    plays = [...(plays ?? []), ...res.plays];
    playsMore = res.more;
  } else plays = [...res.plays.filter((p) => p.at > (plays[0]?.at ?? 0)), ...plays];
  renderPlayed();
}

const HOUR = 3600 * 1000;
/** The evening a song belongs to: the small hours are still the day before. */
const eveningOf = (at) => new Date(at - 6 * HOUR).toDateString();
function eveningName(at) {
  const now = Date.now();
  if (eveningOf(at) === eveningOf(now)) return new Date(now - 6 * HOUR).getHours() >= 12 ? 'Tonight' : 'Today';
  if (eveningOf(at) === eveningOf(now - 24 * HOUR)) return 'Yesterday';
  const recent = now - at < 6 * 24 * HOUR;
  return new Date(at - 6 * HOUR).toLocaleDateString('en-GB', recent ? { weekday: 'long' } : { weekday: 'long', day: 'numeric', month: 'long' });
}
const longTime = (seconds) => {
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};

/** Everyone who picked something, and who picked the most. */
function pickers(evening) {
  const count = new Map();
  for (const { by } of evening) if (by !== 'Autoplay') count.set(by, (count.get(by) ?? 0) + 1);
  const [first, second] = [...count].sort((a, b) => b[1] - a[1]);
  if (!second) return '';
  const names = [...count.keys()].slice(0, 8);
  return `<li class="evening-who"><span class="faces">${names.map((n) => face(n)).join('')}</span>${first[1] > second[1] ? `${escapeHtml(first[0])} picked the most` : ''}</li>`;
}

function renderPlayed() {
  const evenings = Map.groupBy?.(plays, (p) => eveningOf(p.at)) ?? plays.reduce((all, p) => all.set(eveningOf(p.at), [...(all.get(eveningOf(p.at)) ?? []), p]), new Map());
  el('playedList').innerHTML = [...evenings.values()].map((evening) => `
      <li class="queue-heading">
        <span>${eveningName(evening[0].at)} <span class="queue-sum">· ${plural(evening.length, 'song')} · ${longTime(evening.reduce((sum, p) => sum + p.played, 0))}</span></span>
        <button class="queue-clear" data-again="${evening.at(-1).at} ${evening[0].at}" type="button" title="Add these songs to the queue, without the skipped ones">Play it all again</button>
      </li>
      ${pickers(evening)}
      ${evening.map((p) => songRow(p, {
        meta: askedBy(p, p.by, `${p.skipped ? `Skipped after ${formatTime(p.played)}` : clock(p.at)} · `),
        actions: heart(p.key) + addBtn(p.key, p.title),
      })).join('')}`).join('')
    + (playsMore ? '<li class="queue-more"><button class="btn-outline" data-older type="button">Show older</button></li>' : '')
    || `
      <li class="queue-empty">
        <div class="queue-empty-title">Nothing played yet.</div>
        <div class="queue-empty-hint">Songs show up here once they have played.</div>
      </li>`;
  markLiked();
}

el('playedList').addEventListener('click', async ({ target }) => {
  const btn = target.closest('[data-again], [data-older]');
  if (!btn) return;
  btn.disabled = true;
  if (btn.dataset.again) {
    const [from, to] = btn.dataset.again.split(' ').map(Number);
    const res = await apiPost('/api/queue/again', { from, to, user: currentUser });
    if (res.ok) say(added(res.added));
  } else await loadPlayed(true);
  btn.disabled = false;
});

el('favouritesList').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-fav-all], [data-fav-add], [data-fav-remove]');
  if (!btn) return;
  const { favAdd, favRemove, title } = btn.dataset;
  btn.disabled = true; // one song per click, however long it takes
  const res = favRemove
    ? await apiPost('/api/profile/unlike', { key: favRemove, user: currentUser })
    : await apiPost('/api/profile/favorites', { key: favAdd, user: currentUser });
  btn.disabled = false;
  if (res.ok) say(favRemove ? `Removed ${title} from your favourites.` : added(res.added), res.undo);
});

el('likeBtn').addEventListener('click', () => apiPost('/api/profile/like', { user: currentUser }));
for (const which of ['intro', 'outro']) {
  el(`${which}Select`).addEventListener('change', (e) => apiPost(`/api/profile/${which}`, { sound: e.target.value || null, user: currentUser }));
}

// --- What admins can turn off: a switch each. What is off is not on the page at all ---
function renderFeatures(list = []) {
  features = Object.fromEntries(list.map((f) => [f.name, f.on]));
  for (const part of document.querySelectorAll('[data-feature]')) part.classList.toggle('off', !features[part.dataset.feature]);
  el('keptDesc').textContent = features.history
    ? `Every song and who picked it${features.people ? ', who skipped it, and who plays which sound' : ''}, for a year.`
    : 'Nothing about what plays or who listens.';
  if (!features.history && root.dataset.tab === 'played') openTab('queue');
  if (!features.stats) showPlayed('evenings');
  if (!features.playlists) showLibrary('favourites');

  const rows = el('featureList');
  if (rows.children.length !== list.length) {
    rows.innerHTML = list.map(({ name, title, about }) => `
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-title" id="feature-${name}">${escapeHtml(title)}</div>
          <div class="setting-desc">${escapeHtml(about)}${name === 'history' ? ' <button class="link-btn" id="eraseBtn" type="button">Erase it all</button>' : ''}</div>
        </div>
        <button class="switch" role="switch" data-switch="${name}" type="button" aria-labelledby="feature-${name}"></button>
      </div>`).join('');
  }
  for (const { name, set, needs } of list) {
    const btn = rows.querySelector(`[data-switch="${name}"]`);
    btn.setAttribute('aria-checked', String(set));
    btn.disabled = Boolean(needs) && !features[needs]; // it does nothing without the other one
  }
}
el('featureList').addEventListener('click', async ({ target }) => {
  if (target.dataset.switch) return apiPost('/api/settings/feature', { name: target.dataset.switch, on: target.getAttribute('aria-checked') !== 'true' });
  if (target.id !== 'eraseBtn' || !confirm('Erase everything that was kept: every song, who picked and skipped it, and who played which sound? This cannot be undone.')) return;
  const res = await apiPost('/api/history/erase');
  if (res.ok) say('The history is erased.');
});

// --- The soundboard: pads, the most used first. The order only changes with the list, never under a finger ---
function renderSounds(next = sounds) {
  sounds = next;
  renderMine();
  el('soundCount').textContent = sounds.length;
  // The field finds a sound as you type, and names a new one when you add a file.
  const search = el('soundName').value.trim().toLowerCase();
  const found = sounds.filter((s) => s.name.includes(search)).sort((a, b) => b.plays - a.plays || a.name.localeCompare(b.name));
  el('soundGrid').innerHTML = found.length
    ? found.map(({ name, emoji }, i) => `
      <button class="pad" type="button" data-sound="${escapeHtml(name)}" style="--hue:${hueOf(name)}" title="${escapeHtml(name)}">
        <span class="pad-emoji" aria-hidden="true">${escapeHtml(emoji ?? '🔊')}</span>
        <span class="pad-name">${escapeHtml(name)}</span>${i < 9 ? `<kbd class="key-hint" aria-hidden="true">${i + 1}</kbd>` : ''}
      </button>`).join('')
    : `<p class="sound-empty">${sounds.length
      ? `No sound called "${escapeHtml(search)}". Add a file to make it one.`
      : 'No sounds yet. Add a short clip: anything up to 15 seconds.'}</p>`;
}

/** Someone played a sound: their face on its pad, or a message where the pad is not in view. */
function flashSound({ name, by }) {
  const pad = [...el('soundGrid').children].find((b) => b.dataset.sound === name);
  if (!pad?.offsetParent) {
    if (!undoToken && !el('status').textContent.endsWith('…')) say(`${by} played ${name}.`);
    return;
  }
  pad.querySelector('.face')?.remove();
  pad.insertAdjacentHTML('beforeend', face(by));
  pad.classList.add('playing');
  clearTimeout(pad.flash);
  pad.flash = setTimeout(() => {
    pad.classList.remove('playing');
    pad.querySelector('.face')?.remove();
  }, 1800);
}

el('soundName').addEventListener('input', () => renderSounds());
el('soundAdd').addEventListener('click', () => el('soundFile').click());
el('soundFile').addEventListener('change', (e) => {
  newSound(e.target.files[0]);
  e.target.value = '';
});
// The last half minute of the song that plays, in the window where a sound is cut.
el('soundClip').addEventListener('click', async () => {
  const { title } = latestState.currentTrack;
  el('soundClip').disabled = true;
  say('Cutting it out of the song…');
  const res = await fetch('/api/clip').catch(() => null);
  const clip = res?.ok ? await res.blob().catch(() => null) : null;
  el('soundClip').disabled = false;
  if (!clip) return say((await res?.json().catch(() => null))?.error ?? 'Connection lost. Try again in a moment.');
  say();
  newSound(new File([clip], `${title}.mp3`, { type: 'audio/mpeg' }), { recent: true });
});
el('soundEditBtn').addEventListener('click', ({ target }) => {
  const on = el('view-sounds').classList.toggle('editing'); // now a pad opens its own window
  target.setAttribute('aria-pressed', String(on));
  target.textContent = on ? 'Done' : 'Edit';
});

// --- The window of a sound: a new one from a file (which part, its name and emoji), or the emoji of one there is ---
const MAX_SOUND_SECONDS = 15;
const MAX_SOUND_BYTES = 5 * 1024 * 1024;
let soundFile = null; // the file a new sound comes from
let soundData = null; // the same, decoded; null when this browser can't
let preview = null; // { context, source } while the chosen part plays

function openSoundDialog(title, { name = '', emoji = '' }) {
  const isNew = Boolean(soundFile);
  el('soundDialogTitle').textContent = title;
  el('soundTitle').value = name;
  el('soundTitle').disabled = !isNew;
  el('soundEmoji').value = emoji ?? '';
  el('soundRemove').hidden = isNew;
  el('soundSave').textContent = isNew ? 'Add' : 'Save';
  el('soundSave').disabled = false;
  el('soundError').textContent = '';
  for (const id of ['cut', 'cutLine', 'cutNote']) el(id).hidden = true;
  if (!el('soundDialog').open) el('soundDialog').showModal();
}

/** `recent`: a clip of the song, of which the end is what someone just heard. */
async function newSound(file, { recent = false } = {}) {
  if (!file) return;
  if (file.size > MAX_SOUND_BYTES) return say('That file is too large: 5 MB at most.');
  soundFile = file;
  soundData = null;
  const typed = el('soundName').value.trim();
  openSoundDialog('New sound', { name: (typed || file.name.replace(/\.[^.]+$/, '')).replace(/[^\p{L}\p{N} _-]+/gu, ' ').trim().slice(0, 32) });
  const data = await file.arrayBuffer().then((bytes) => new OfflineAudioContext(2, 1, 44100).decodeAudioData(bytes)).catch(() => null);
  if (soundFile !== file) return; // closed meanwhile, or another file
  soundData = data;
  el('cut').hidden = el('cutLine').hidden = !data;
  el('cutNote').hidden = Boolean(data);
  if (!data) return;
  el('cutStart').max = el('cutEnd').max = data.duration;
  el('cutEnd').value = recent ? data.duration : Math.min(data.duration, MAX_SOUND_SECONDS);
  el('cutStart').value = recent ? Math.max(0, data.duration - 8) : 0;
  drawCut();
  showCut();
}

/** The file's loudness, as bars. */
function drawCut() {
  const canvas = el('cutWave');
  const pen = canvas.getContext('2d');
  const samples = soundData.getChannelData(0);
  const BARS = 144;
  const step = Math.max(1, Math.floor(samples.length / BARS));
  const heights = Array.from({ length: BARS }, (_, b) => {
    let peak = 0;
    for (let i = b * step; i < (b + 1) * step; i += 8) peak = Math.max(peak, Math.abs(samples[i] ?? 0));
    return peak;
  });
  const loudest = Math.max(...heights, 0.01);
  pen.clearRect(0, 0, canvas.width, canvas.height);
  pen.fillStyle = getComputedStyle(root).getPropertyValue('--ink');
  heights.forEach((h, b) => {
    const height = Math.max(4, (h / loudest) * (canvas.height - 24));
    pen.fillRect((b * canvas.width) / BARS, (canvas.height - height) / 2, 3, height);
  });
}

const cutRange = () => [Number(el('cutStart').value), Number(el('cutEnd').value)];

/** Keeps the part between 0.2 and 15 seconds: the other end comes along when it must. */
function showCut(moved) {
  let [start, end] = cutRange();
  if (moved === 'cutStart') {
    start = Math.min(start, end - 0.2);
    end = Math.min(end, start + MAX_SOUND_SECONDS);
  } else {
    end = Math.max(end, start + 0.2);
    start = Math.max(start, end - MAX_SOUND_SECONDS);
  }
  el('cutStart').value = start;
  el('cutEnd').value = end;
  el('cut').style.setProperty('--start', start / soundData.duration);
  el('cut').style.setProperty('--end', end / soundData.duration);
  el('cutText').textContent = `${(end - start).toFixed(1)} of ${soundData.duration.toFixed(1)} seconds`;
}
for (const id of ['cutStart', 'cutEnd']) {
  el(id).addEventListener('input', () => {
    stopPreview();
    showCut(id);
  });
}

function stopPreview() {
  preview?.close();
  preview = null;
  el('cutPlay').textContent = 'Play';
}
el('cutPlay').addEventListener('click', () => {
  if (preview) return stopPreview();
  const [start, end] = cutRange();
  preview = new AudioContext();
  const source = preview.createBufferSource();
  source.buffer = soundData;
  source.connect(preview.destination);
  source.addEventListener('ended', stopPreview);
  source.start(0, start, end - start);
  el('cutPlay').textContent = 'Stop';
});

/** Sends the file with its name, emoji and part. */
async function uploadSound(name, emoji) {
  const [start, end] = soundData ? cutRange() : [0, MAX_SOUND_SECONDS];
  const about = new URLSearchParams({ name, emoji, start: start.toFixed(2), length: (end - start).toFixed(2) });
  try {
    const res = await fetch(`/api/sounds/upload?${about}`, {
      method: 'POST',
      headers: { 'Content-Type': soundFile.type || 'audio/mpeg' },
      body: soundFile,
    });
    if (res.status === 401) location.assign('/');
    const data = await res.json().catch(() => ({}));
    return res.ok ? data : { ok: false, error: data.error || 'That did not work.' };
  } catch {
    return { ok: false, error: 'Connection lost. Try again in a moment.' };
  }
}

el('soundForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = el('soundTitle').value.trim();
  const emoji = el('soundEmoji').value.trim();
  const isNew = Boolean(soundFile);
  stopPreview();
  el('soundSave').disabled = true;
  el('soundError').textContent = '';
  const res = isNew ? await uploadSound(name, emoji) : await post('/api/sounds/emoji', { name, emoji });
  el('soundSave').disabled = false;
  if (!res.ok) {
    el('soundError').textContent = res.error;
    return;
  }
  el('soundDialog').close();
  if (!isNew) return;
  say(`Added ${res.name}.`);
  el('soundName').value = '';
  renderSounds();
});
el('soundRemove').addEventListener('click', async () => {
  const name = el('soundTitle').value;
  if (!confirm(`Remove the sound "${name}"?`)) return;
  const res = await post('/api/sounds/remove', { name });
  if (res.ok) el('soundDialog').close();
  else el('soundError').textContent = res.error;
});
el('soundCancel').addEventListener('click', () => el('soundDialog').close());
el('soundDialog').addEventListener('close', () => {
  stopPreview();
  soundFile = soundData = null;
});

el('soundStop').addEventListener('click', () => apiPost('/api/sounds/stop'));

// The soundboard's own volume (0–200%), shared by everyone like the music's.
// While someone moves it (and until the server has the new value) the server's state
// doesn't move it back. Only the server's state writes its value: writing it while it is
// being moved can keep some browsers from firing "change" at all.
let soundVolumeBusy = false;
function paintSoundVolume(value) {
  el('soundVolume').style.setProperty('--vol', `${value / 2}%`);
  el('soundVolumeValue').textContent = `${value}%`;
}
function showSoundVolume(value) {
  if (soundVolumeBusy) return;
  el('soundVolume').value = value;
  paintSoundVolume(value);
}
let soundVolumeSent = null; // the value on its way to the server
async function saveSoundVolume() {
  const value = Number(el('soundVolume').value);
  if (value === soundVolumeSent) return; // "change" and the release both ask: once is enough
  soundVolumeSent = value;
  soundVolumeBusy = true;
  const res = await apiPost('/api/sounds/volume', { value });
  soundVolumeBusy = false;
  soundVolumeSent = null;
  showSoundVolume(res.ok ? res.soundVolume : latestState?.soundVolume ?? 100);
}
el('soundVolume').addEventListener('pointerdown', () => (soundVolumeBusy = true));
el('soundVolume').addEventListener('input', (e) => {
  soundVolumeBusy = true;
  paintSoundVolume(Number(e.target.value));
});
// "change" is the browser's own signal; a release anywhere (also off the slider) saves too.
el('soundVolume').addEventListener('change', saveSoundVolume);
window.addEventListener('pointerup', () => {
  if (!soundVolumeBusy) return;
  setTimeout(() => {
    if (Number(el('soundVolume').value) !== (latestState?.soundVolume ?? 100)) saveSoundVolume();
    else if (soundVolumeSent === null) soundVolumeBusy = false;
  }, 50); // after the browser's own "change", if it sends one
});
el('soundGrid').addEventListener('click', (e) => {
  const name = e.target.closest('[data-sound]')?.dataset.sound;
  if (!name) return;
  if (soundView.classList.contains('editing')) openSoundDialog('Edit sound', sounds.find((s) => s.name === name));
  else apiPost('/api/sounds/play', { name });
});
const soundView = el('view-sounds');
soundView.addEventListener('dragover', (e) => {
  e.preventDefault();
  soundView.classList.add('dragging');
});
soundView.addEventListener('dragleave', () => soundView.classList.remove('dragging'));
soundView.addEventListener('drop', (e) => {
  e.preventDefault();
  soundView.classList.remove('dragging');
  newSound(e.dataTransfer.files[0]);
});

// Initial waveform & SSE stream
buildWaveform('idle');
if (lyricsOn) showLyrics(true);
wakeBars();

/** The signed-in Discord member: a small menu with their name and the way out. Hidden without a Discord login. */
function renderViewer() {
  // Settings, volumes, stopping and other people's songs are for admins (the server checks it too).
  root.toggleAttribute('data-admin', Boolean(viewer?.admin));
  el('viewer').hidden = !viewer?.name;
  if (!viewer?.name) return;
  el('viewerName').textContent = viewer.name;
  el('viewerFace').innerHTML = face(viewer.name, viewer.avatar ?? null);
}

// The account menu closes on a click elsewhere or Escape.
document.addEventListener('click', (e) => {
  if (!el('viewer').contains(e.target)) el('viewer').open = false;
});
el('viewer').addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !el('viewer').open) return;
  el('viewer').open = false;
  el('viewer').querySelector('summary').focus();
});

// The browser retries a dropped stream by itself, except after an HTTP error (a
// restarting server, a proxy's 502): then it gives up, so we reconnect ourselves.
let retryDelay = 1000;
function connectEvents() {
  const events = new EventSource('/api/events');
  const on = (type, render) =>
    events.addEventListener(type, (e) => {
      try {
        render(JSON.parse(e.data));
      } catch (err) {
        console.warn(`Bad ${type} event`, err);
      }
    });
  on('snapshot', (snap) => {
    retryDelay = 1000;
    viewer = snap.viewer;
    viewerKey = viewer?.id || viewer?.name || null;
    profiles = snap.profiles ?? {};
    renderViewer();
    renderListen(snap.listen);
    plays = null; // read anew: what is kept may have changed
    renderSounds(snap.sounds);
    el('version').textContent = snap.version ? `v${snap.version}` : '';
    renderFeatures(snap.features);
    renderEngine(snap.engine);
    renderDiscordMessages(snap.discordMessages);
    renderCommands(snap.commands ?? []);
    renderLogs(snap.logs);
    loadPlaylists();
    loadPlayed();
  });
  on('state', renderEngine);
  on('tick', ({ id, elapsed, isPlaying }) => {
    const track = latestState?.currentTrack;
    if (track?.id !== id) return;
    track.elapsed = elapsed;
    latestState.isPlaying = isPlaying;
    stateAt = performance.now();
    renderProgress(track);
  });
  on('levels', receiveLevels);
  on('sounds', renderSounds);
  on('sound', flashSound);
  on('profiles', (next) => {
    profiles = next;
    renderMine();
  });
  on('notice', ({ text }) => say(text));
  on('playlists', loadPlaylists);
  on('listeners', (listeners) => renderListen({ ...latestListen, listeners }));
  on('discord', renderDiscordMessages);
  on('log', prependLog);
  events.addEventListener('error', () => {
    el('voiceIndicator').classList.add('offline');
    el('voiceStatusText').textContent = 'Reconnecting…';
    if (events.readyState === EventSource.CLOSED) {
      events.close();
      // Refused rather than dropped? Then the session ran out: sign in again.
      fetch('/api/state').then((res) => res.status === 401 && location.assign('/'), () => {});
      setTimeout(connectEvents, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 30000);
    }
  });
}
connectEvents();
