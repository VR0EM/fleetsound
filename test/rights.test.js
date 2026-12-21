import test, { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Admins } from '../src/admins.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { SoundLibrary } from '../src/sounds.js';

const people = {
  maya: { id: '1', name: 'Maya', admin: true },
  sam: { id: '2', name: 'Sam', admin: false },
  alex: { id: '3', name: 'Alex', admin: false },
};

/** The app with Maya, Sam and Alex signed in: the "x-as" header says who asks. */
async function start() {
  const config = { ...loadConfig({}), seedSamples: false };
  const app = await createApp(config, { sseHeartbeatMs: 40 });
  config.mode = 'production'; // from here on: people are who they signed in as
  const admins = new Set(['1']);
  app.auth.viewer = (req) => {
    const { id, name } = people[req.headers['x-as']];
    return { id, name };
  };
  app.auth.isAdmin = async (viewer) => admins.has(viewer.id);
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (as, url, body = {}) =>
    fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-as': as }, body: JSON.stringify(body) });
  /** An open Web UI: collects its events. */
  const open = async (as) => {
    const controller = new AbortController();
    const res = await fetch(`${base}/api/events`, { headers: { 'x-as': as }, signal: controller.signal });
    const events = [];
    (async () => {
      let text = '';
      for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
        text += chunk;
        const parts = text.split('\n\n');
        text = parts.pop();
        for (const part of parts) {
          const [, event, data] = /^event: (\w+)\ndata: (.*)$/s.exec(part) ?? [];
          if (event) events.push([event, JSON.parse(data)]);
        }
      }
    })().catch(() => {});
    const all = (event) => events.filter(([e]) => e === event).map(([, data]) => data);
    const until = async (check) => {
      for (let i = 0; i < 100 && !check(); i += 1) await new Promise((r) => setTimeout(r, 10));
      assert.ok(check(), 'arrived in time');
    };
    return { all, until, close: () => controller.abort() };
  };
  return { app, admins, base, post, open };
}

describe('rights in the Web UI', () => {
  let ctx;
  before(async () => { ctx = await start(); });
  after(() => ctx.app.close());

  it('keeps stopping, volumes and clearing the queue for admins', async () => {
    const calls = [
      ['/api/player/control', { action: 'stop' }],
      ['/api/player/control', { action: 'volume', value: 60 }],
      ['/api/sounds/volume', { value: 60 }],
      ['/api/queue/clear', {}],
    ];
    for (const [url, body] of calls) {
      assert.equal((await ctx.post('sam', url, body)).status, 403, `${url} ${body.action ?? ''}`);
      assert.equal((await ctx.post('maya', url, body)).status, 200, `${url} ${body.action ?? ''}`);
    }
    for (const action of ['toggle', 'next', 'shuffle']) {
      assert.equal((await ctx.post('sam', '/api/player/control', { action })).status, 200, action);
    }
  });

  it('lets people remove their own songs, and admins any', async () => {
    const { engine } = ctx.app;
    for (const query of ['now playing', 'one', 'two', 'three']) await ctx.post('sam', '/api/queue/add', { query });
    const [one, two, three] = engine.queue;
    assert.equal((await ctx.post('alex', '/api/queue/remove', { id: one.id })).status, 403);
    assert.equal(engine.queue.length, 3);
    assert.equal((await ctx.post('sam', '/api/queue/remove', { id: one.id })).status, 200);
    people.sam.name = 'Samantha'; // a new nickname: still their song
    people.alex.name = 'Sam'; // and nobody else's by taking the old one
    assert.equal((await ctx.post('alex', '/api/queue/remove', { id: two.id })).status, 403);
    assert.equal((await ctx.post('sam', '/api/queue/remove', { id: two.id })).status, 200);
    people.sam.name = 'Sam';
    people.alex.name = 'Alex';
    assert.equal((await ctx.post('maya', '/api/queue/remove', { id: three.id })).status, 200);
    assert.equal(engine.queue.length, 0);
  });

  it('replaces an existing sound for admins only', async () => {
    const upload = (as, name) =>
      fetch(`${ctx.base}/api/sounds/upload?name=${name}`, { method: 'POST', headers: { 'Content-Type': 'audio/mpeg', 'x-as': as }, body: 'x' });
    assert.equal((await upload('sam', 'AIRHORN')).status, 403);
    assert.equal((await upload('sam', 'brand new')).status, 200);
    assert.equal((await upload('maya', 'airhorn')).status, 200);
  });

  it('shows everyone only their own favourites and intro', async () => {
    const sam = await ctx.open('sam');
    const alex = await ctx.open('alex');
    await ctx.post('sam', '/api/profile/intro', { sound: 'wow' });
    await sam.until(() => sam.all('profiles').at(-1)?.['2']?.intro === 'wow');
    await alex.until(() => alex.all('profiles').length);
    assert.deepEqual(alex.all('profiles').at(-1), {});
    const state = await fetch(`${ctx.base}/api/state`, { headers: { 'x-as': 'alex' } }).then((r) => r.json());
    assert.deepEqual(state.profiles, {});
    sam.close();
    alex.close();
  });

  it('lists, queues and removes someone\'s own favourites, one at a time', async () => {
    const { engine } = ctx.app;
    const mine = (as, query = '') => fetch(`${ctx.base}/api/favorites${query}`, { headers: { 'x-as': as } }).then((r) => r.json());
    await ctx.post('maya', '/api/player/control', { action: 'stop' });
    await ctx.post('maya', '/api/queue/clear');
    await ctx.post('sam', '/api/queue/add', { query: 'lofi' });
    await ctx.post('sam', '/api/profile/like');
    await ctx.post('sam', '/api/queue/add', { query: 'ambient' });
    await ctx.post('sam', '/api/player/control', { action: 'next' });
    await ctx.post('sam', '/api/profile/like');
    const { items } = await mine('sam');
    assert.equal(items.length, 2);
    assert.equal(items[0].title, engine.currentTrack.title, 'newest first');
    assert.deepEqual((await mine('alex', '?user=Sam')).items, [], 'nobody else\'s, whatever the address says');

    const [, older] = items;
    assert.equal((await ctx.post('alex', '/api/profile/favorites', { key: older.key })).status, 400);
    assert.equal((await ctx.post('alex', '/api/profile/unlike', { key: older.key, user: 'Sam' })).status, 400);
    assert.equal((await ctx.post('sam', '/api/profile/favorites', { key: older.key })).status, 200);
    assert.deepEqual(engine.queue.map((t) => [t.title, t.requestedBy]), [[older.title, 'Sam']]);
    assert.equal((await ctx.post('sam', '/api/profile/unlike', { key: older.key })).status, 200);
    assert.deepEqual((await mine('sam')).items, [items[0]]);
    assert.equal((await ctx.post('sam', '/api/profile/unlike', { key: older.key })).status, 400, 'not liked again by asking twice');
  });

  it('keeps the engine log for admins, and follows a changed role while the page is open', async () => {
    const sam = await ctx.open('sam');
    const maya = await ctx.open('maya');
    ctx.app.eventBus.log('test', 'for admins');
    await maya.until(() => maya.all('log').some((l) => l.message === 'for admins'));
    assert.deepEqual(sam.all('log'), []);
    assert.deepEqual(sam.all('snapshot')[0].logs, []);
    ctx.admins.add('2');
    await sam.until(() => sam.all('snapshot').at(-1).viewer.admin === true);
    assert.ok(sam.all('snapshot').at(-1).logs.length);
    ctx.admins.delete('2');
    await sam.until(() => sam.all('snapshot').at(-1).viewer.admin === false);
    sam.close();
    maya.close();
  });

  it('applies the same rules to Discord commands', async () => {
    const { discord, engine } = ctx.app;
    const as = (who, command) => discord.handleCommand(people[who].name, command, people[who].id, people[who].admin);
    for (const command of ['/stop', '/clear', '/STOP', '/leave', '/volume 10']) {
      const res = await as('sam', command);
      assert.equal(res.ok, false, command);
      assert.match(res.reply, /admins/, command);
    }
    assert.equal((await as('sam', '/volume')).ok, true, 'showing the volume is fine');
    await as('maya', '/stop');
    await as('maya', '/clear');
    for (const query of ['now', 'a', 'b']) await as('sam', `/play ${query}`);
    assert.equal((await as('alex', '/remove 1')).ok, false);
    assert.equal((await as('sam', '/remove 1')).ok, true);
    assert.equal((await as('maya', '/remove 1')).ok, true);
    assert.equal(engine.queue.length, 0);
    assert.equal((await discord.handleCommand('Nobody', '/stop')).ok, false, 'not an admin unless said so');
  });
});

