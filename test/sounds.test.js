import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Soundboard, SimSoundLibrary, SoundLibrary, soundName } from '../src/sounds.js';
import { EventBus } from '../src/core/eventBus.js';

test('sound names are tidied and anything path-like is refused', () => {
  assert.equal(soundName('  Sad   Trombone '), 'sad trombone');
  assert.equal(soundName('wow_2-bis'), 'wow_2-bis');
  assert.equal(soundName('Ééntje'), 'ééntje');
  for (const bad of ['', '../etc/passwd', 'a.ogg', 'x'.repeat(33), 'a/b', null]) {
    assert.throws(() => soundName(bad), { name: 'UserError' }, String(bad));
  }
});

function setup({ connected = true } = {}) {
  let clock = 10_000;
  const eventBus = new EventBus();
  const events = [];
  eventBus.subscribe((event, payload) => events.push([event, payload]));
  const played = [];
  const output = { playSound: (file) => played.push(file), stopSounds: () => played.push('stop') };
  const engine = { voiceChannel: { connected } };
  const board = new Soundboard({ library: new SimSoundLibrary(), output, engine, eventBus, now: () => clock });
  return { board, events, played, tick: (ms) => { clock += ms; } };
}

test('plays a sound and tells everyone who played it', () => {
  const { board, events, played } = setup();
  assert.deepEqual(board.play('Airhorn', 'Sam'), { ok: true, name: 'airhorn' });
  assert.deepEqual(played, ['sim:airhorn']);
  assert.deepEqual(events.find(([e]) => e === 'sound')[1], { name: 'airhorn', by: 'Sam' });
});

test('refuses unknown sounds, no voice channel, and spamming', () => {
  const { board, played, tick } = setup();
  assert.throws(() => board.play('nope', 'Sam'), /no sound called "nope"/);
  board.play('wow', 'Sam');
  assert.throws(() => board.play('wow', 'Sam'), /one sound a second/);
  board.play('wow', 'Alex'); // the cooldown is per person
  tick(1000);
  board.play('wow', 'Sam');
  assert.equal(played.length, 3);

  assert.throws(() => setup({ connected: false }).board.play('wow', 'Sam'), /not in a voice channel/);
});

test('adding and removing a sound updates everyone', async () => {
  const { board, events } = setup();
  await board.add('Bruh', Buffer.alloc(1), 'Sam');
  assert.ok(board.list().includes('bruh'));
  assert.equal(board.remove('BRUH', 'Sam').ok, true);
  assert.equal(board.remove('bruh', 'Sam').ok, false);
  assert.equal(events.filter(([e]) => e === 'sounds').length, 2);
  board.stop('Sam');
});

test('the library lists the .ogg files in its folder and removes them', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetsound-sounds-'));
  try {
    for (const file of ['wow.ogg', 'airhorn.ogg', '.half.ogg.part', '.0f1e.ogg', 'notes.txt']) fs.writeFileSync(path.join(dir, file), 'x');
    const library = new SoundLibrary({ dir });
    assert.deepEqual(library.list(), ['airhorn', 'wow']);
    assert.equal(library.path('wow'), path.join(dir, 'wow.ogg'));
    assert.equal(library.path('notes'), null);
    assert.equal(library.remove('wow'), true);
    assert.equal(fs.existsSync(path.join(dir, 'wow.ogg')), false);
    assert.deepEqual(library.list(), ['airhorn']);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('an upload ffmpeg cannot read is refused and leaves nothing behind', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetsound-sounds-'));
  try {
    const library = new SoundLibrary({ dir, ffmpegPath: 'false' });
    await assert.rejects(library.add('junk', Buffer.from('not audio')), /not audio FleetSound can read/);
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.deepEqual(library.list(), []);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('uploads that arrive together cannot pass the 100-sound limit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-sounds-'));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ffmpeg = path.join(dir, 'ffmpeg'); // stands in for ffmpeg: writes its last argument, the output file
  fs.writeFileSync(ffmpeg, '#!/bin/sh\nfor last; do :; done\necho ogg > "$last"\n', { mode: 0o755 });
  const library = new SoundLibrary({ dir: path.join(dir, 'sounds'), ffmpegPath: ffmpeg });
  const results = await Promise.allSettled(Array.from({ length: 105 }, (_, i) => library.add(`sound ${i}`, Buffer.from('x'))));
  assert.equal(library.list().length, 100);
  const refused = results.filter((r) => r.status === 'rejected');
  assert.equal(refused.length, 5);
  assert.match(refused[0].reason.message, /soundboard is full/);
});
