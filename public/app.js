const BAR_COUNT = 44;

let currentUser = 'You (Admin)';
let viewer = null; // { id, name, admin }: who is signed in, as the server says
let viewerKey = null; // the signed-in Discord member: their id (an older sign-in: their name)
let profiles = {}; // name → { intro, liked: [song keys] }
let soundNames = [];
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
let artworkUrl = null;
let goneUrl = null; // a cover that did not load
let ambientIndex = 0;

function renderArtwork(url) {
  url = url === goneUrl ? null : coverUrl(url);
  if (url === artworkUrl) return;
  artworkUrl = url;
  const art = el('npArt');
  art.hidden = !url;
  if (url) art.src = url;
  else art.removeAttribute('src');
  el('dockArt').hidden = !url;
  if (url) el('dockArt').src = url;
  el('stage').classList.toggle('bare', !url); // without a cover the waveform takes the stage
  el('stage').style.setProperty('--cover', url ? `url(${JSON.stringify(url)})` : 'none');
  // Two layers cross-fade, so a new cover blends in instead of popping.
  const layers = document.querySelectorAll('.ambient-layer');
  ambientIndex ^= 1;
  const next = layers[ambientIndex];
  if (url) next.style.backgroundImage = `url(${JSON.stringify(url)})`;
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

/** A person as a small round picture: their Discord avatar, else their first letter on a colour of their own. */
function face(name, avatar = latestState?.voiceChannel.avatars?.[latestState.voiceChannel.listeners.indexOf(name)]) {
  const url = coverUrl(avatar);
  if (url) return `<img class="face" src="${escapeHtml(url)}" alt="" />`;
  const hue = [...name].reduce((sum, c) => (sum * 31 + c.codePointAt(0)) % 360, 7);
  return `<span class="face" style="--hue:${hue}" aria-hidden="true">${escapeHtml([...name.trim()][0]?.toUpperCase() ?? '?')}</span>`;
}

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

function renderEngine(engine) {
  latestState = engine;
  document.documentElement.dataset.mode = engine.mode;

  // Topbar
  const vc = engine.voiceChannel;
  el('voiceIndicator').classList.toggle('offline', !vc.connected);
  el('voiceStatusText').textContent = vc.connected ? vc.name : 'Not in voice';
  renderFaces(vc, engine.autoDisconnectCountdown);
  el('voiceIndicator').title = !vc.connected ? 'Not in a voice channel' : vc.listeners.length ? `Listening: ${vc.listeners.join(', ')}` : vc.name;

  // Stage & Now Playing
  const track = engine.currentTrack;
  const trackKey = track ? track.id : 'idle';
  if (trackKey !== lastTrackId) {
    lastTrackId = trackKey;
    stopSeeking(); // that was for the song before
    buildWaveform(trackKey);
  }

  renderArtwork(track?.thumbnail);
  renderMediaSession(track);

  renderProgress(track);

  const title = track ? track.title : 'Nothing playing';
  el('npTitle').textContent = title;
  el('npTitle').title = title;
  el('dockTitle').textContent = title;
  el('dockArtist').textContent = track?.artist ?? '';
  const by = track?.origin === 'spotify_connect' ? '<span class="by">via Spotify Connect</span>' : track && `<span class="by">${face(track.requestedBy)}<span>${escapeHtml(track.requestedBy)}</span></span>`;
  const line = track
    ? `<span class="artist">${escapeHtml(track.artist)}</span>${by}`
    : !vc.connected && engine.queue.length ? `${plural(engine.queue.length, 'song')} waiting`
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
  const queueKey = JSON.stringify([viewer?.admin, Boolean(track), engine.queue.map(row), (engine.recent ?? []).map(row)]);
  if (queueKey !== lastQueueKey && !dragging) {
    lastQueueKey = queueKey;
    renderQueue(engine.queue, track, engine.recent ?? []);
  }

  renderMine(); // the heart follows the song
  showSoundVolume(engine.soundVolume ?? 100); // not while someone moves it
  stateAt = performance.now();
  el('lyricsBtn').hidden = !engine.currentTrack && !lyricsOn;
  if (lyricsOn) loadLyrics();
  el('fairBtn').setAttribute('aria-pressed', String(engine.fairQueue));
  el('autoplayBtn').setAttribute('aria-pressed', String(engine.autoplay));

  // System Tab
  renderSystem(engine);
  wakeBars();
}

const ICON = {
  grip: '<circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/>',
  remove: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  again: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
};
const icon = (name) =>
  `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICON[name]}</svg>`;

/** A cover, if the track has one we may show (our own or https), else a quiet placeholder. */
function cover(track) {
  const src = coverUrl(track.thumbnail);
  return src
    ? `<img class="queue-cover" src="${escapeHtml(src)}" alt="" loading="lazy" referrerpolicy="no-referrer" />`
    : '<span class="queue-cover"></span>';
}

/** One song in a list. `meta` and `actions` are HTML. */
function songRow(track, { meta = escapeHtml(track.artist), actions = '', className = '', attrs = '' } = {}) {
  return `
      <li class="queue-item ${className}" ${attrs}>
        ${cover(track)}
        <div class="queue-main">
          <div class="queue-title">${escapeHtml(track.title)}</div>
          <div class="queue-meta">${meta}</div>
        </div>
        <span class="queue-duration">${formatTime(track.duration)}</span>
        <div class="queue-actions">${actions}</div>
      </li>`;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Admins remove any song, everyone else their own (the server checks it too). */
const mayRemove = (item) =>
  viewer?.admin || (item.requesterId ? item.requesterId === viewer?.id : item.requestedBy === viewer?.name);

function renderQueue(queue, current, recent) {
  // Keep the keyboard where it was: on the same button of the same song, or of the one now in its place.
  const focused = el('queueList').contains(document.activeElement) && document.activeElement.closest('.queue-item[data-id]');
  const focus = focused && { id: focused.dataset.id, index: upcoming().indexOf(focused), grip: document.activeElement.matches('[data-q-grip]') };
  el('queueCount').textContent = queue.length;
  const parts = [];

  if (queue.length) {
    const total = queue.reduce((sum, t) => sum + (t.duration || 0), 0);
    parts.push(`
      <li class="queue-heading">
        <span>Up next <span class="queue-sum">· ${plural(queue.length, 'song')} · ${formatTime(total)}</span></span>
        <button class="queue-clear" data-q-clear data-admin-only type="button">Clear</button>
      </li>`);
    queue.forEach((item) => {
      const id = escapeHtml(item.id);
      const title = escapeHtml(item.title);
      parts.push(songRow(item, {
        attrs: `data-id="${id}"`,
        meta: `${escapeHtml(item.artist)} · ${escapeHtml(item.requestedBy)}${item.origin === 'spotify_matched' ? ' · via Spotify' : ''}`,
        actions: `
          ${mayRemove(item) ? `<button class="row-icon-btn" data-q-remove="${id}" type="button" aria-label="Remove ${title}">${icon('remove')}</button>` : ''}
          <button class="row-icon-btn queue-grip" data-q-grip type="button" aria-label="Move ${title}: drag, or use the arrow keys">${icon('grip')}</button>`,
      }));
    });
  } else {
    parts.push(`
      <li class="queue-empty">
        <div class="queue-empty-title">Nothing up next.</div>
        <div class="queue-empty-hint">Search above, or <code>/play</code> in Discord.</div>
        <button class="btn-outline" id="favoritesBtn" data-q-favorites type="button" hidden>Play your favourites</button>
        <div class="queue-empty-actions" data-sim-only>
          <button class="btn-outline" data-quick-add="lofi chill beats" type="button">+ Lofi Beats</button>
          <button class="btn-outline" data-quick-add="Neon Harbor Golden Hour" type="button">+ Golden Hour</button>
          <button class="btn-outline" data-quick-add="Velvet Circuit Midnight Overpass" type="button">+ Midnight Overpass</button>
        </div>
      </li>`);
  }
  if (recent.length) {
    parts.push('<li class="queue-heading">Played earlier</li>');
    for (const item of recent) {
      // Queue it again by its link, or by name when it was a Spotify match.
      const query = /^https:\/\//.test(item.sourceUrl ?? '') ? item.sourceUrl : `${item.artist} ${item.title}`;
      parts.push(songRow(item, {
        className: 'past',
        meta: `${escapeHtml(item.artist)} · ${escapeHtml(item.requestedBy)}`,
        actions: `<button class="row-icon-btn" data-quick-add="${escapeHtml(query)}" type="button" aria-label="Queue ${escapeHtml(item.title)} again" title="Queue again">${icon('again')}</button>`,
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

function renderSystem(engine) {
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

// Theme toggle (dark / light)
el('themeToggle').addEventListener('click', () => {
  const root = document.documentElement;
  const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  root.setAttribute('data-theme', next);
  stored.set('fleetsound-theme', next);
});

try {
  const savedTheme = stored.get('fleetsound-theme');
  if (savedTheme === 'light' || savedTheme === 'dark') document.documentElement.setAttribute('data-theme', savedTheme);
  else if (matchMedia('(prefers-color-scheme: light)').matches) document.documentElement.setAttribute('data-theme', 'light');
} catch {
  // storage blocked
}

// Commands and shortcuts; a click beside the window closes it too.
el('helpBtn').addEventListener('click', () => el('help').showModal());
el('help').addEventListener('click', (e) => {
  if (e.target === el('help')) el('help').close();
});

// Tabs
document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    const target = tab.dataset.tab;
    document.querySelectorAll('.tab').forEach((t) => {
      t.classList.toggle('active', t === tab);
      t.setAttribute('aria-selected', String(t === tab));
    });
    document.querySelectorAll('.tab-view').forEach((view) => {
      view.classList.toggle('active', view.id === `view-${target}`);
    });
    loadFavourites();
  });
});

// The arrow keys move between the tabs.
document.querySelector('.tabs').addEventListener('keydown', (e) => {
  const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
  if (!step) return;
  e.preventDefault();
  const tabs = [...document.querySelectorAll('.tab')].filter((t) => t.offsetParent);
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

el('voiceIndicator').addEventListener('click', () => say(el('voiceIndicator').title)); // who is listening, where nothing hovers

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
  scrollTo({ top: 0, behavior: reducedMotion.matches ? 'auto' : 'smooth' });
  el('playPauseBtn').focus({ preventScroll: true });
});
el('undoBtn').addEventListener('click', undo);

// Keyboard shortcuts (Space = play/pause, / = focus add input, ArrowLeft/Right = seek ±10s)
document.addEventListener('keydown', (e) => {
  if (el('help').open) return;
  const active = document.activeElement;
  const isTyping = active?.tagName === 'INPUT' || active?.tagName === 'TEXTAREA' || active?.isContentEditable;

  if (e.key === 'Escape' && isTyping) {
    active.blur();
    return;
  }
  if (undoToken && e.key === 'z' && (e.ctrlKey || e.metaKey) && !isTyping) {
    e.preventDefault();
    undo();
    return;
  }
  // Leave typing, browser shortcuts (Alt+← is Back) and focused controls alone.
  if (isTyping || e.ctrlKey || e.metaKey || e.altKey) return;
  if (active?.closest('button, a, select, summary, [role="tab"], [role="slider"]') && e.key !== '/') return;

  if (e.code === 'Space') {
    e.preventDefault();
    apiPost('/api/player/control', { action: 'toggle', actor: 'Keyboard' });
  } else if (e.key === '/') {
    e.preventDefault();
    document.querySelector('.tab[data-tab="queue"]')?.click();
    el('webQueueInput')?.focus();
  } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    e.preventDefault();
    seekBy(e.key === 'ArrowRight' ? 10 : -10);
  }
});

// Queue form & list actions
el('webQueueForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const chosen = suggestions[suggestAt];
  addToQueue(chosen ? chosen.value : el('webQueueInput').value.trim());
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
el('webQueueInput').addEventListener('focus', () => {
  if (!el('webQueueInput').value) askSuggestions(); // your favourites and recent songs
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
  addToQueue(suggestions[Number(row.dataset.suggest)]?.value);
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

// Taking turns and autoplay: two switches under the queue.
for (const [id, url] of [['fairBtn', '/api/settings/fair'], ['autoplayBtn', '/api/settings/autoplay']]) {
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

// System tab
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

function renderMine() {
  // Own keys only: a member called "constructor" must not find Object's.
  const mine = Object.hasOwn(profiles, me() ?? '') ? profiles[me()] : { intro: null, liked: [] };
  const track = latestState?.currentTrack;
  const like = el('likeBtn');
  like.hidden = !me() || !track;
  const liked = Boolean(track && mine.liked.includes(songKey(track)));
  like.setAttribute('aria-pressed', String(liked));
  like.title = liked ? 'In your favourites · remove' : 'Save to your favourites';
  like.setAttribute('aria-label', like.title);

  el('introPick').hidden = !me() || !soundNames.length;
  const select = el('introSelect');
  const options = ['', ...soundNames];
  if (select.dataset.options !== options.join('|')) {
    select.dataset.options = options.join('|');
    select.innerHTML = options.map((n) => `<option value="${escapeHtml(n)}">${n ? escapeHtml(n) : 'None'}</option>`).join('');
  }
  select.value = mine.intro ?? '';

  const fav = el('favoritesBtn');
  if (fav) fav.hidden = !mine.liked.length;
  el('favouritesTab').hidden = !me();
  favouritesKey = JSON.stringify([me(), mine.liked]);
  loadFavourites();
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
        <button class="queue-clear" data-fav-all type="button" title="Queue your favourites, shuffled (50 at most)">Queue shuffled</button>
      </li>${res.items.map((f) => {
        const title = escapeHtml(f.title);
        const favKey = escapeHtml(f.key);
        return songRow(f, {
          actions: `
          <button class="row-icon-btn" data-fav-remove="${favKey}" data-title="${title}" type="button" aria-label="Remove ${title} from your favourites" title="Remove">${icon('remove')}</button>
          <button class="row-icon-btn" data-fav-add="${favKey}" type="button" aria-label="Add ${title} to the queue" title="Add to the queue">${icon('again')}</button>`,
        });
      }).join('')}`
    : `
      <li class="queue-empty">
        <div class="queue-empty-title">No favourites yet.</div>
        <div class="queue-empty-hint">Tap the heart beside a song, or <code>/like</code> in Discord.</div>
      </li>`;
}

el('favouritesList').addEventListener('click', async (e) => {
  const btn = e.target.closest('button');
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
el('introSelect').addEventListener('change', (e) =>
  apiPost('/api/profile/intro', { sound: e.target.value || null, user: currentUser }));

function renderSounds(names = []) {
  soundNames = names;
  renderMine();
  el('soundCount').textContent = names.length;
  // The field finds a sound as you type, and names a new one when you add a file.
  const search = el('soundName').value.trim().toLowerCase();
  const found = names.filter((n) => n.includes(search));
  el('soundGrid').innerHTML = found.length
    ? found.map((n) => {
      const name = escapeHtml(n);
      return `<div class="sound"><button class="sound-btn" type="button" data-sound="${name}" title="Play ${name}">${name}</button>`
        + `<button class="sound-remove" type="button" data-remove="${name}" aria-label="Remove ${name}" title="Remove" data-admin-only>×</button></div>`;
    }).join('')
    : `<p class="sound-empty">${names.length
      ? `No sound called "${escapeHtml(search)}". Add a file to make it one.`
      : 'No sounds yet. Add a short clip: anything up to 15 seconds.'}</p>`;
}

function flashSound({ name, by }) {
  if (el('view-sounds').classList.contains('active') && !undoToken) say(`${by} played ${name}.`);
  const btn = [...document.querySelectorAll('.sound-btn')].find((b) => b.dataset.sound === name);
  if (!btn) return;
  btn.classList.add('playing');
  setTimeout(() => btn.classList.remove('playing'), 700);
}

async function uploadSound(file) {
  if (!file) return;
  const typed = el('soundName').value.trim();
  const name = (typed || file.name.replace(/\.[^.]+$/, '')).replace(/[^\p{L}\p{N} _-]+/gu, ' ').trim().slice(0, 32);
  say(`Adding ${name}…`);
  let data = {};
  try {
    const res = await fetch(`/api/sounds/upload?name=${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: { 'Content-Type': file.type || 'audio/mpeg' },
      body: file,
    });
    if (res.status === 401) location.assign('/');
    data = await res.json().catch(() => ({}));
    if (!res.ok) data.ok = false;
  } catch {
    data = { ok: false, error: 'Connection lost. Try again in a moment.' };
  }
  say(data.ok ? `Added ${data.name}.` : data.error || 'That did not work.');
  if (!data.ok) return;
  el('soundName').value = '';
  renderSounds(soundNames);
}

el('soundName').addEventListener('input', () => renderSounds(soundNames));

el('soundAdd').addEventListener('click', () => el('soundFile').click());
el('soundFile').addEventListener('change', (e) => {
  uploadSound(e.target.files[0]);
  e.target.value = '';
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
  const play = e.target.closest('[data-sound]');
  const remove = e.target.closest('[data-remove]');
  if (play) {
    apiPost('/api/sounds/play', { name: play.dataset.sound });
  } else if (remove && confirm(`Remove the sound "${remove.dataset.remove}"?`)) {
    apiPost('/api/sounds/remove', { name: remove.dataset.remove });
  }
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
  uploadSound(e.dataTransfer.files[0]);
});

// Initial waveform & SSE stream
buildWaveform('idle');
if (lyricsOn) showLyrics(true);
wakeBars();

/** The signed-in Discord member: a small menu with their name and the way out. Hidden without a Discord login. */
function renderViewer() {
  // Settings, volumes, stopping and other people's songs are for admins (the server checks it too).
  document.documentElement.toggleAttribute('data-admin', Boolean(viewer?.admin));
  if (!viewer?.admin && el('view-system').classList.contains('active')) document.querySelector('.tab[data-tab="queue"]').click();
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
    renderSounds(snap.sounds);
    el('version').textContent = snap.version ? `v${snap.version}` : '';
    renderEngine(snap.engine);
    renderDiscordMessages(snap.discordMessages);
    renderCommands(snap.commands ?? []);
    renderLogs(snap.logs);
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
