import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';

import { AdminOnlyError, UserError } from './core/errors.js';

/**
 * The soundboard: short sounds anyone signed in can upload and play over the music.
 * Uploads are cut to 15 seconds and loudness-normalised, so no sound is much louder
 * than another, and stored as Opus files in SOUNDS_DIR.
 */

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_SECONDS = 15;
const MAX_SOUNDS = 100;
const COOLDOWN_MS = 1000; // per person: friends, but still
// What ffmpeg may read an upload as: ordinary audio and video files only. Playlists and
// other formats that point elsewhere (HLS, concat, ...) could make it fetch URLs or read
// other files on the server, so they are refused, and so is every protocol but the file.
const UPLOAD_FORMATS = 'mp3,ogg,wav,flac,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,aac,aiff,caf,wv,asf';
// Hopping in and out of voice is not a soundboard; nor is a shaky connection.
const ENTRANCE_COOLDOWN_MS = { intro: 60_000, outro: 5 * 60_000 };

/** "Sad Trombone " → "sad trombone"; letters, digits, spaces, - and _ only. */
export function soundName(value) {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').toLowerCase() : '';
  if (!/^[\p{L}\p{N} _-]{1,32}$/u.test(name)) {
    throw new UserError('A sound name is 1 to 32 letters, digits, spaces, - or _.');
  }
  return name;
}

/** One emoji, or null for none. */
export function soundEmoji(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return null;
  const one = text.length <= 32 && [...new Intl.Segmenter().segment(text)].length === 1;
  if (!one || !/\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(text)) throw new UserError('Pick one emoji.');
  return text;
}

const taken = (name) => new AdminOnlyError(`There already is a sound called "${name}": pick another name. Only admins can replace it.`);

/** Sounds as files in a folder. */
export class SoundLibrary {
  #names = [];
  #queue = Promise.resolve(); // uploads, one after the other

  constructor({ dir, ffmpegPath = 'ffmpeg', eventBus }) {
    this.dir = dir;
    this.ffmpegPath = ffmpegPath;
    this.eventBus = eventBus;
    try {
      fs.mkdirSync(dir, { recursive: true });
      // Not the hidden files of an upload that was cut off halfway.
      this.#names = fs.readdirSync(dir).filter((f) => f.endsWith('.ogg') && !f.startsWith('.')).map((f) => f.slice(0, -4)).sort();
    } catch (err) {
      eventBus?.log('sounds', `Could not open ${dir}: ${err.message}`, 'warn');
    }
  }

  list() {
    return [...this.#names];
  }

  path(name) {
    return this.#names.includes(name) ? path.join(this.dir, `${name}.ogg`) : null;
  }

  /** `replace`: whether an existing sound of that name may be overwritten. `start` and `length`: the part to keep, in seconds. */
  async add(rawName, data, { replace = false, start = 0, length = MAX_SECONDS } = {}) {
    const name = soundName(rawName);
    this.#needRoom(name);
    // One upload at a time: loudness normalising is heavy, and the music must not stutter.
    const turn = this.#queue.then(() => this.#store(name, data, { replace, start, length }));
    this.#queue = turn.catch(() => {});
    return turn;
  }

  #needRoom(name) {
    if (!this.#names.includes(name) && this.#names.length >= MAX_SOUNDS) {
      throw new UserError(`The soundboard is full (${MAX_SOUNDS} sounds): remove one first.`);
    }
  }

  async #store(name, data, { replace, start, length }) {
    this.#needRoom(name); // again, now that it is this one's turn: others may have filled it meanwhile
    if (!replace && this.#names.includes(name)) throw taken(name); // here, so two uploads at once can't both pass
    const tag = crypto.randomUUID(); // never the files of another upload
    const upload = path.join(this.dir, `.upload-${tag}`);
    const out = path.join(this.dir, `.${tag}.ogg`);
    try {
      await fs.promises.writeFile(upload, data); // not blocking the audio while 5 MB is written
      await this.#transcode(upload, out, { start, length });
      await fs.promises.rename(out, path.join(this.dir, `${name}.ogg`));
    } finally {
      await fs.promises.rm(upload, { force: true });
      await fs.promises.rm(out, { force: true });
    }
    if (!this.#names.includes(name)) this.#names = [...this.#names, name].sort();
    return name;
  }

  remove(name) {
    const file = this.path(name);
    if (!file) return false;
    fs.rmSync(file, { force: true });
    this.#names = this.#names.filter((n) => n !== name);
    return true;
  }

  #transcode(input, output, { start, length }) {
    const args = [
      '-loglevel', 'error', '-y', '-protocol_whitelist', 'file', '-format_whitelist', UPLOAD_FORMATS,
      '-ss', String(start), '-i', input, '-t', String(Math.min(length, MAX_SECONDS)), '-vn',
      '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11', '-ar', '48000', '-ac', '2',
      '-c:a', 'libopus', '-b:a', '128k', output,
    ];
    return new Promise((resolve, reject) => {
      const ffmpeg = spawn(this.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let errors = '';
      ffmpeg.stderr.on('data', (chunk) => { errors += chunk; });
      ffmpeg.on('error', (err) => reject(new Error(`ffmpeg failed to start: ${err.message}`)));
      ffmpeg.on('close', (code) => {
        if (code === 0 && fs.statSync(output, { throwIfNoEntry: false })?.size) return resolve();
        this.eventBus?.log('sounds', `Could not read an upload: ${errors.trim().slice(0, 200)}`, 'warn');
        reject(new UserError('That file is not audio FleetSound can read.'));
      });
    });
  }
}

/** The simulation's soundboard: made-up names, nothing on disk. */
export class SimSoundLibrary {
  #names = ['airhorn', 'applause', 'drumroll', 'rimshot', 'sad trombone', 'wow'];

