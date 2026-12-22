import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { createAuth, openSession, sealSession } from '../src/auth.js';
import { configProblems, loadConfig } from '../src/config.js';

describe('sessions', () => {
  const key = Buffer.alloc(32, 7);

  it('round-trip, and refuse forged or expired cookies', () => {
    const value = sealSession({ name: 'Maya', avatar: null }, key, 1000);
    assert.equal(openSession(value, key, 2000).name, 'Maya');
    assert.equal(openSession(value, Buffer.alloc(32, 8), 2000), null);
    const [data, mac] = value.split('.');
    const forged = Buffer.from(JSON.stringify({ name: 'Admin', exp: 9e15 })).toString('base64url');
    assert.equal(openSession(`${forged}.${mac}`, key, 2000), null);
    assert.equal(openSession(`${data}.`, key, 2000), null);
    assert.equal(openSession('garbage', key), null);
    assert.equal(openSession(value, key, 1000 + 8 * 86400 * 1000), null);
  });

  it('needs both sign-in settings, and a bare address', () => {
    const base = { FLEETSOUND_MODE: 'production', DISCORD_BOT_TOKEN: 'x', DISCORD_GUILD_ID: '123456789012345678' };
    assert.deepEqual(configProblems(loadConfig(base)), []);
    assert.equal(configProblems(loadConfig({ ...base, DISCORD_CLIENT_SECRET: 's' })).length, 1);
    assert.equal(configProblems(loadConfig({ ...base, DISCORD_CLIENT_SECRET: 's', PUBLIC_URL: 'music.example.com' })).length, 1);
    assert.deepEqual(configProblems(loadConfig({ ...base, DISCORD_CLIENT_SECRET: 's', PUBLIC_URL: 'https://music.example.com/' })), []);
  });
});

