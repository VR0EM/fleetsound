import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { Admins } from '../src/admins.js';
import { YtDlpLive } from '../src/adapters/ytDlpLive.js';
import { createApp } from '../src/app.js';
import { createAuth, sealSession } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { EventBus } from '../src/core/eventBus.js';
import { Gate } from '../src/core/gate.js';
import { SoundLibrary } from '../src/sounds.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetsound-leaks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function start(t, options) {
  const app = await createApp({ ...loadConfig({}), seedSamples: false }, options);
  t.after(() => app.close());
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  return { app, port, base: `http://127.0.0.1:${port}` };
}

test('a gate lets a few in, keeps a short line and refuses the rest, also after a failure', async () => {
  const gate = new Gate(2, 2, 'Busy.');
  let running = 0;
  let most = 0;
  const job = (fails) => async () => {
    most = Math.max(most, (running += 1));
    await wait(5);
    running -= 1;
    if (fails) throw new Error('failed');
  };
  const done = await Promise.allSettled([true, false, false, false, false].map((fails) => gate.run(job(fails))));
  assert.deepEqual(done.map((d) => d.reason?.message), ['failed', undefined, undefined, undefined, 'Busy.']);
  assert.equal(done[4].reason.statusCode, 429);
  await Promise.all([1, 2, 3, 4].map(() => gate.run(job()))); // every place came free again
  assert.equal(most, 2);
});

test('one person can not keep the others out: they have a share, and wait behind who has nothing running', async () => {
  const gate = new Gate(2, 10, 'Busy.', 4);
  const order = [];
  const job = (name) => async () => { order.push(name); await wait(5); };
  const eve = [1, 2, 3, 4, 5].map((n) => gate.run(job(`eve${n}`), 'Eve'));
  const sam = gate.run(job('sam'), 'Sam');
  const done = await Promise.allSettled([...eve, sam]);
  assert.deepEqual(done.map((d) => d.status === 'fulfilled'), [true, true, true, true, false, true]);
  assert.deepEqual(order, ['eve1', 'eve2', 'sam', 'eve3', 'eve4']);
});

test('thirty lookups at once are never more than three yt-dlps', async (t) => {
  const dir = tmpDir(t);
  const binary = path.join(dir, 'yt-dlp');
  // Notes how many of it run together.
  fs.writeFileSync(binary, `#!/bin/sh
mkdir "${dir}/run-$$"
ls -d "${dir}"/run-* | wc -l >> "${dir}/count"
sleep 0.1
rmdir "${dir}/run-$$"
echo '{"title":"x","duration":10,"webpage_url":"https://www.youtube.com/watch?v=aaaaaaaaaaa","entries":[]}'
`, { mode: 0o755 });
  const ytDlp = new YtDlpLive(new EventBus(), path.join(dir, 'none'), binary);
  const asks = Array.from({ length: 30 }, (_, i) => ytDlp.resolveQuery(`https://youtu.be/aaaaaaaaa${10 + i}`, `Person ${i % 10}`));
  const done = await Promise.allSettled(asks);
  const refused = done.filter((d) => d.status === 'rejected');
  assert.equal(refused.length, 7, '3 run and 20 wait');
  for (const { reason } of refused) assert.deepEqual([reason.statusCode, /busy/.test(reason.message)], [429, true]);
  const counts = fs.readFileSync(path.join(dir, 'count'), 'utf8').trim().split('\n').map(Number);
  assert.equal(counts.length, 23);
  assert.ok(Math.max(...counts) <= 3, String(counts));
});

