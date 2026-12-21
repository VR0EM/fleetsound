import { Readable } from 'node:stream';

/**
 * The one stream Discord plays: the music (a queue track or Spotify Connect) with any
 * soundboard sounds mixed on top, as 48 kHz stereo s16le in 20 ms frames.
 *
 * It only produces audio when there is some: with nothing to play it simply waits, so
 * Discord sees no frames and FleetSound stops "speaking". Pausing the music means not
 * reading it, so ffmpeg stalls behind it until it is resumed. The music volume is applied
 * here, so sounds keep their own level (the soundboard volume).
 *
 * Sounds are evened out to -16 LUFS, while most music is mastered far louder: so while a
 * sound plays the music ducks by about 6 dB, and comes back over 0.3 s after. A soft
 * limiter keeps loud sounds over loud music from clipping harshly.
 */

export const FRAME_BYTES = 48000 * 2 * 2 * 0.02; // 20 ms
const MAX_SOUNDS = 3;
const DUCK_RELEASE_FRAMES = 15; // 0.3 s back to full music once the sounds end
const KNEE = 26000; // where the soft limiter starts bending (of 32767)

/** The same curve as @discordjs/voice's setVolumeLogarithmic. */
const gainFor = (volume) => (Math.max(0, volume) / 100) ** 1.660964;

export class Mixer extends Readable {
  #music = null; // { stream, paused, live, onEnd }
  #sounds = []; // { stream, onEnd }
  #gain = 1;
  #soundGain;
  #duck = 1; // the music's gain under sounds right now, between `duck` and 1
  #wanting = false;
  #lastMusicAt = 0;
  #musicFrames = 0; // frames of the current music played so far: its true position
  #kick = () => this.#pump();

  /** soundGain: sounds at a soundboard volume of 100%; duck: the music's gain under them. */
  constructor({ soundGain = 0.9, duck = 0.5 } = {}) {
    super({ highWaterMark: FRAME_BYTES * 2 });
    this.baseSoundGain = soundGain;
    this.#soundGain = soundGain;
    this.duckTo = duck;
  }

  setVolume(volume) {
    this.#gain = gainFor(volume);
  }

  /** The soundboard's own volume, 0–200%: linear, so 200% is twice as loud. */
  setSoundVolume(volume) {
    this.#soundGain = (this.baseSoundGain * Math.max(0, Math.min(200, volume))) / 100;
  }

  /**
   * Play `stream` as the music, replacing what played. onEnd is called once when it has
   * been played to the end. `live` music (Spotify) can't be paused here: its device
   * pauses itself, and it must never be left unread.
   */
  setMusic(stream, { live = false, onEnd = null } = {}) {
    this.#dropMusic();
    const music = { stream, paused: false, live, onEnd };
    this.#music = music;
    this.#musicFrames = 0;
    stream.on('readable', this.#kick);
    stream.once('end', () => {
      if (this.#music !== music) return;
      this.#dropMusic();
      music.onEnd?.();
      this.#pump();
    });
    this.#pump();
  }

  clearMusic() {
    this.#dropMusic();
  }

  pauseMusic() {
    if (this.#music && !this.#music.live) this.#music.paused = true;
  }

  resumeMusic() {
    if (this.#music) this.#music.paused = false;
    this.#pump();
  }

  /** Whether music is coming out right now (not paused, not waiting for data). */
  musicAudible() {
    return Boolean(this.#music && !this.#music.paused && Date.now() - this.#lastMusicAt < 1000);
  }

  /** Seconds of the current music handed on so far (not counting pauses or stalls). */
  get musicSeconds() {
    return (this.#musicFrames * FRAME_BYTES) / (48000 * 2 * 2);
  }

  /** Mix `stream` over the music; the oldest of more than three sounds is cut off. */
  addSound(stream, { onEnd = null } = {}) {
    const sound = { stream, onEnd };
    this.#sounds.push(sound);
    if (this.#sounds.length > MAX_SOUNDS) this.#dropSound(this.#sounds[0]);
    stream.on('readable', this.#kick);
    stream.once('end', () => {
      if (!this.#sounds.includes(sound)) return;
      this.#dropSound(sound);
      sound.onEnd?.();
      this.#pump();
    });
    this.#pump();
  }

  stopSounds() {
    for (const sound of [...this.#sounds]) this.#dropSound(sound);
  }

  get soundsPlaying() {
    return this.#sounds.length;
  }

  _read() {
    this.#wanting = true;
    this.#pump();
  }

  _destroy(err, done) {
    this.#dropMusic();
    this.stopSounds();
    done(err);
  }

  #dropMusic() {
    const music = this.#music;
    if (!music) return;
    this.#music = null;
    music.stream.off('readable', this.#kick);
  }

  #dropSound(sound) {
    this.#sounds = this.#sounds.filter((s) => s !== sound);
    sound.stream.off('readable', this.#kick);
    sound.stream.destroy();
  }

  /** Push frames for as long as Discord wants them and there is something to play. */
  #pump() {
    while (this.#wanting) {
      const frame = this.#frame();
      if (!frame) return;
      this.#wanting = this.push(frame);
    }
  }

  /** One mixed frame, or null when there is nothing to play yet. */
  #frame() {
    const music = this.#music && !this.#music.paused ? read(this.#music.stream) : null;
    const sounds = this.#sounds.map((s) => read(s.stream)).filter(Boolean);
    if (!music && !sounds.length) return null;
    if (music) {
      this.#lastMusicAt = Date.now();
      this.#musicFrames += 1;
    }

    // Down at once when a sound starts, back up gently after: the gain glides across the
    // frame, so the change makes no click.
    const from = this.#duck;
    const to = this.#sounds.length ? this.duckTo : Math.min(1, from + (1 - this.duckTo) / DUCK_RELEASE_FRAMES);
    this.#duck = to;
    if (music && !sounds.length && this.#gain === 1 && from === 1 && to === 1) return music; // nothing to mix

    const out = Buffer.allocUnsafe(FRAME_BYTES); // every byte is written below
    const samples = FRAME_BYTES / 2;
    for (let i = 0; i < FRAME_BYTES; i += 2) {
      const duck = from + ((to - from) * (i / 2)) / samples;
      let sample = music ? music.readInt16LE(i) * this.#gain * duck : 0;
      for (const sound of sounds) sample += sound.readInt16LE(i) * this.#soundGain;
      out.writeInt16LE(limit(sample), i);
    }
    return out;
  }
}

/** A soft limiter: untouched up to KNEE, then bent smoothly towards full scale, never past it. */
function limit(sample) {
  const size = Math.abs(sample);
  if (size <= KNEE) return Math.round(sample);
  const bent = KNEE + (32767 - KNEE) * Math.tanh((size - KNEE) / (32767 - KNEE));
  return Math.round(Math.sign(sample) * bent);
}

/** A whole frame from `stream`, the zero-padded rest once it ended, or null. */
function read(stream) {
  const chunk = stream.read(FRAME_BYTES);
  if (!chunk) return null;
  if (chunk.length === FRAME_BYTES) return chunk;
  const padded = Buffer.alloc(FRAME_BYTES);
  chunk.copy(padded);
  return padded;
}
