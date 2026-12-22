/**
 * The playlists, under Library: all of them, or the songs of the one that is open. Loaded
 * when someone first opens it; app.js hands over what they share.
 */
export function createPlaylists({ el, escapeHtml, face, cover, songRow, heart, addBtn, icon, markLiked, longTime, plural, apiPost, added, say, user }) {
  let open = null; // the id of the playlist that is open
  let shown = null; // what the page shows: a list of playlists, or one with its items
  const list = el('playlistList');
  const input = el('playlistInput');

  async function load() {
    const id = open;
    const res = await fetch(`/api/playlists?${new URLSearchParams({ user: user(), ...(id && { id }) })}`).then((r) => r.json()).catch(() => null);
    if (id !== open) return; // another one was opened meanwhile
    if (!res?.ok && id && res) return show(null); // it was deleted
    if (!res?.ok) return void (list.innerHTML = '<li class="queue-empty">Could not load the playlists. Open this page again in a moment.</li>');
    shown = res;
    const focused = list.contains(document.activeElement); // the keyboard stays in the list
    list.innerHTML = id ? songs(res) : overview(res.playlists);
    if (focused) list.querySelector('button')?.focus({ preventScroll: true });
    el('playlistForm').hidden = Boolean(id) && !res.mine;
    input.placeholder = id ? 'Add a song, or paste a link' : 'Name a new playlist, or paste a link';
    markLiked();
  }

  function show(id) {
    open = id;
    input.value = '';
    list.scrollTop = 0;
    scrollTo(0, 0); // on a phone the page itself scrolls
    return load();
  }

  const overview = (playlists) => playlists.map((p) => {
    const name = escapeHtml(p.name);
    return `
      <li class="queue-item playlist" data-open="${p.id}">
        ${cover(p)}
        <button class="queue-main" type="button">
          <span class="queue-title">${name}</span>
          <span class="queue-meta">${face(p.by)}${plural(p.songs, 'song')}<span class="asker"> · ${escapeHtml(p.by)}</span></span>
        </button>
        <span class="queue-duration">${longTime(p.seconds)}</span>
        <div class="queue-actions"><button class="row-icon-btn" data-play="${p.id}" type="button" aria-label="Add ${name} to the queue" title="Add to the queue">${icon('add')}</button></div>
      </li>`;
  }).join('') || `
      <li class="queue-empty">
        <div class="queue-empty-title">No playlists yet.</div>
        <div class="queue-empty-hint">Type a name to start one, or paste the link of a Spotify or YouTube playlist to bring it here.</div>
      </li>`;

  const songs = (p) => `
      <li class="playlist-head">
        <button class="row-icon-btn" data-back type="button" aria-label="All playlists" title="All playlists">${icon('back')}</button>
        <div class="queue-main"><h2>${escapeHtml(p.name)}</h2><div class="queue-meta">${face(p.by)}${plural(p.songs, 'song')} · ${longTime(p.seconds)}</div></div>
        ${p.songs ? `<button class="btn-outline" data-shuffle type="button">Shuffle</button><button class="btn-solid" data-play="${p.id}" type="button">Play</button>` : ''}
      </li>
      ${p.items.map((song) => songRow(song, {
        actions: `${heart(song.key)}${p.mine ? `<button class="row-icon-btn" data-remove="${escapeHtml(song.key)}" type="button" aria-label="Remove ${escapeHtml(song.title)}" title="Remove">${icon('remove')}</button>` : ''}${addBtn(song.key, song.title)}`,
      })).join('') || '<li class="queue-empty"><div class="queue-empty-title">No songs yet.</div></li>'}
      ${p.mine ? `
      <li class="playlist-foot">
        <button class="link-btn" data-playing type="button">Add the song that plays</button>
        <button class="link-btn" data-rename type="button">Rename</button>
        <button class="link-btn" data-delete type="button">Delete</button>
      </li>` : ''}`;

  el('playlistForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const query = input.value.trim();
    const btn = el('playlistForm').querySelector('button');
    if (!query || btn.disabled) return;
    btn.disabled = true;
    if (open || /^(https?:\/\/|spotify:)/i.test(query)) say('Looking it up…');
    const res = await apiPost('/api/playlists/add', { ...(open && { id: open }), query, user: user() });
    btn.disabled = false;
    if (!res.ok) return;
    say(res.added ? `Added ${plural(res.added, 'song')} to ${res.name}.` : open ? `${res.name} has that already.` : `${res.name} is ready for its first songs.`);
    if (open) input.value = '';
    else show(res.id);
  });

  list.addEventListener('click', async ({ target }) => {
    const btn = target.closest('button');
    const { play, remove, back, shuffle, playing, rename, delete: gone } = btn?.dataset ?? {};
    const post = async (what, body, done) => {
      btn.disabled = true;
      const res = await apiPost(`/api/playlists/${what}`, { id: open, user: user(), ...body });
      btn.disabled = false;
      if (res.ok) say(done(res), res.undo);
    };
    const queued = (res) => (res.of > res.added.length ? `Added ${res.added.length} of the ${res.of} songs.` : added(res.added)); // 100 at a time
    if (play) return post('play', { id: play }, queued);
    if (shuffle !== undefined) return post('play', { shuffle: true }, queued);
    if (remove) return post('remove', { key: remove }, (res) => `Removed ${res.title}.`);
    if (playing !== undefined) return post('song', {}, (res) => (res.added ? `Added ${res.title} to ${res.name}.` : `${res.name} has ${res.title} already.`));
    if (gone !== undefined) return post('remove', {}, (res) => `Deleted ${res.name}.`);
    if (back !== undefined) return show(null);
    if (rename !== undefined) {
      const name = prompt('A new name for this playlist', shown.name);
      return name && post('rename', { name }, (res) => `It is called ${res.name} now.`);
    }
    const row = target.closest('[data-open]');
    if (row) show(row.dataset.open);
  });

  return { load };
}