  list() {
    return [...this.#names];
  }

  path(name) {
    return this.#names.includes(name) ? `sim:${name}` : null;
  }

  async add(rawName, _data, { replace = false } = {}) {
    const name = soundName(rawName);
    if (!replace && this.#names.includes(name)) throw taken(name);
    if (!this.#names.includes(name)) this.#names = [...this.#names, name].sort();
    return name;
  }

  remove(name) {
    const had = this.#names.includes(name);
    this.#names = this.#names.filter((n) => n !== name);
    return had;
  }
}

/** Plays sounds into the voice channel, and tells everyone who played what. */
export class Soundboard {
  #lastPlay = new Map(); // person → time
  #lastIntro = new Map(); // 'intro' or 'outro' and the person → time
  #about = new Map(); // name → { emoji, plays }

  constructor({ library, output = null, engine, eventBus, profiles = null, now = Date.now }) {
    this.library = library;
    this.profiles = profiles;
    this.output = output;
    this.engine = engine;
    this.eventBus = eventBus;
    this.now = now;
  }

  list() {
    return this.library.list();
  }

  /** Every sound with its emoji and how often it was played, for the Web UI. */
  board() {
    return this.list().map((name) => ({ name, emoji: null, plays: 0, ...this.#about.get(name) }));
  }

  restore(saved) {
    if (!saved || typeof saved !== 'object') return;
    for (const [name, about] of Object.entries(saved)) {
      this.#about.set(name, { emoji: typeof about?.emoji === 'string' ? about.emoji : null, plays: Number.isFinite(about?.plays) ? about.plays : 0 });
    }
  }

  persistent() {
    return Object.fromEntries(this.#about);
  }

  #note(name, change) {
    this.#about.set(name, { emoji: null, plays: 0, ...this.#about.get(name), ...change });
  }

  setEmoji(rawName, emoji, by) {
    const name = soundName(rawName);
    if (!this.library.path(name)) throw new UserError(`There is no sound called "${name}".`);
    this.#note(name, { emoji: soundEmoji(emoji) });
    this.eventBus.log('sounds', `${by} changed the emoji of "${name}".`, 'info');
    this.eventBus.emit('sounds', this.board());
    return { ok: true, name };
  }

  /** `id`: the Discord id of who plays it, when known. */
  play(rawName, by, id = null) {
    const name = soundName(rawName);
    const file = this.library.path(name);
    if (!file) throw new UserError(`There is no sound called "${name}".`);
    if (!this.engine.voiceChannel.connected) throw new UserError('FleetSound is not in a voice channel. Use /join first.');
    const last = this.#lastPlay.get(by) ?? 0;
    if (this.now() - last < COOLDOWN_MS) throw new UserError('Easy: one sound a second.');
    this.#lastPlay.set(by, this.now());
    this.output?.playSound(file);
    this.#note(name, { plays: (this.#about.get(name)?.plays ?? 0) + 1 });
    this.eventBus.log('sounds', `${by} played "${name}".`, 'info');
    this.eventBus.emit('sound', { name, by });
    this.eventBus.emit('pressed', { sound: name, id, name: by });
    return { ok: true, name };
  }

  /** Picks (or with null, clears) the sound that plays when `who` ({ id, name }) joins voice, or leaves it ('outro'). */
  setIntro(rawName, who, which = 'intro') {
    const name = rawName ? soundName(rawName) : null;
    if (name && !this.library.path(name)) throw new UserError(`There is no sound called "${name}".`);
    this.profiles.setIntro(who, name, which);
    const by = who?.name ?? who;
    this.eventBus.log('sounds', name ? `${by} picked "${name}" as their ${which}.` : `${by} has no ${which} any more.`, 'info');
    return { ok: true, [which]: name };
  }

  /** Someone ({ id, name }) joined the voice channel: their intro plays; or left it: their outro. */
  playIntro(who, which = 'intro') {
    const name = this.profiles?.intro(who, which);
    const file = name && this.library.path(name);
    if (!file || !this.engine.voiceChannel.connected) return;
    const key = `${which} ${who?.id ?? who?.name ?? who}`;
    if (this.now() - (this.#lastIntro.get(key) ?? 0) < ENTRANCE_COOLDOWN_MS[which]) return;
    this.#lastIntro.set(key, this.now());
    this.output?.playSound(file);
    // Who came or went is only for those who may see the voice channel (`entrance`, see app.js), so not for the log.
    this.eventBus.log('sounds', `${which === 'intro' ? 'An intro' : 'A goodbye'} played: "${name}".`, 'info');
    this.eventBus.emit('sound', { name, by: who?.name ?? who, entrance: true });
  }

  stop(by) {
    this.output?.stopSounds();
    this.eventBus.log('sounds', `Sounds stopped by ${by}.`, 'info');
    return { ok: true };
  }

  async add(rawName, data, by, { emoji = null, ...options } = {}) {
    const picture = soundEmoji(emoji);
    const name = await this.library.add(rawName, data, options);
    if (picture) this.#note(name, { emoji: picture });
    this.eventBus.log('sounds', `${by} added the sound "${name}".`, 'success');
    this.eventBus.emit('sounds', this.board());
    return { ok: true, name };
  }

  remove(rawName, by) {
    const name = soundName(rawName);
    if (!this.library.remove(name)) return { ok: false, reason: `There is no sound called "${name}".` };
    this.profiles?.forgetSound(name);
    this.#about.delete(name);
    this.eventBus.log('sounds', `${by} removed the sound "${name}".`, 'warn');
    this.eventBus.emit('sounds', this.board());
    return { ok: true };
  }
}
