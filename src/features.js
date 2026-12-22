import { UserError } from './core/errors.js';

/**
 * What admins can turn off, one switch each in the settings. Off is off everywhere: nothing
 * new is kept for it, the Web UI doesn't show it, and Discord doesn't list its `command`.
 * What `needs` another one goes with it.
 */
export const FEATURES = [
  { name: 'history', title: 'What played', about: 'Keeps every song and who picked it, for a year.', command: '/recap' },
  { name: 'people', title: 'Who skips and who plays sounds', about: 'Keeps who skipped a song, and who played a sound.', needs: 'history' },
  { name: 'stats', title: 'Statistics', about: 'The numbers of a month or a year, under Played.', needs: 'history' },
  { name: 'facts', title: 'Facts about a song', about: 'In Discord: how often it played and who picked it first, and a message at the 100th, 250th, 500th song.', needs: 'history' },
  { name: 'playlists', title: 'Playlists', about: 'Lists of songs people make, or import from Spotify and YouTube, for everyone to play.', command: '/playlist' },
  { name: 'notes', title: 'Notes on songs', about: 'In Discord: a line someone leaves on a song, shown whenever it plays.', command: '/note' },
  { name: 'secret', title: 'Secret queue', about: 'A button under the queue: who picked a song stays hidden until it is over.', command: '/secret' },
  { name: 'outros', title: 'Goodbye sounds', about: 'A sound of your own when you leave voice, like an intro.', command: '/outro' },
  { name: 'clips', title: 'Sounds from the music', about: 'Makes a soundboard sound out of the song that plays.' },
];

export class Features {
  #off = new Set();

  constructor({ eventBus }) {
    this.eventBus = eventBus;
  }

  on(name) {
    const { needs } = FEATURES.find((f) => f.name === name);
    return !this.#off.has(name) && (!needs || this.on(needs));
  }

  /** Whether a slash command ('/note') belongs to something that is on, or to nothing here. */
  allows(command) {
    const feature = FEATURES.find((f) => f.command === command);
    return !feature || this.on(feature.name);
  }

  /** For the settings: every switch, and whether it does something now. */
  list() {
    return FEATURES.map(({ name, title, about, needs }) => ({ name, title, about, needs, set: !this.#off.has(name), on: this.on(name) }));
  }

  set(name, on, by) {
    const feature = FEATURES.find((f) => f.name === name);
    if (!feature) throw new UserError('There is no such setting.');
    if (on) this.#off.delete(name);
    else this.#off.add(name);
    this.eventBus.log('engine', `${feature.title}: ${on ? 'on' : 'off'} (${by}).`, 'info');
    this.eventBus.emit('features');
    return { ok: true };
  }

  /** Only what is off is saved, so what a later version adds starts out on. */
  persistent() {
    return [...this.#off];
  }

  restore(off) {
    if (Array.isArray(off)) this.#off = new Set(off.filter((name) => FEATURES.some((f) => f.name === name)));
  }
}
