import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { EventBus } from '../src/core/eventBus.js';
import { YtDlpLive } from '../src/adapters/ytDlpLive.js';

it('a song still plays when its lookup cannot be written to disk', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetsound-'));
  const binary = path.join(dir, 'yt-dlp');
  fs.writeFileSync(binary, '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
  const ytDlp = new YtDlpLive(new EventBus(), '/nonexistent', binary);
  ytDlp.infos.set('a', { json: '{}', at: Date.now() });

  const { TMPDIR } = process.env;
  process.env.TMPDIR = path.join(dir, 'gone'); // stands for a full disk: writing there fails
  let stream;
  try {
    stream = ytDlp.stream({ id: 'a', title: 'a', sourceUrl: 'https://youtu.be/a' });
  } finally {
    if (TMPDIR === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = TMPDIR;
  }
  let asked = '';
  for await (const chunk of stream.stdout) asked += chunk;
  assert.match(asked, /https:\/\/youtu\.be\/a/, 'looked up afresh');
  fs.rmSync(dir, { recursive: true });
});
