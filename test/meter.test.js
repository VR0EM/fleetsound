import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { BANDS, Meter, bandLevels } from '../src/adapters/meter.js';

const sine = (hz, frames, amplitude = 0.5) => {
  const pcm = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i += 1) {
    const v = Math.round(amplitude * 32767 * Math.sin((2 * Math.PI * hz * i) / 48000));
    pcm.writeInt16LE(v, i * 4);
    pcm.writeInt16LE(v, i * 4 + 2);
  }
  return pcm;
};

describe('audio meter', () => {
  it('puts a tone in its own band, and silence nowhere', () => {
    const low = bandLevels(Float64Array.from({ length: 2048 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 200 * i) / 48000)));
    const high = bandLevels(Float64Array.from({ length: 2048 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 5000 * i) / 48000)));
    assert.equal(low.length, BANDS);
    assert.ok(low.indexOf(Math.max(...low)) < high.indexOf(Math.max(...high)));
    assert.deepEqual(bandLevels(new Float64Array(2048)), new Array(BANDS).fill(0));
  });

  it('passes the audio through untouched, across odd chunk sizes', async () => {
    const reports = [];
    const meter = new Meter((levels) => reports.push(levels));
    const pcm = sine(1000, 2048 * 3);
    const out = [];
    meter.on('data', (chunk) => out.push(chunk));
    for (let i = 0; i < pcm.length; i += 999) meter.write(pcm.subarray(i, i + 999)); // splits frames
    meter.end();
    await new Promise((resolve) => meter.on('end', resolve));
    assert.deepEqual(Buffer.concat(out), pcm);
    assert.equal(reports.length, 3);
    assert.ok(Math.max(...reports[1]) > 50);
  });

  it('never lets a failing listener break the stream', async () => {
    const meter = new Meter(() => {
      throw new Error('boom');
    });
    meter.resume();
    meter.end(sine(440, 4096));
    await new Promise((resolve) => meter.on('end', resolve));
  });
});
