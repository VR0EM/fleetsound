import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { EventBus } from '../src/core/eventBus.js';
import { VoiceOutput } from '../src/adapters/voiceOutput.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pipes = () => process.getActiveResourcesInfo().filter((r) => /Pipe/.test(r)).length;
function finish(output, dir) {
  output.disconnect();
  output.player.stop(true); // its clock would keep the test running
  fs.rmSync(dir, { recursive: true });
}

it('a seek or skip lets go of the old ffmpeg, its pipes included', async (t) => {
  // An "ffmpeg" that always has more audio, as a real one has in the middle of a song.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetsound-'));
  const ffmpegPath = path.join(dir, 'ffmpeg');
  fs.writeFileSync(ffmpegPath, '#!/bin/sh\nexec cat /dev/zero\n', { mode: 0o755 });
  const ytDlp = { stream: () => ({ stdout: new PassThrough(), kill() {} }) };
  const output = new VoiceOutput({ ytDlp, eventBus: new EventBus(), ffmpegPath });
  t.after(() => finish(output, dir));
  const voiceAdapterCreator = () => ({ sendPayload: () => true, destroy() {} });
  output.connect({ id: '1', name: 'lounge', guild: { id: 'leak', voiceAdapterCreator } }).catch(() => {});

  await output.play({ id: 'a' });
  await sleep(200);
  const before = pipes();
  for (let i = 1; i <= 10; i += 1) await output.play({ id: 'a' }, { offset: i });
  await sleep(500);
  assert.ok(pipes() <= before, `${pipes()} pipes open after 10 seeks, ${before} before them`);
});

it('a sound that is cut off near its end lets go of its ffmpeg, its pipe included', async (t) => {
  // An "ffmpeg" that is done already, with its last audio still waiting in the pipe.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetsound-'));
  const ffmpegPath = path.join(dir, 'ffmpeg');
  fs.writeFileSync(ffmpegPath, '#!/bin/sh\nexec head -c 280000 /dev/zero\n', { mode: 0o755 });
  const output = new VoiceOutput({ ytDlp: {}, eventBus: new EventBus(), ffmpegPath });
  t.after(() => finish(output, dir));
  const voiceAdapterCreator = () => ({ sendPayload: () => true, destroy() {} });
  output.connect({ id: '1', name: 'lounge', guild: { id: 'leak2', voiceAdapterCreator } }).catch(() => {});
  const before = pipes();
  for (let i = 0; i < 6; i += 1) {
    output.playSound('x.ogg');
    await sleep(120);
    output.stopSounds();
  }
  await sleep(400);
  assert.ok(pipes() <= before, `${pipes()} pipes open after 6 sounds, ${before} before them`);
});

it('a clip is the last half minute of the song, out of what is downloaded already', async (t) => {
  // An "ffmpeg" that says what it was asked when it makes an mp3, and otherwise always has audio.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetsound-'));
  const ffmpegPath = path.join(dir, 'ffmpeg');
  fs.writeFileSync(ffmpegPath, '#!/bin/sh\ncase "$*" in *mp3*) echo "$@";; *) exec cat /dev/zero;; esac\n', { mode: 0o755 });
  let downloads = 0;
  const ytDlp = { stream: () => ({ n: (downloads += 1), stdout: new PassThrough(), kill() {} }) };
  const output = new VoiceOutput({ ytDlp, eventBus: new EventBus(), ffmpegPath });
  t.after(() => finish(output, dir));
  assert.equal(await output.clip(), null, 'nothing plays');
  const voiceAdapterCreator = () => ({ sendPayload: () => true, destroy() {} });
  output.connect({ id: '1', name: 'lounge', guild: { id: 'clip', voiceAdapterCreator } }).catch(() => {});
  await output.play({ id: 'a' });
  output.position = () => 95.4; // heard so far
  const [clip, second] = await Promise.all([output.clip(), output.clip()]);
  assert.match(String(clip), /-ss 65 .*-t 30\.\d+ -f mp3/);
  assert.equal(second, null, 'one at a time');
  output.position = () => 12;
  assert.match(String(await output.clip()), /-ss 0 .*-t 12 /);
  assert.equal(downloads, 1);
});
