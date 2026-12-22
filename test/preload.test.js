import { it } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';

import { EventBus } from '../src/core/eventBus.js';
import { VoiceOutput } from '../src/adapters/voiceOutput.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

it('a next song that cannot be fetched is not tried again every second', async () => {
  let runs = 0;
  const refused = () => {
    runs += 1;
    const stdout = new PassThrough();
    stdout.end(); // ended without a byte: YouTube refused all three tries
    return { stdout, kill() {} };
  };
  const output = new VoiceOutput({ ytDlp: { stream: refused }, eventBus: new EventBus(), ffmpegPath: 'cat' });
  const voiceAdapterCreator = () => ({ sendPayload: () => true, destroy() {} });
  output.connect({ id: '1', name: 'lounge', guild: { id: 'preload', voiceAdapterCreator } }).catch(() => {});

  for (let second = 0; second < 5; second += 1) {
    output.preload({ id: 'gone', duration: 200 });
    await tick();
  }
  assert.equal(runs, 1);

  await assert.rejects(output.play({ id: 'gone' }), /refusing/);
  assert.equal(runs, 2, 'one more try when its turn comes');
  output.disconnect();
  output.player.stop(true); // its clock would keep the test running
});
