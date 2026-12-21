import { Transform } from 'node:stream';

/**
 * A pass-through for 48 kHz stereo s16le PCM that reports how loud each frequency band
 * is, for the Web UI's live bars. It sits right before the Discord player, which pulls
 * audio at playback pace, so the levels follow what people hear (give or take Discord's
 * own latency). About 23 reports a second, each a few dozen small integers.
 */

const RATE = 48000;
const FFT_SIZE = 2048;
export const BANDS = 24;
const LOW_HZ = 50;
const HIGH_HZ = 16000;
// dB below full scale that count as silence, and the tilt that lifts the highs, which
// carry far less energy than the bass in almost all music.
const FLOOR_DB = 62;
const TILT_DB_PER_OCTAVE = 3;

const WINDOW = Float64Array.from({ length: FFT_SIZE }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1)));

/** FFT bin ranges for log-spaced bands; every band gets at least one bin. */
const EDGES = (() => {
  const hzPerBin = RATE / FFT_SIZE;
  const edges = [];
  let start = Math.max(1, Math.round(LOW_HZ / hzPerBin));
  for (let b = 0; b < BANDS; b += 1) {
    const hi = LOW_HZ * (HIGH_HZ / LOW_HZ) ** ((b + 1) / BANDS);
    const end = Math.max(start + 1, Math.round(hi / hzPerBin));
    const centreHz = ((start + end) / 2) * hzPerBin;
    edges.push({ start, end, tilt: TILT_DB_PER_OCTAVE * Math.log2(centreHz / 1000) });
    start = end;
  }
  return edges;
})();

// The FFT's twiddle factors, computed once (the meter runs about 23 times a second).
const COS = Float64Array.from({ length: FFT_SIZE / 2 }, (_, k) => Math.cos((-2 * Math.PI * k) / FFT_SIZE));
const SIN = Float64Array.from({ length: FFT_SIZE / 2 }, (_, k) => Math.sin((-2 * Math.PI * k) / FFT_SIZE));

/** In-place iterative radix-2 FFT of FFT_SIZE points. */
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const stride = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < size / 2; k += 1) {
        const cos = COS[k * stride];
        const sin = SIN[k * stride];
        const a = start + k;
        const b = a + size / 2;
        const tr = re[b] * cos - im[b] * sin;
        const ti = re[b] * sin + im[b] * cos;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
}

/** Band levels 0–100 for FFT_SIZE mono samples in [-1, 1]. */
const re = new Float64Array(FFT_SIZE);
const im = new Float64Array(FFT_SIZE);

export function bandLevels(samples) {
  im.fill(0);
  for (let i = 0; i < FFT_SIZE; i += 1) re[i] = samples[i] * WINDOW[i];
  fft(re, im);
  const fullScale = (FFT_SIZE / 4) ** 2; // a full-scale sine through a Hann window
  return EDGES.map(({ start, end, tilt }) => {
    let power = 0;
    for (let k = start; k < end; k += 1) power += re[k] * re[k] + im[k] * im[k];
    const db = 10 * Math.log10(power / (end - start) / fullScale + 1e-12) + tilt;
    return Math.round(Math.max(0, Math.min(1, (db + FLOOR_DB) / FLOOR_DB)) * 100);
  });
}

export class Meter extends Transform {
  #samples = new Float64Array(FFT_SIZE);
  #filled = 0;
  #rest = Buffer.alloc(0); // half a frame left over between chunks

  /**
   * onAudio, if given, also gets every chunk as it passes (the browser listen stream).
   * wanted() says whether anyone looks at the bars: with no Web UI open, no FFT runs.
   */
  constructor(onLevels, onAudio = null, wanted = () => true) {
    super({ highWaterMark: 3840 }); // 20 ms: keeps the bars, sounds and pauses close to what is heard
    this.onLevels = onLevels;
    this.onAudio = onAudio;
    this.wanted = wanted;
  }

  _transform(chunk, _encoding, done) {
    if (this.wanted()) this.#measure(chunk);
    try {
      this.onAudio?.(chunk);
    } catch {
      // nor the listen stream
    }
    done(null, chunk);
  }

  #measure(chunk) {
    const data = this.#rest.length ? Buffer.concat([this.#rest, chunk]) : chunk;
    const frames = Math.floor(data.length / 4);
    for (let f = 0; f < frames; f += 1) {
      this.#samples[this.#filled++] = (data.readInt16LE(f * 4) + data.readInt16LE(f * 4 + 2)) / 65536;
      if (this.#filled === FFT_SIZE) {
        this.#filled = 0;
        try {
          this.onLevels(bandLevels(this.#samples));
        } catch {
          // the bars are decoration: never let them disturb the audio
        }
      }
    }
    this.#rest = data.subarray(frames * 4);
  }
}
