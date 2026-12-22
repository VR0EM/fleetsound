import { it } from 'node:test';
import assert from 'node:assert/strict';
import { VoiceConnectionStatus, getVoiceConnection } from '@discordjs/voice';

import { EventBus } from '../src/core/eventBus.js';
import { VoiceOutput } from '../src/adapters/voiceOutput.js';

const ready = (guild) => {
  const connection = getVoiceConnection(guild);
  connection.state = { ...connection.state, status: VoiceConnectionStatus.Ready };
};

it('a move is one join: still connecting until the new channel is ready, and a replaced join ends at once', async () => {
  const output = new VoiceOutput({ ytDlp: {}, eventBus: new EventBus() });
  const voiceAdapterCreator = () => ({ sendPayload: () => true, destroy() {} });
  const channel = (id) => ({ id, name: `channel ${id}`, guild: { id: 'move', voiceAdapterCreator } });

  const first = output.connect(channel('1'));
  assert.equal(output.connecting, true);
  ready('move');
  await first;
  assert.equal(output.connecting, false);

  // Moving: leaving channel 1 is part of it, so the gateway must not take it as the end.
  const second = output.connect(channel('2'));
  assert.equal(output.connecting, true);
  const started = Date.now();
  const third = output.connect(channel('3')); // someone else asks meanwhile
  await assert.rejects(second, /Could not connect/);
  assert.ok(Date.now() - started < 1000, 'not after the whole 20 s');
  assert.equal(output.connecting, true, 'the newer join goes on');
  assert.equal(output.connectedChannelId, '3');
  ready('move');
  await third;
  assert.equal(output.connecting, false);

  // Kicked: Discord closes the connection itself, so its "you left" counts.
  const connection = getVoiceConnection('move');
  connection.state = { ...connection.state, status: VoiceConnectionStatus.Disconnected, closeCode: 4014 };
  assert.equal(output.connecting, false);

  output.disconnect();
  assert.equal(output.connecting, false);
  output.player.stop(true); // its clock would keep the test running
});
