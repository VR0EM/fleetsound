import { el, escapeHtml, hueOf, root } from './common.js';

/** The soundboard: its pads and volume, and the window where a sound is made or changed. */
export function createSoundboard({ state, say, canUndo, apiPost, post, face, changed }) {
  let sounds = []; // { name, emoji, plays }

  /** Pads, the most used first. The order only changes with the list, never under a finger. */
  function renderSounds(next = sounds) {
    sounds = next;
    changed(); // intros are picked from this list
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
      if (!canUndo() && !el('status').textContent.endsWith('…')) say(`${by} played ${name}.`);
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
    const { title } = state().currentTrack;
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
    showSoundVolume(res.ok ? res.soundVolume : state()?.soundVolume ?? 100);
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
      if (Number(el('soundVolume').value) !== (state()?.soundVolume ?? 100)) saveSoundVolume();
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

  return { list: () => sounds, render: renderSounds, flash: flashSound, showVolume: showSoundVolume };
}
