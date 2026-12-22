import { it } from 'node:test';
import assert from 'node:assert/strict';
import { VoiceConnectionStatus, getVoiceConnection } from '@discordjs/voice';

import { EventBus } from '../src/core/eventBus.js';
import { VoiceOutput } from '../src/adapters/voiceOutput.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

it('a lost connection is asked for again until it is back, at an easy pace', async () => {
  const output = new VoiceOutput({ ytDlp: {}, eventBus: new EventBus(), retryMs: 20 });
  const asked = [];
  let online = true;
  let lost = 0;
  output.onDisconnect(() => (lost += 1));
  const voiceAdapterCreator = () => ({ sendPayload: ({ d }) => online && Boolean(asked.push(d.channel_id)), destroy() {} });
  const joined = output.connect({ id: '1', name: 'lounge', guild: { id: 'back', voiceAdapterCreator } });
  const connection = getVoiceConnection('back');
  const status = (name) => { connection.state = { ...connection.state, status: VoiceConnectionStatus[name] }; };
  status('Ready');
  await joined;
  await sleep(100);
  assert.deepEqual(asked, ['1'], 'nothing to ask while it is fine');

  // Discord itself is out of reach, so the request to join again goes nowhere.
  online = false;
  status('Signalling');
  await sleep(100);
  assert.equal(output.connectedChannelId, '1', 'still its channel');
  online = true;
  await sleep(100);
  assert.ok(asked.length >= 2, 'asked again once Discord answers');

  // A voice server that is gone: every failure asks again at once, hundreds of times.
  const before = asked.length;
  for (let i = 0; i < 100; i += 1) connection.rejoin();
  assert.ok(asked.length - before <= 1);

  status('Ready');
  await sleep(50);
  const back = asked.length;
  await sleep(100);
  assert.equal(asked.length, back);
  assert.equal(lost, 0);

  output.disconnect();
  assert.equal(asked.at(-1), null, 'leaving is never held back');
  output.player.stop(true); // its clock would keep the test running
});
