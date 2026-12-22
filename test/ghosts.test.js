import { it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { createApp } from '../src/app.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

it('a browser that leaves while its rights are looked up leaves nothing behind', async () => {
  const app = await createApp({ mode: 'simulation', autoDisconnectSeconds: 300, seedSamples: false }, { sseHeartbeatMs: 20 });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  let asked = 0;
  app.auth.isAdmin = async () => { asked += 1; await sleep(100); return true; }; // Discord takes a moment

  const request = http.get({ host: '127.0.0.1', port: app.server.address().port, path: '/api/events' });
  request.on('error', () => {});
  await sleep(50);
  request.destroy();
  await sleep(300);
  assert.equal(asked, 1, 'no heartbeat keeps asking for a browser that left');
  await app.close();
});
