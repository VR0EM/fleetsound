import { el, escapeHtml, oneColumn, root } from './common.js';

/** The search field: a link or a song you know goes into the queue, words give a list to choose from. */
export function createSearch({ user, say, apiPost, added, songRow, heart, nextBtn, addBtn, markLiked, openTab }) {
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
      fetch(`/api/search?${new URLSearchParams({ q: query, user: user(), ...more })}`).then((r) => r.json()).catch(() => ({ error: 'Connection lost. Try again in a moment.' }));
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
    const rows = (songs) => songs.map((s) => songRow(s, { meta: escapeHtml(s.artist) + (s.studio ? ' · Studio version' : ''), actions: heart(s.key) + nextBtn(s.key, s.title) + addBtn(s.key, s.title) })).join('');
    const others = found?.filter((s) => !known.some((k) => k.key === s.key));
    const note = (text) => `<li class="queue-note">${escapeHtml(text)}</li>`;
    el('searchList').innerHTML = [
      known.length ? `<li class="queue-heading">${query ? 'Played before' : 'Songs you know'}</li>${rows(known)}` : '',
      query ? `<li class="queue-heading">YouTube</li>${!found ? note('Searching…') : others.length ? rows(others) : note(nothing)}` : '',
      !query && !known.length ? note('Type a song or an artist, or paste a YouTube or Spotify link.') : '',
    ].join('');
    markLiked();
  }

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
    const res = await apiPost('/api/queue/add', { query, user: user() });
    if (res.ok) say(added(res.added));
    return res.ok;
  }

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
    const params = new URLSearchParams({ q, user: user() });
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

  return {
    add,
    /** The page itself was opened: the songs you know, unless something was searched. */
    opened: () => searchedFor === null && searchFor(''),
  };
}
