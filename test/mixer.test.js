import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';

import { Mixer, FRAME_BYTES } from '../src/adapters/mixer.js';

/** A source of `frames` frames, every sample `value`; ended unless open. */
function source(value, frames, { open = false } = {}) {
  const stream = new PassThrough({ highWaterMark: FRAME_BYTES * 100 });
  const pcm = Buffer.alloc(FRAME_BYTES * frames);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(value, i);
  stream.write(pcm);
  if (!open) stream.end();
  return stream;
}

/** Reads one frame the way Discord does; its first sample, or null for no frame. */
async function frame(mixer) {
  await tick();
  const chunk = mixer.read(FRAME_BYTES);
  return chunk ? chunk.readInt16LE(0) : null;
}

test('plays the music at its volume and tells when it ended', async () => {
  const mixer = new Mixer();
  let ended = 0;
  mixer.setVolume(50);
  mixer.setMusic(source(1000, 2), { onEnd: () => { ended += 1; } });
  assert.equal(await frame(mixer), Math.round(1000 * 0.5 ** 1.660964));
  assert.equal(await frame(mixer), Math.round(1000 * 0.5 ** 1.660964));
  assert.equal(await frame(mixer), null, 'nothing to play means no frames at all');
  assert.equal(ended, 1);
});

test('mixes sounds over the music at their own level, softly limited', async () => {
  const mixer = new Mixer({ soundGain: 1 });
  mixer.setVolume(50);
  mixer.setMusic(source(1000, 10));
  mixer.addSound(source(2000, 1));
  assert.equal(await frame(mixer), Math.round(1000 * 0.5 ** 1.660964) + 2000);

  const loud = new Mixer({ soundGain: 1 });
  loud.addSound(source(30000, 1));
  loud.addSound(source(30000, 1));
  const peak = await frame(loud);
  assert.ok(peak > 32700 && peak <= 32767, `bent below full scale, not wrapped: ${peak}`);
});

test('music put on while paused makes no sound until it is resumed', async () => {
  const mixer = new Mixer();
  mixer.read(FRAME_BYTES); // Discord is waiting for audio
  mixer.setMusic(source(1000, 3), { paused: true });
  assert.equal(await frame(mixer), null);
  assert.equal(mixer.musicSeconds, 0);
  mixer.resumeMusic();
  assert.equal(await frame(mixer), 1000);
});

test('a paused song is not read, but sounds still play', async () => {
  const mixer = new Mixer({ soundGain: 1 });
  mixer.setMusic(source(1000, 20));
  assert.equal(await frame(mixer), 1000);
  mixer.pauseMusic();
  // What was already mixed ahead (40 ms) still plays out, then nothing.
  while ((await frame(mixer)) !== null);
  assert.equal(mixer.musicAudible(), false);
  mixer.addSound(source(500, 1));
  assert.equal(await frame(mixer), 500);
  mixer.resumeMusic();
  assert.equal(await frame(mixer), 1000);
});

test('live music cannot be paused here', async () => {
  const mixer = new Mixer();
  mixer.setMusic(source(1000, 5, { open: true }), { live: true });
  mixer.pauseMusic();
  assert.equal(await frame(mixer), 1000);
  assert.equal(mixer.musicAudible(), true);
});

test('counts how much of the music was played, from zero for each new song', async () => {
  const mixer = new Mixer({ soundGain: 1 });
  mixer.setMusic(source(1000, 10));
  mixer.addSound(source(10, 50)); // sounds don't move the music's clock
  await frame(mixer);
  await frame(mixer);
  assert.equal(mixer.musicSeconds, (2 + 2) * 0.02, 'what was handed on, read-ahead included');
  mixer.setMusic(source(1000, 10));
  assert.equal(mixer.musicSeconds, 0);
});

test('the music keeps its own volume while a sound plays', async () => {
  const mixer = new Mixer({ soundGain: 1 });
  mixer.setMusic(source(1000, 40));
  mixer.addSound(source(0, 10)); // a silent sound: only the music shows
  const frames = [];
  for (let i = 0; i < 8; i += 1) frames.push(await frame(mixer));
  assert.ok(frames.every((v) => v === 1000), `never turned down: ${frames}`);
});

test('a sound that closes without ending is let go', async () => {
  const mixer = new Mixer({ soundGain: 1 });
  mixer.setMusic(source(1000, 60));
  const sound = source(0, 50, { open: true });
  mixer.addSound(sound);
  for (let i = 0; i < 5; i += 1) await frame(mixer);
  sound.destroy(); // a decoder that died: "close", never "end"
  const after = [];
  for (let i = 0; i < 25; i += 1) after.push(await frame(mixer));
  assert.equal(mixer.soundsPlaying, 0);
  assert.equal(after.at(-1), 1000, 'only the music is left');
});

test('music on its own is never bent by the limiter', async () => {
  const mixer = new Mixer();
  mixer.setVolume(99); // not the unchanged path, but nothing to limit
  mixer.setMusic(source(32000, 2));
  assert.equal(await frame(mixer), Math.round(32000 * 0.99 ** 1.660964));
});

test('the soundboard has its own volume, up to twice as loud', async () => {
  const mixer = new Mixer({ soundGain: 1 });
  mixer.setSoundVolume(200);
  mixer.addSound(source(1000, 1));
  assert.equal(await frame(mixer), 2000);
  const quiet = new Mixer({ soundGain: 1 });
  quiet.setSoundVolume(50);
  quiet.addSound(source(1000, 1));
  assert.equal(await frame(quiet), 500);
  quiet.setSoundVolume(500); // clamped to 200%
  quiet.addSound(source(1000, 1));
  assert.equal(await frame(quiet), 2000);
});

test('keeps at most three sounds, cutting off the oldest, and stops them all', async () => {
  const mixer = new Mixer();
  const sounds = [1, 2, 3, 4].map(() => source(100, 50, { open: true }));
  for (const sound of sounds) mixer.addSound(sound);
  assert.equal(mixer.soundsPlaying, 3);
  assert.equal(sounds[0].destroyed, true);
  mixer.stopSounds();
  assert.equal(mixer.soundsPlaying, 0);
  assert.ok(sounds.every((s) => s.destroyed));
});

test('pads the last short piece of a song to a whole frame', async () => {
  const mixer = new Mixer();
  mixer.setVolume(100);
  const music = new PassThrough();
  const tail = Buffer.alloc(100);
  tail.writeInt16LE(700, 0);
  music.end(tail);
  mixer.setMusic(music);
  await tick();
  const chunk = mixer.read(FRAME_BYTES);
  assert.equal(chunk.length, FRAME_BYTES);
  assert.equal(chunk.readInt16LE(0), 700);
  assert.equal(chunk.readInt16LE(FRAME_BYTES - 2), 0);
});
