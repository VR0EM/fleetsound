import { byPerson, coverOf } from './recap.js';
import { songName } from './core/titles.js';

/**
 * The numbers of a month or a year. They are about what people picked: autoplay's songs only
 * count for how long there was music, and when.
 */

const TOP = 5;
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const HOUR_MS = 3600 * 1000;

/** Groups `list` by `key` (null leaves it out), the biggest group first. */
function ranked(list, key) {
  const groups = new Map();
  for (const item of list) {
    const k = key(item);
    if (k !== null) (groups.get(k) ?? groups.set(k, []).get(k)).push(item);
  }
  return [...groups].sort((a, b) => b[1].length - a[1].length);
}
const seconds = (plays) => Math.round(plays.reduce((sum, p) => sum + p.played, 0));
const asSong = ({ title, artist, duration, ...play }) => ({ title, artist, duration, sourceUrl: play.sourceUrl, thumbnail: coverOf(play) });

/** The weekday (0 is Monday) and hour of a moment, as the clock on the wall of whoever asks says. */
function wallClock(timeZone) {
  const format = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: 'numeric', hourCycle: 'h23' });
  const seen = new Map(); // formatting is slow, and an hour has many songs (every zone is a multiple of 15 minutes)
  return (at) => {
    const quarter = Math.floor(at / (HOUR_MS / 4));
    if (!seen.has(quarter)) {
      const parts = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, value]));
      seen.set(quarter, { day: DAYS.indexOf(parts.weekday), hour: Number(parts.hour) });
    }
    return seen.get(quarter);
  };
}

/**
 * Everything from `from` up to `to` in the diary. `emojiOf` gives a sound's picture. Names
 * only, no ids: this goes to every member.
 */
export function statistics(diary, { from, to, timeZone = 'UTC', emojiOf = () => null }) {
  const inside = (e) => e.at >= from && e.at < to;
  const all = diary.plays.filter(inside);
  const picks = all.filter(byPerson);
  const picker = diary.pickerOf();
  const name = (person) => diary.nameOf(person);
  const songs = ranked(picks, songName);

  const people = ranked(picks, picker).map(([person, own]) => ({
    name: name(person),
    songs: own.length,
    whole: own.filter((p) => !p.skipped).length / own.length, // how much of what they pick is not skipped
  }));
  // Who skips whose songs, their own not counted.
  const skips = ranked(picks.filter((p) => p.skippedBy && p.skippedBy !== picker(p)), (p) => JSON.stringify([p.skippedBy, picker(p)]))
    .map(([pair, list]) => {
      const [by, of] = JSON.parse(pair);
      return { by: name(by), of: name(of), count: list.length };
    });

  const wall = wallClock(timeZone);
  const week = Array.from({ length: 7 }, () => Array(24).fill(0)); // seconds of music, by weekday and hour
  for (const p of all) {
    const { day, hour } = wall(p.at);
    week[day][hour] += Math.round(p.played);
  }
  const presses = diary.presses.filter(inside);

  return {
    songs: picks.length,
    seconds: seconds(all),
    autoplay: all.length - picks.length,
    topSongs: songs.slice(0, TOP).map(([, list]) => ({ ...asSong(list.at(-1)), count: list.length, by: [...new Set(list.map(picker))].map(name) })),
    people,
    skips: skips.slice(0, TOP),
    week,
    sounds: ranked(presses, (p) => p.sound).slice(0, TOP).map(([sound, list]) => ({ name: sound, emoji: emojiOf(sound), count: list.length })),
    presser: ranked(presses, (p) => p.by).slice(0, 1).map(([by, list]) => ({ name: name(by), count: list.length }))[0] ?? null,
  };
}
