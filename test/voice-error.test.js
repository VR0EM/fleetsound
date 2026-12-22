import { it } from 'node:test';
import assert from 'node:assert/strict';
import { VoiceConnectionStatus, getVoiceConnection } from '@discordjs/voice';

import { EventBus } from '../src/core/eventBus.js';
import { VoiceOutput } from '../src/adapters/voiceOutput.js';

it('an error on the voice connection is logged, and does not end the process', async () => {
  const eventBus = new EventBus();
  const output = new VoiceOutput({ ytDlp: {}, eventBus });
  const voiceAdapterCreator = () => ({ sendPayload: () => true, destroy() {} });
  const joined = output.connect({ id: '1', name: 'lounge', guild: { id: 'error', voiceAdapterCreator } });
  const connection = getVoiceConnection('error');
  connection.state = { ...connection.state, status: VoiceConnectionStatus.Ready };
  await joined;

  // What @discordjs/voice emits when it cannot reach the voice server again.
  connection.emit('error', new Error('connect ECONNREFUSED'));
  assert.match(eventBus.logs.find((l) => l.level === 'warn').message, /ECONNREFUSED/);
  output.disconnect();
  output.player.stop(true); // its clock would keep the test running
});