test('a fourth upload at once is turned away before it is read, and a broken-off one frees its place', async (t) => {
  const { base, port } = await start(t);
  const upload = (name) => fetch(`${base}/api/sounds/upload?name=${name}`, { method: 'POST', headers: { 'Content-Type': 'audio/mpeg' }, body: 'x' });
  // Three that never finish sending.
  const slow = [1, 2, 3].map((i) => {
    const req = http.request({ port, host: '127.0.0.1', method: 'POST', path: `/api/sounds/upload?name=slow${i}`, headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': 1000 } });
    req.on('error', () => {});
    req.write('x');
    return req;
  });
  try {
    await wait(100);
    assert.equal((await upload('fourth')).status, 429);
    slow[0].destroy();
    await wait(100);
    assert.equal((await upload('fourth')).status, 200);
  } finally {
    slow.forEach((req) => req.destroy()); // or the server waits for them to close
  }
});

test('uploads that start together do not get past the limit of 100 sounds', async (t) => {
  const dir = tmpDir(t);
  const ffmpegPath = path.join(dir, 'ffmpeg');
  fs.writeFileSync(ffmpegPath, '#!/bin/sh\nfor a; do out="$a"; done\necho x > "$out"\n', { mode: 0o755 });
  const sounds = path.join(dir, 'sounds');
  fs.mkdirSync(sounds);
  for (let i = 0; i < 98; i += 1) fs.writeFileSync(path.join(sounds, `s${i}.ogg`), 'x');
  const library = new SoundLibrary({ dir: sounds, ffmpegPath });
  const done = await Promise.allSettled(['a', 'b', 'c', 'd', 'e'].map((name) => library.add(name, Buffer.from('x'))));
  assert.equal(done.filter((d) => d.status === 'fulfilled').length, 2);
  assert.equal(library.list().length, 100);
  assert.equal(await library.add('a', Buffer.from('y'), { replace: true }), 'a', 'replacing one still works');
});

test('an intro or goodbye does not tell who is in a hidden voice channel, nor does the log', async (t) => {
  const { app, base } = await start(t);
  app.engine.joinVoice('secret-room');
  for (const which of ['intro', 'outro']) app.soundboard.setIntro('airhorn', { id: '9', name: 'Insider' }, which);
  app.eventBus.logs.length = 0; // picking a sound is no secret
  /** How many entrances an open page is told of. */
  const told = async (sees) => {
    app.auth.seesVoice = () => sees;
    const controller = new AbortController();
    const res = await fetch(`${base}/api/events`, { signal: controller.signal });
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    app.eventBus.emit('arrived', { id: '9', name: 'Insider' });
    app.eventBus.emit('left', { id: '9', name: 'Insider' });
    app.eventBus.emit('tick', { id: 'last' });
    let text = '';
    while (!text.includes('event: tick')) text += (await reader.read()).value;
    controller.abort();
    return (text.match(/event: sound\n.*Insider/g) ?? []).length;
  };
  assert.equal(await told(false), 0);
  app.soundboard.now = () => Date.now() + 3600_000; // past the pause between two intros
  assert.equal(await told(true), 2, 'who sees the channel is told');
  app.engine.leaveVoice();
  app.engine.joinVoice('secret-room');
  assert.ok(app.eventBus.logs.some((l) => /intro played/.test(l.message)));
  assert.deepEqual(app.eventBus.logs.filter((l) => /secret-room|Insider/.test(l.message)), []);
});

test('someone removed from the server is out, a Discord hiccup puts nobody out', async () => {
  let now = 0;
  let asked = 0;
  let answer = async () => ({ id: '2', guild: { ownerId: 'o' }, roles: { cache: [] } });
  const fail = (code) => async () => { throw Object.assign(new Error('nope'), { code }); };
  const admins = new Admins({ role: '', now: () => now, fetchMember: () => { asked += 1; return answer(); } });
  assert.deepEqual(await Promise.all([admins.isMember('2'), admins.check('2'), admins.isMember('2')]), [true, true, true]);
  assert.equal(asked, 1, 'one question for a whole page');
  now = 60_000;
  answer = fail('ECONNRESET');
  assert.equal(await admins.isMember('2'), true);
  now = 70_000;
  answer = fail(10007);
  assert.equal(await admins.isMember('2'), false);
  now = 130_000;
  answer = fail('ECONNRESET');
  assert.equal(await admins.isMember('2'), false, 'nor does a hiccup let them back in');

  const auth = createAuth({ ...loadConfig({}), mode: 'production', discordClientSecret: 's', publicUrl: 'https://m.example' });
  const eve = { id: '2', name: 'Eve' };
  assert.equal(await auth.stillWelcome(eve), true, 'before the bot is ready');
  auth.useDiscord({ clientId: '1', isMember: (id) => admins.isMember(id) });
  assert.equal(await auth.stillWelcome(eve), false);
  assert.equal(await auth.stillWelcome({ name: null }), true, 'the access token');
});

test('a sign-in without an id, which can not be checked, has to sign in again', () => {
  const auth = createAuth({ ...loadConfig({}), mode: 'production', discordClientSecret: 's', publicUrl: 'https://m.example' });
  const key = createHash('sha256').update('fleetsound-session\0s').digest();
  const viewer = (user) => auth.viewer({ headers: { cookie: `fleetsound_session=${sealSession(user, key)}` } }, new URL('http://x/'));
  assert.equal(viewer({ id: '2', name: 'Eve' }).id, '2');
  assert.equal(viewer({ name: 'Eve' }), null);
});

test('an open page closes, and everything is refused, once its member is removed', { timeout: 10_000 }, async (t) => {
  const { app, base } = await start(t, { sseHeartbeatMs: 20 });
  const page = await fetch(`${base}/api/events`);
  app.auth.stillWelcome = async () => false;
  await page.text(); // ends, or this test never does
  for (const url of ['/api/state', '/api/listen', '/api/events']) assert.equal((await fetch(base + url)).status, 401, url);
  const add = await fetch(`${base}/api/queue/add`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"query":"x"}' });
  assert.equal(add.status, 401);
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
});