describe('Discord sign-in', () => {
  let server, base, auth;
  const realFetch = globalThis.fetch;
  const members = { 111: { id: '111', name: 'Maya', avatar: 'https://cdn.discordapp.com/a.png' } };
  let discordUser = '111';

  before(async () => {
    auth = createAuth({ mode: 'production', discordClientSecret: 'secret', publicUrl: 'http://music.test', accessToken: 'tok' });
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      if (await auth.handle(req, res, url)) return;
      const viewer = auth.viewer(req, url);
      if (!viewer) return auth.refuse(res, url.pathname);
      res.end(JSON.stringify(viewer));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
    // Discord's side of the exchange; the test's own requests go through untouched.
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith('https://discord.com/api/v10/oauth2/token')) {
        const body = new URLSearchParams(init.body);
        assert.equal(body.get('client_secret'), 'secret');
        assert.equal(body.get('redirect_uri'), 'http://music.test/auth/callback');
        return Response.json({ access_token: body.get('code') === 'good' ? 'at' : null });
      }
      if (String(url).startsWith('https://discord.com/api/v10/users/@me')) return Response.json({ id: discordUser });
      return realFetch(url, init);
    };
  });

  after(() => {
    globalThis.fetch = realFetch;
    server.close();
  });

  const get = (path, cookie) => fetch(base + path, { redirect: 'manual', headers: cookie ? { cookie } : {} });
  const cookieOf = (res, name) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`)).split(';')[0];

  it('sends the UI to sign in and refuses the API', async () => {
    const page = await get('/');
    assert.equal(page.status, 302);
    assert.equal(page.headers.get('location'), '/auth/login');
    assert.equal((await get('/api/state')).status, 401);
  });

  it('waits for the bot before signing anyone in', async () => {
    assert.equal((await get('/auth/login')).status, 503);
  });

  it('signs in a member under their server nickname', async () => {
    auth.useDiscord({ clientId: '42', member: async (id) => members[id] ?? null });
    const login = await get('/auth/login');
    assert.equal(login.status, 302);
    const target = new URL(login.headers.get('location'));
    assert.equal(target.origin, 'https://discord.com');
    assert.equal(target.searchParams.get('client_id'), '42');
    assert.equal(target.searchParams.get('scope'), 'identify');
    const stateCookie = cookieOf(login, 'fleetsound_oauth');
    const state = target.searchParams.get('state');

    assert.equal((await get(`/auth/callback?code=good&state=forged`, stateCookie)).status, 400);
    assert.equal((await get(`/auth/callback?code=good&state=${state}`)).status, 400);

    const back = await get(`/auth/callback?code=good&state=${state}`, stateCookie);
    assert.equal(back.status, 302);
    assert.equal(back.headers.get('location'), '/');
    const session = cookieOf(back, 'fleetsound_session');
    assert.match(back.headers.getSetCookie().join(), /HttpOnly; SameSite=Lax/);

    const me = await get('/api/state', session).then((r) => r.json());
    assert.deepEqual(me, members[111]);

    const out = await get('/auth/logout', session);
    assert.match(cookieOf(out, 'fleetsound_session'), /^fleetsound_session=$/);
  });

  it('turns away someone outside the server', async () => {
    discordUser = '999';
    const login = await get('/auth/login');
    const state = new URL(login.headers.get('location')).searchParams.get('state');
    const back = await get(`/auth/callback?code=good&state=${state}`, cookieOf(login, 'fleetsound_oauth'));
    assert.equal(back.status, 403);
    assert.equal(back.headers.getSetCookie().some((c) => c.startsWith('fleetsound_session=')), false);
  });

  it('still takes the access token, for scripts', async () => {
    const res = await fetch(`${base}/api/state`, { headers: { Authorization: 'Bearer tok' } });
    assert.deepEqual(await res.json(), { name: null });
  });
});

describe('Admins (ADMIN_ROLE)', () => {
  const discordConfig = (adminRole = '') => ({ mode: 'production', discordClientSecret: 's', publicUrl: 'https://music.example.com', adminRole });

  it('lets everyone change settings while no role is set, and the owner\'s token always', async () => {
    const auth = createAuth(discordConfig());
    assert.equal(await auth.isAdmin({ id: '1', name: 'Maya' }), true);
    const strict = createAuth(discordConfig('DJ'));
    assert.equal(await strict.isAdmin({ name: null }), true, 'the access token is the owner');
    assert.equal(await strict.isAdmin(null), false);
  });

  it('asks Discord who may see the voice channel; the owner\'s token always may', async () => {
    const auth = createAuth(discordConfig());
    await auth.meet({ id: '1', name: 'Maya' }); // before the bot is ready: nothing to ask
    assert.equal(auth.seesVoice({ id: '1', name: 'Maya' }), true, 'in no channel yet');
    auth.useDiscord({ clientId: '42', member: async () => null, meet: async () => { throw new Error('Unknown member'); }, sees: (id) => id === '1' });
    await auth.meet({ id: '2', name: 'Sam' });
    assert.equal(auth.seesVoice({ id: '1', name: 'Maya' }), true);
    assert.equal(auth.seesVoice({ id: '2', name: 'Sam' }), false);
    assert.equal(auth.seesVoice({ name: null }), true);
  });

  it('asks Discord about the role, and refuses what it can\'t check', async () => {
    const auth = createAuth(discordConfig('DJ'));
    assert.equal(await auth.isAdmin({ id: '1', name: 'Maya' }), false, 'before the bot is ready');
    auth.useDiscord({ clientId: '42', member: async () => null, isAdmin: async (id) => id === '1' });
    assert.equal(await auth.isAdmin({ id: '1', name: 'Maya' }), true);
    assert.equal(await auth.isAdmin({ id: '2', name: 'Sam' }), false);
    assert.equal(await auth.isAdmin({ id: null, name: 'Old Session' }), false, 'a sign-in without an id');
    auth.useDiscord({ clientId: '42', member: async () => null, isAdmin: async () => { throw new Error('Discord down'); } });
    assert.equal(await auth.isAdmin({ id: '1', name: 'Maya' }), false);
  });
});

