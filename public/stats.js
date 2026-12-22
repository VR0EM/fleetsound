/**
 * The numbers of a month or a year, as a page under Played. Loaded when someone first
 * opens it; app.js hands over what they share.
 */

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const FEW = 5; // songs

export function createStats({ el, escapeHtml, face, playCover, longTime, plural, clock, hueOf, addBtn, say }) {
  let period = null; // '2026-12' or '2026'
  let shown = null; // its numbers

  const keyOf = (date) => `${date.getFullYear()}-${date.getMonth() + 1}`;
  const titleOf = (key) => {
    const [year, month] = key.split('-').map(Number);
    return month ? new Date(year, month - 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }) : `${year}`;
  };
  const hourText = (hour) => clock(new Date(2026, 0, 1, hour).getTime());

  async function read(key) {
    const [year, month] = key.split('-').map(Number);
    const [from, to] = month ? [new Date(year, month - 1), new Date(year, month)] : [new Date(year, 0), new Date(year + 1, 0)];
    const about = new URLSearchParams({ from: from.getTime(), to: to.getTime(), zone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    const res = await fetch(`/api/stats?${about}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  /** Every month there is something from, newest first, and then the years. */
  function periods(since) {
    const now = new Date();
    const first = new Date(since ?? now);
    const months = [];
    for (let m = new Date(now.getFullYear(), now.getMonth()); m >= new Date(first.getFullYear(), first.getMonth()); m.setMonth(m.getMonth() - 1)) {
      months.push(keyOf(m));
    }
    return [...months, ...new Set(months.map((m) => m.split('-')[0]))];
  }

  /** The page: this month, or whatever was picked. */
  async function load(key = period) {
    const now = new Date();
    key ??= keyOf(now);
    const data = await read(key);
    // The first days of a month say little: the one before is the better page to open on.
    const last = new Date(now.getFullYear(), now.getMonth() - 1);
    if (!period && data.songs < FEW && data.since < now.setDate(1)) return load(keyOf(last));
    period = key;
    shown = data;
    el('statsPeriod').innerHTML = periods(data.since).map((p) => `<option value="${p}">${titleOf(p)}</option>`).join('');
    el('statsPeriod').value = key;
    el('stats').innerHTML = page(data);
  }

  const section = (title, body, note = '') => `<section><h3 class="queue-heading"><span>${title}${note && ` <span class="queue-sum">· ${note}</span>`}</span></h3>${body}</section>`;
  const figure = (value, label) => `<div><b>${value}</b><span>${label}</span></div>`;

  function page(s) {
    if (!s.songs) return '<div class="queue-empty"><div class="queue-empty-title">Nothing picked yet.</div><div class="queue-empty-hint">The numbers come with the first songs.</div></div>';
    const most = s.people[0].songs;
    const parts = [
      `<div class="figures">
        ${figure(s.songs, s.songs === 1 ? 'song picked' : 'songs picked')}
        ${figure(longTime(s.seconds), 'of music')}
        ${figure(s.people.length, s.people.length === 1 ? 'person' : 'people')}
      </div>`,
      section('Most played', `<ul>${s.topSongs.map((song) => `
        <li class="queue-item">
          ${playCover(song)}
          <div class="queue-main">
            <div class="queue-title">${escapeHtml(song.title)}</div>
            <div class="queue-meta">${song.by.slice(0, 4).map((name) => face(name)).join('')}<span>${escapeHtml(song.artist)}</span></div>
          </div>
          <span class="queue-duration">${song.count}×</span>
          <div class="queue-actions">${addBtn(song.key, song.title)}</div>
        </li>`).join('')}</ul>`),
      section('Who picks', `<ul class="who-picks">${s.people.slice(0, 10).map((p) => `
        <li>${face(p.name)}<span class="who-name">${escapeHtml(p.name)}</span>
          <span class="bar" style="--part:${p.songs / most}"></span>
          <span class="bar-value">${plural(p.songs, 'song')}</span>
          <span class="bar-note">${Math.round(p.whole * 100)}% not skipped</span></li>`).join('')}</ul>`, s.autoplay ? `Autoplay picked ${s.autoplay} more` : ''),
    ];
    if (s.skips.length) {
      parts.push(section('Who skips whom', `<ul class="skips">${s.skips.map((k) => `
        <li>${face(k.by)}<span>${escapeHtml(k.by)} skipped ${escapeHtml(k.of)}</span>${face(k.of)}<b>${k.count}×</b></li>`).join('')}</ul>`));
    }
    parts.push(section('When there is music', heat(s.week), `<span id="heatNote">${busiest(s.week)}</span>`));
    if (s.sounds.length) {
      parts.push(section('Sounds', `<ul class="top-sounds">${s.sounds.map((sound) => `
        <li style="--hue:${hueOf(sound.name)}"><span aria-hidden="true">${escapeHtml(sound.emoji ?? '🔊')}</span> ${escapeHtml(sound.name)} <b>${sound.count}×</b></li>`).join('')}</ul>`, `${escapeHtml(s.presser.name)} plays the most`));
    }
    return parts.join('');
  }

  /** The hour with the most music: 'Friday, around 22:00'. */
  function busiest(week) {
    const [day, hour] = week.flatMap((hours, d) => hours.map((seconds, h) => [d, h, seconds])).reduce((a, b) => (b[2] > a[2] ? b : a));
    return `most on ${DAYS[day]} around ${hourText(hour)}`;
  }

  /** The week as a grid: a row per day, a square per hour, fuller with more music. */
  function heat(week) {
    const most = Math.max(...week.flat(), 1);
    const rows = week.map((hours, d) => `<span class="heat-day">${DAYS[d].slice(0, 2)}</span>${hours.map((seconds, h) => `<i data-at="${d} ${h} ${seconds}" style="--much:${(seconds / most).toFixed(2)}"></i>`).join('')}`);
    return `<div class="heat" role="img" aria-label="Music by weekday and hour: ${busiest(week)}">${rows.join('')}<span></span>${[0, 6, 12, 18].map((h) => `<span class="heat-hour">${hourText(h)}</span>`).join('')}</div>`;
  }

  el('statsPeriod').addEventListener('change', ({ target }) => load(target.value).catch(() => say('Could not load that. Try again in a moment.')));
  // Over a square, or a tap on it: how much music there was in that hour.
  el('stats').addEventListener('pointerover', ({ target }) => {
    if (!el('heatNote')) return;
    const [day, hour, seconds] = target.dataset.at?.split(' ').map(Number) ?? [];
    el('heatNote').textContent = day === undefined ? busiest(shown.week) : `${DAYS[day]} ${hourText(hour)}: ${seconds ? longTime(seconds) : 'quiet'}`;
  });

  return { load };
}
