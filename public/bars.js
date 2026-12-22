import { el, reducedMotion } from './common.js';

/**
 * The waveform. In production the server sends the loudness of 24 frequency bands about 23
 * times a second, measured as the audio goes out to Discord. The bars mirror them around the
 * centre (bass in the middle, highs at the edges), and still show progress and seek.
 */
const BAR_COUNT = 44;

export function createBars({ state, listenDelay }) {
  const LIVE_DELAY_MS = 250; // Discord plays a little behind the meter
  const LIVE_STALE_MS = 400;
  const liveFrames = [];
  const bars = { el: [], height: new Float32Array(BAR_COUNT), rest: new Float32Array(BAR_COUNT) };
  let drawnAt = 0;

  /** A calm, track-specific shape for when nothing is measured (paused, idle). */
  function buildWaveform(seedStr = 'idle') {
    let seed = 0;
    for (let i = 0; i < seedStr.length; i += 1) seed = (seed * 31 + seedStr.charCodeAt(i)) % 9973;
    const container = el('waveform');
    if (!bars.el.length) {
      container.innerHTML = '<span class="wave-bar"></span>'.repeat(BAR_COUNT);
      bars.el = [...container.children];
    }
    for (let i = 0; i < BAR_COUNT; i += 1) {
      const envelope = Math.sin((i / (BAR_COUNT - 1)) * Math.PI);
      const wave = 0.5 + 0.32 * Math.sin(i * 0.55 + seed * 0.13) + 0.18 * Math.cos(i * 1.25 + seed * 0.07);
      bars.rest[i] = Math.max(0.12, Math.min(0.92, ((18 + wave * 74) * (0.35 + 0.65 * envelope)) / 100));
    }
  }

  function receiveLevels(levels) {
    const now = performance.now();
    liveFrames.push({ t: now, levels });
    while (liveFrames.length && now - liveFrames[0].t > 8000) liveFrames.shift();
    wakeBars();
  }

  /** The measured levels people are hearing right now, or null. */
  function liveLevels(now) {
    // Listening here? Then the bars follow this browser's audio, which runs further behind.
    const due = now - (listenDelay() ?? LIVE_DELAY_MS);
    let frame = null;
    for (const f of liveFrames) {
      if (f.t > due) break;
      frame = f;
    }
    return frame && due - frame.t < LIVE_STALE_MS ? frame.levels : null;
  }

  /** The simulation has no audio: a plausible spectrum at 120 BPM, so the demo moves too. */
  function simulatedLevels(now) {
    const beat = Math.max(0, Math.sin((now / 1000) * Math.PI * 2)) ** 8;
    return Array.from({ length: 24 }, (_, b) => {
      const v = 0.6 - b * 0.013 + 0.16 * Math.sin(now * 0.0031 + b * 0.9) + 0.1 * Math.sin(now * 0.0077 + b * 2.1) + (b < 6 ? beat * 0.3 : 0);
      return Math.max(0, Math.min(1, v)) * 100;
    });
  }

  let barsAwake = false;
  function wakeBars() {
    if (barsAwake) return;
    barsAwake = true;
    requestAnimationFrame(drawBars);
  }

  /** Draws while there is something to move; once everything rests it stops until wakeBars(). */
  function drawBars(now) {
    if (now - drawnAt < 30) { // some 30 times a second is smooth enough, and half the work
      requestAnimationFrame(drawBars);
      return;
    }
    drawnAt = now;
    const { isPlaying, currentTrack, mode } = state() ?? {};
    const playing = Boolean(isPlaying && currentTrack);
    let levels = null;
    if (playing && !reducedMotion.matches) {
      levels = liveLevels(now) ?? (mode === 'simulation' ? simulatedLevels(now) : null);
    }
    let moving = playing && !reducedMotion.matches;
    const mid = (BAR_COUNT - 1) / 2;
    for (let i = 0; i < BAR_COUNT; i += 1) {
      let target = bars.rest[i] * (playing ? 1 : 0.7);
      if (levels) {
        const pos = (Math.abs(i - mid) / mid) * (levels.length - 1);
        const lo = Math.floor(pos);
        const hi = Math.min(lo + 1, levels.length - 1);
        target = 0.06 + 0.9 * ((levels[lo] * (1 - (pos - lo)) + levels[hi] * (pos - lo)) / 100);
      }
      // Quick to rise, slow to fall: how a level meter reads naturally.
      const h = bars.height[i];
      const next = h + (target - h) * (target > h ? 0.75 : 0.26);
      if (Math.abs(next - h) > 0.001) {
        moving = true;
        bars.height[i] = next;
        bars.el[i].style.height = `${(next * 100).toFixed(1)}%`;
      }
    }
    if (moving) requestAnimationFrame(drawBars);
    else barsAwake = false;
  }

  return {
    build: buildWaveform,
    receive: receiveLevels,
    wake: wakeBars,
    /** `ratio`: how much of the song is over. */
    renderPlayed: (ratio) => bars.el.forEach((bar, i) => bar.classList.toggle('played', i < ratio * BAR_COUNT)),
  };
}
