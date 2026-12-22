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

it('a seek or skip lets go of the old ffmpeg, its pipes included', async () => {
  // An "ffmpeg" that always has more audio, as a real one has in the middle of a song.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetsound-'));
  const ffmpegPath = path.join(dir, 'ffmpeg');
  fs.writeFileSync(ffmpegPath, '#!/bin/sh\nexec cat /dev/zero\n', { mode: 0o755 });
  const ytDlp = { stream: () => ({ stdout: new PassThrough(), kill() {} }) };
  const output = new VoiceOutput({ ytDlp, eventBus: new EventBus(), ffmpegPath });
  const voiceAdapterCreator = () => ({ sendPayload: () => true, destroy() {} });
  output.connect({ id: '1', name: 'lounge', guild: { id: 'leak', voiceAdapterCreator } }).catch(() => {});

  await output.play({ id: 'a' });
  await sleep(200);
  const before = pipes();
  for (let i = 1; i <= 10; i += 1) await output.play({ id: 'a' }, { offset: i });
  await sleep(500);
  assert.ok(pipes() <= before, `${pipes()} pipes open after 10 seeks, ${before} before them`);
  output.disconnect();
  output.player.stop(true); // its clock would keep the test running
  fs.rmSync(dir, { recursive: true });
});
