import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { EventBus } from '../src/core/eventBus.js';
import { AudioEngine } from '../src/core/audioEngine.js';
import { YtDlpAdapter } from '../src/adapters/ytDlpAdapter.js';
import { SpotifyAdapter } from '../src/adapters/spotifyAdapter.js';
import { keepState, loadState } from '../src/store.js';

function engine() {
  const eventBus = new EventBus();
  const e = new AudioEngine({ eventBus, ytDlp: new YtDlpAdapter(eventBus), spotify: new SpotifyAdapter(eventBus) });
  return { eventBus, engine: e };
}

describe('state across restarts', () => {
  it('saves the queue and settings, and a new engine picks them up', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fleetsound-')), 'state.json');
    assert.equal(loadState(file), null);

    const before = engine();
    const store = keepState(before.engine, before.eventBus, file, { delayMs: 10 });
    await before.engine.enqueue('first song', 'Maya');
    await before.engine.enqueue('second song', 'Sam');
    before.engine.setVolume(30);
    before.engine.setLoop('queue');
    await new Promise((resolve) => setTimeout(resolve, 50));
    store.flush();
    before.engine.destroy();

    const saved = loadState(file);
    assert.deepEqual(saved.queue.map((t) => t.requestedBy), ['Maya', 'Sam']); // the playing song first

    const after = engine();
    after.engine.restore(saved);
    const state = after.engine.getState();
    assert.equal(state.volume, 30);
    assert.equal(state.loopMode, 'queue');
    assert.equal(state.queue.length, 2);
    assert.equal(state.currentTrack, null); // waits for someone to /join or /play
    after.engine.destroy();
  });

  it('ignores a broken or tampered file', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fleetsound-')), 'state.json');
    fs.writeFileSync(file, '{not json');
    assert.equal(loadState(file), null);

    const { engine: e } = engine();
    e.restore({ volume: 'loud', loopMode: 'forever', handoverPolicy: 'anarchy', queue: [null, { id: 1 }, { id: 'a', title: 'ok' }] });
    const state = e.getState();
    assert.equal(state.volume, 75);
    assert.equal(state.loopMode, 'off');
    assert.equal(state.handoverPolicy, 'queue_priority');
    assert.deepEqual(state.queue.map((t) => t.title), ['ok']);
    e.destroy();
  });
});