test('two uploads of one name at once: the second does not replace the first', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetsound-rights-'));
  try {
    // Stands in for ffmpeg: copies its input to its output.
    const ffmpegPath = path.join(dir, 'ffmpeg');
    fs.writeFileSync(ffmpegPath, '#!/bin/sh\nfor a; do [ "$p" = "-i" ] && in="$a"; p="$a"; out="$a"; done\ncp "$in" "$out"\n', { mode: 0o755 });
    const library = new SoundLibrary({ dir: path.join(dir, 'sounds'), ffmpegPath });
    const [first, second] = await Promise.allSettled([library.add('wow', Buffer.from('first')), library.add('wow', Buffer.from('second'))]);
    assert.equal(first.status, 'fulfilled');
    assert.match(second.reason.message, /already is a sound/);
    assert.equal(fs.readFileSync(library.path('wow'), 'utf8'), 'first');
    await library.add('wow', Buffer.from('admin'), { replace: true });
    assert.equal(fs.readFileSync(library.path('wow'), 'utf8'), 'admin');
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('a Discord hiccup does not take an admin\'s rights away, leaving the server does', async () => {
  let now = 0;
  let answer;
  let asked = 0;
  const admins = new Admins({ role: 'DJ', now: () => now, fetchMember: async () => { asked += 1; return answer(); } });
  const member = (id, ...roles) => ({ id, guild: { ownerId: 'owner' }, roles: { cache: roles.map((name) => ({ id: `r-${name}`, name })) } });
  const fail = (code) => () => { throw Object.assign(new Error('nope'), { code }); };

  assert.equal(admins.has(member('1', 'dj')), true, 'by name, whatever its case');
  assert.equal(admins.has(member('1', 'Other')), false);
  assert.equal(admins.has(member('owner')), true);
  assert.equal(admins.has(null), false);
  assert.equal(new Admins({ role: '' }).has(member('1')), true, 'no role set: everyone');

  answer = () => member('1', 'DJ');
  assert.equal(await admins.check('1'), true);
  assert.equal(await admins.check('1'), true);
  assert.equal(asked, 1, 'asked once a minute');
  now = 60_000;
  answer = fail('ECONNRESET');
  assert.equal(await admins.check('1'), true, 'the last answer stands');
  assert.equal(await admins.check('2'), false, 'but nobody becomes an admin by it');
  now = 70_000; // asked again soon
  answer = () => member('1');
  assert.equal(await admins.check('1'), false, 'the role was taken away');
  now = 140_000;
  answer = () => member('1', 'DJ');
  assert.equal(await admins.check('1'), true);
  now = 210_000;
  answer = fail(10007);
  assert.equal(await admins.check('1'), false, 'left the server');
});
