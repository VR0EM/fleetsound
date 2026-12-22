import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { EventBus } from '../src/core/eventBus.js';
import { YtDlpLive, isYouTubePlaylist } from '../src/adapters/ytDlpLive.js';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fleetsound-'));

describe('yt-dlp streaming', () => {
  it('recognizes playlist pages but keeps a video inside a playlist a single video', () => {
    assert.equal(isYouTubePlaylist('https://www.youtube.com/playlist?list=PL123'), true);
    assert.equal(isYouTubePlaylist('https://www.youtube.com/watch?v=abc&list=PL123'), false);
    assert.equal(isYouTubePlaylist('https://example.com/playlist?list=PL123'), false);
  });

  it('retries a download that YouTube refuses before any audio arrives', async () => {
    const dir = tmpDir();
    const counter = path.join(dir, 'runs');
    const fake = path.join(dir, 'yt-dlp');
    // Fails with a 403 on the first run, then streams "audio".
    fs.writeFileSync(fake, `#!/bin/sh\necho x >> "${counter}"\nif [ "$(wc -l < "${counter}")" -lt 2 ]; then echo "ERROR: HTTP Error 403: Forbidden" >&2; exit 1; fi\nprintf audio\n`, { mode: 0o755 });

    const eventBus = new EventBus();
    const source = new YtDlpLive(eventBus, path.join(dir, 'no-cookies.txt'), fake).stream({ title: 'Song', sourceUrl: 'ytsearch1:song' });
    let out = '';
    for await (const chunk of source.stdout) out += chunk;

    assert.equal(out, 'audio');
    assert.equal(fs.readFileSync(counter, 'utf8').trim().split('\n').length, 2);
    assert.match(eventBus.logs.find((l) => l.level === 'warn').message, /403.*retrying "Song"/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
