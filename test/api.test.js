import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { loadConfig } from '../src/config.js';
import { createApp, VERSION } from '../src/app.js';

async function start(env = {}) {
  const app = await createApp({ ...loadConfig(env), seedSamples: false });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (path, body, headers = {}) =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  return { app, base, post };
}

describe('HTTP API', () => {
  let ctx;
  before(async () => { ctx = await start(); });
  after(() => ctx.app.close());

  it('serves health and the UI', async () => {
    const health = await fetch(`${ctx.base}/api/health`).then((r) => r.json());
    assert.equal(health.status, 'ok');
    assert.equal((await fetch(`${ctx.base}/api/health`, { method: 'HEAD' })).status, 200);
    const page = await fetch(`${ctx.base}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
  });

  it('adds to the queue and drives the player', async () => {
    const add = await ctx.post('/api/queue/add', { query: 'lofi', user: 'Maya' }).then((r) => r.json());
    assert.equal(add.ok, true);
    assert.equal(add.added[0].requestedBy, 'Maya');

    const vol = await ctx.post('/api/player/control', { action: 'volume', value: 40 }).then((r) => r.json());
    assert.equal(vol.volume, 40);

    const cmd = await ctx.post('/api/discord/command', { user: 'Sam', command: '/pause' }).then((r) => r.json());
    assert.equal(cmd.reply, 'Paused by Sam.');

    assert.equal((await ctx.post('/api/queue/clear', {}).then((r) => r.json())).ok, true);
    assert.deepEqual((await fetch(`${ctx.base}/api/state`).then((r) => r.json())).engine.queue, []);
  });

  it('answers bad input with 400 and a clear message', async () => {
    const cases = [
      ['/api/queue/add', 'null'],
      ['/api/queue/add', '{"query":""}'],
      ['/api/queue/add', '{"query":"lofi","user":123}'],
      ['/api/queue/add', '{not json'],
      ['/api/queue/move', '{"id":"x","to":"top"}'],
      ['/api/settings/autoplay', '{"on":"yes"}'],
      ['/api/player/control', '{"action":"volume","value":"loud"}'],
      ['/api/player/control', '{"action":"explode"}'],
      ['/api/settings/cookies', '{"status":"stolen"}'],
      ['/api/voice/listeners', '{"listeners":"everyone"}'],
      ['/api/voice/connection', '{"connected":"yes"}'],
    ];
    for (const [path, body] of cases) {
      const res = await ctx.post(path, body);
      assert.equal(res.status, 400, `${path} ${body}`);
      assert.equal((await res.json()).ok, false);
    }
  });

  it('rejects non-JSON posts, so cross-site forms cannot drive the API', async () => {
    const res = await ctx.post('/api/player/control', '{"action":"stop"}', { 'Content-Type': 'text/plain' });
    assert.equal(res.status, 415);
  });

  it('never leaks paths and 404s on directories, traversal and unknown endpoints', async () => {
    for (const path of ['/fonts/', '/%2e%2e/package.json', '/missing.css']) {
      const res = await fetch(ctx.base + path);
      assert.equal(res.status, 404, path);
      assert.doesNotMatch(await res.text(), /\/Users|\/app|public/);
    }
    assert.equal((await ctx.post('/api/nope', {})).status, 404);
  });

  it('runs the soundboard: upload, play, remove', async () => {
    const upload = (name, body, type = 'audio/mpeg') =>
      fetch(`${ctx.base}/api/sounds/upload?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'Content-Type': type }, body });
    assert.equal((await upload('bruh', 'x', 'text/plain')).status, 415, 'a cross-site form cannot upload');
    assert.equal((await upload('bruh', Buffer.alloc(5 * 1024 * 1024 + 1))).status, 413);
    assert.equal((await upload('../bruh', 'x', 'application/ogg')).status, 400, 'an .ogg by its other name gets as far as its own name');
    assert.deepEqual(await upload('Bruh', 'x').then((r) => r.json()), { ok: true, name: 'bruh' });

    await ctx.post('/api/voice/connection', { connected: true });
    assert.equal((await ctx.post('/api/sounds/play', { name: 'bruh' }).then((r) => r.json())).ok, true);
    assert.equal((await ctx.post('/api/sounds/play', { name: 'nope' })).status, 400);
    assert.equal((await ctx.post('/api/sounds/remove', { name: 'bruh' }).then((r) => r.json())).ok, true);
    const state = await fetch(`${ctx.base}/api/state`).then((r) => r.json());
    assert.ok(!state.sounds.some((s) => s.name === 'bruh'));
  });

  it('keeps files out of shared caches, and answers an unchanged file with 304', async () => {
    const first = await fetch(`${ctx.base}/app.js`);
    assert.equal(first.headers.get('cache-control'), 'private, no-cache', 'a CDN must not serve an old app.js after an update');
    const etag = first.headers.get('etag');
    assert.ok(etag);
    const again = await fetch(`${ctx.base}/app.js`, { headers: { 'If-None-Match': etag } });
    assert.equal(again.status, 304);
    assert.equal((await fetch(`${ctx.base}/api/state`)).headers.get('cache-control'), 'private, no-store');
  });

  it('asks for its script and styles by version, so no browser keeps old ones after an update', async () => {
    const page = await fetch(`${ctx.base}/`).then((r) => r.text());
    const { version } = await fetch(`${ctx.base}/api/health`).then((r) => r.json());
    // Every part it loads, too: one kept from before the update would not fit the rest.
    const parts = [...(await fetch(`${ctx.base}/app.js`).then((r) => r.text())).matchAll(/^import .* from '\.([^']+)'/gm)].map((m) => m[1]);
    assert.ok(parts.length >= 6);
    for (const part of parts) {
      assert.ok(part.endsWith(`.js?v=${VERSION}`), part);
      const res = await fetch(ctx.base + part);
      assert.equal(res.status, 200, part);
      for (const [, inner] of (await res.text()).matchAll(/^import .* from '\.([^']+)'/gm)) assert.ok(parts.includes(inner), `${part}: one common.js for all`);
    }
    for (const file of ['/app.js', '/styles.css']) {
      assert.ok(page.includes(`"${file}?v=${version}"`), file);
      assert.equal((await fetch(`${ctx.base}${file}?v=${version}`)).status, 200);
    }
  });

  it('answers HEAD for files with headers only', async () => {
    const res = await fetch(`${ctx.base}/app.js`, { method: 'HEAD' });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /javascript/);
    assert.equal((await res.arrayBuffer()).byteLength, 0);
  });

  it('signs out only when asked from FleetSound itself', async () => {
    const crossSite = await fetch(`${ctx.base}/auth/logout`, { headers: { 'Sec-Fetch-Site': 'cross-site' }, redirect: 'manual' });
    assert.equal(crossSite.status, 303);
    assert.equal(crossSite.headers.get('set-cookie'), null);
    const own = await fetch(`${ctx.base}/auth/logout`, { headers: { 'Sec-Fetch-Site': 'same-origin' } });
    assert.match(own.headers.get('set-cookie'), /Max-Age=0/);
    assert.match(own.headers.get('content-security-policy'), /default-src 'none'/);
  });

  it('keeps settings and removing sounds for admins, on the server too', async () => {
    const isAdmin = ctx.app.auth.isAdmin;
    ctx.app.auth.isAdmin = async () => false;
    try {
      for (const [path, body] of [
        ['/api/settings/feature', { name: 'notes', on: false }],
        ['/api/sounds/remove', { name: 'wow' }],
      ]) {
        const res = await ctx.post(path, body);
        assert.equal(res.status, 403, path);
      }
      // Everyone still plays music and sounds.
      assert.equal((await ctx.post('/api/settings/autoplay', { on: false })).status, 200);
      const state = await fetch(`${ctx.base}/api/state`).then((r) => r.json());
      assert.equal(state.viewer.admin, false);
    } finally {
      ctx.app.auth.isAdmin = isAdmin;
    }
    assert.equal((await ctx.post('/api/settings/feature', { name: 'notes', on: true })).status, 200);
  });

  it('streams a snapshot over SSE', async () => {
    const controller = new AbortController();
    const res = await fetch(`${ctx.base}/api/events`, { signal: controller.signal });
    const reader = res.body.getReader();
    const { value } = await reader.read();
    assert.match(new TextDecoder().decode(value), /^event: snapshot\n/);
    controller.abort();
  });
});

describe('HTTP API with ACCESS_TOKEN', () => {
  let ctx;
  before(async () => { ctx = await start({ ACCESS_TOKEN: 's3cret' }); });
  after(() => ctx.app.close());

  it('keeps health open but locks everything else', async () => {
    assert.equal((await fetch(`${ctx.base}/api/health`)).status, 200);
    assert.equal((await fetch(`${ctx.base}/`)).status, 401);
    assert.equal((await ctx.post('/api/queue/add', { query: 'lofi' })).status, 401);
    assert.equal((await fetch(`${ctx.base}/?token=wrong`)).status, 401);
  });

  it('exchanges a valid ?token= for a cookie and accepts Bearer tokens', async () => {
    const login = await fetch(`${ctx.base}/?token=s3cret`, { redirect: 'manual' });
    assert.equal(login.status, 303);
    assert.equal(login.headers.get('location'), '/');
    const cookie = login.headers.get('set-cookie').split(';')[0];
    assert.match(login.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);

    assert.equal((await fetch(`${ctx.base}/`, { headers: { cookie } })).status, 200);
    const bearer = await ctx.post('/api/queue/add', { query: 'lofi' }, { Authorization: 'Bearer s3cret' });
    assert.equal(bearer.status, 200);
  });
});
