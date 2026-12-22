/** Small things every part of the page uses. They know nothing of what plays or who looks. */

export const el = (id) => document.getElementById(id);
export const root = document.documentElement;
export const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
export const oneColumn = matchMedia('(max-width: 900px)'); // a phone or a small tablet: one page at a time, the tabs below

/** A cover we may show: our own (the demo's) or over https; else null. */
export const coverUrl = (url) => (/^(https:\/\/|\/covers\/)/.test(url ?? '') ? url : null);

export function formatTime(seconds = 0) {
  const s = Math.max(0, Math.floor(seconds));
  const two = (n) => String(n).padStart(2, '0');
  const mins = Math.floor(s / 60);
  return mins < 60 ? `${mins}:${two(s % 60)}` : `${Math.floor(mins / 60)}:${two(mins % 60)}:${two(s % 60)}`;
}

/** localStorage that a browser blocking storage (private mode) can't turn into a dead page. */
export const stored = {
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

export function escapeHtml(value = '') {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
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
export const icon = (name) =>
  `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICON[name]}</svg>`;

/** A colour of its own for a name, always the same one. */
export const hueOf = (name) => [...name].reduce((sum, c) => (sum * 31 + c.codePointAt(0)) % 360, 7);

/** 21:46, the way this device writes it. */
export const clock = (at) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export const HOUR = 3600 * 1000;
export const longTime = (seconds) => {
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};

/** How the server knows a song (the same as songKey in src/profiles.js). */
export const songKey = (t) => (/^https:\/\//.test(t.sourceUrl ?? '') ? t.sourceUrl : `${t.artist}|${t.title}`.toLowerCase());
