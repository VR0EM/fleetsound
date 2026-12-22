import { AdminOnlyError, UserError } from './core/errors.js';
import { songName } from './core/titles.js';

const MAX_LENGTH = 120;
const MAX_NOTES = 2000;

/** One line someone left on a song (/note), shown in Discord whenever it plays. Saved in STATE_PATH. */
export class Notes {
  #notes = new Map(); // a song's name → { text, by, byId }

  constructor({ eventBus }) {
    this.eventBus = eventBus;
  }

  restore(saved) {
    if (!saved || typeof saved !== 'object') return;
    this.#notes = new Map(Object.entries(saved).filter(([, n]) => typeof n?.text === 'string' && typeof n.by === 'string'));
  }

  persistent() {
    return Object.fromEntries(this.#notes);
  }

  of(track) {
    return this.#notes.get(songName(track)) ?? null;
  }

  /** `who` ({ id, name, admin }): anyone may leave the first note; to change or remove it, whoever wrote it, or an admin. */
  mayWrite(track, who) {
    const note = this.of(track);
    return !note || Boolean(who.admin) || (note.byId ? note.byId === who.id : note.by === who.name);
  }

  /** Without text the note goes. */
  write(track, text, who) {
    if (!track) throw new UserError('Nothing is playing to leave a note on.');
    if (!this.mayWrite(track, who)) throw new AdminOnlyError(`This is ${this.of(track).by}'s note: only they and admins can change it.`);
    const line = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (line.length > MAX_LENGTH) throw new UserError(`A note can be at most ${MAX_LENGTH} characters.`);
    const name = songName(track);
    if (!line) this.#notes.delete(name);
    else if (this.#notes.size >= MAX_NOTES && !this.#notes.has(name)) throw new UserError(`There are ${MAX_NOTES} notes: remove one first.`);
    else this.#notes.set(name, { text: line, by: who.name, ...(who.id && { byId: who.id }) });
    this.eventBus.emit('notes');
    return { ok: true, note: line || null };
  }
}
