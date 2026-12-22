import test from 'node:test';
import assert from 'node:assert/strict';

import { EventBus } from '../src/core/eventBus.js';
import { YtDlpAdapter } from '../src/adapters/ytDlpAdapter.js';
import { SpotifyAdapter } from '../src/adapters/spotifyAdapter.js';
import { AudioEngine } from '../src/core/audioEngine.js';
import { DiscordAdapter } from '../src/adapters/discordAdapter.js';
import { Profiles, songKey } from '../src/profiles.js';
import { SimSoundLibrary, Soundboard } from '../src/sounds.js';

function setup() {
  let clock = 1_000_000;
  const eventBus = new EventBus();
  const engine = new AudioEngine({ eventBus, ytDlp: new YtDlpAdapter(eventBus), spotify: new SpotifyAdapter(eventBus) });
  test.after(() => engine.destroy());
  const profiles = new Profiles({ eventBus });
  const played = [];
  const output = { playSound: (file) => played.push(file), stopSounds() {} };
  const soundboard = new Soundboard({ library: new SimSoundLibrary(), output, engine, eventBus, profiles, now: () => clock });
  eventBus.subscribe((event, payload) => event === 'arrived' && soundboard.playIntro(payload));
  const discord = new DiscordAdapter({ engine, eventBus, soundboard, profiles });
  return { engine, profiles, soundboard, discord, played, tick: (ms) => { clock += ms; } };
}

test('an intro plays when someone joins, not for who was already there, at most once a minute', () => {
  const { engine, soundboard, played, tick } = setup();
  soundboard.setIntro('Airhorn', 'Maya');
  engine.setVoiceListeners(['You (Admin)', 'Alex', 'Sam', 'Maya']);
  assert.deepEqual(played, ['sim:airhorn']);

  engine.setVoiceListeners(['You (Admin)', 'Alex', 'Sam']);
  engine.setVoiceListeners(['You (Admin)', 'Alex', 'Sam', 'Maya']);
  assert.equal(played.length, 1, 'back within a minute: no second intro');
  tick(60_000);
  engine.setVoiceListeners(['You (Admin)', 'Alex', 'Sam']);
  engine.setVoiceListeners(['You (Admin)', 'Alex', 'Sam', 'Maya']);
  assert.equal(played.length, 2);

  // FleetSound arriving in a channel is nobody's entrance.
  engine.leaveVoice();
  engine.joinVoice('#other');
  tick(60_000);
  engine.setVoiceListeners(['Maya']);
  assert.equal(played.length, 2);
});

test('an intro must be a sound, can be turned off, and goes when its sound goes', async () => {
  const { soundboard, profiles, discord } = setup();
  assert.throws(() => soundboard.setIntro('nope', 'Sam'), /no sound called/);
  assert.match((await discord.handleCommand('Sam', '/intro wow')).reply, /"wow" plays when you join/);
  assert.equal(profiles.intro('Sam'), 'wow');
  soundboard.remove('wow', 'Alex');
  assert.equal(profiles.intro('Sam'), null);
  await discord.handleCommand('Sam', '/intro rimshot');
  assert.match((await discord.handleCommand('Sam', '/intro off')).reply, /off/);
  assert.equal(profiles.intro('Sam'), null);
});

test('/like saves the song that plays, again removes it, and /favorites queues them', async () => {
  const { engine, profiles, discord } = setup();
  await engine.enqueue('lofi', 'Alex');
  assert.match((await discord.handleCommand('Sam', '/like')).reply, /Saved "Rain on the Window"/);
  assert.deepEqual(profiles.summary().Sam.liked, [songKey(engine.currentTrack)]);
  assert.match((await discord.handleCommand('Sam', '/like')).reply, /Removed/);
  await discord.handleCommand('Sam', '/like');

  engine.clearQueue();
  const res = await discord.handleCommand('Sam', '/favorites');
  assert.equal(res.ok, true);
  assert.equal(engine.queue.at(-1).title, 'Rain on the Window');
  assert.equal(engine.queue.at(-1).requestedBy, 'Sam');
  assert.equal((await discord.handleCommand('Alex', '/favorites')).ok, false);
});

test('profiles survive a restart and skip anything malformed', () => {
  const { profiles } = setup();
  profiles.toggleFavorite('Sam', { title: 'Song', artist: 'Band', duration: 200, sourceUrl: 'https://www.youtube.com/watch?v=abc' });
  profiles.setIntro('Sam', 'wow');
  const again = new Profiles({ eventBus: new EventBus() });
  again.restore(JSON.parse(JSON.stringify(profiles.persistent())));
  assert.deepEqual(again.summary(), profiles.summary());
  again.restore({ Bob: { intro: 5, favorites: [null, { title: 1 }] } });
  assert.deepEqual(again.summary().Bob, { intro: null, outro: null, liked: [] });
});

test('profiles follow the Discord id: a new nickname keeps them, an old one gets nothing', () => {
  const profiles = new Profiles({ eventBus: new EventBus() });
  const maya = { id: '111', name: 'Maya' };
  profiles.setIntro(maya, 'wow');
  assert.equal(profiles.intro({ id: '111', name: 'Maya the Great' }), 'wow');
  assert.equal(profiles.intro({ id: '222', name: 'Maya' }), null);

  // A nickname is free to choose: one that is someone's id opens nothing, and takes nothing away.
  const thief = { id: '222', name: '111' };
  assert.equal(profiles.intro(thief), null);
  assert.deepEqual(profiles.summary(thief), {});
  assert.deepEqual(profiles.favorites({ id: null, name: '111' }), []); // a sign-in without an id
  assert.equal(profiles.intro(maya), 'wow');
});

test('a newcomer is recognised by id, not by a nickname change', () => {
  const { engine, soundboard, played } = setup();
  soundboard.setIntro('wow', { id: '9', name: 'Robin' });
  engine.setVoiceListeners(['Alex'], ['1']);
  engine.setVoiceListeners(['Alex', 'Robin'], ['1', '9']);
  assert.deepEqual(played, ['sim:wow']);
  engine.setVoiceListeners(['Alexandra', 'Robin'], ['1', '9']); // Alex renamed: not a newcomer
  assert.equal(played.length, 1);
});
