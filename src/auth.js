import crypto from 'node:crypto';

/**
 * Who may use the Web UI and API. One of three modes, chosen by the configuration:
 *  - discord: "Sign in with Discord"; only members of the bot's server get in, and what
 *    they do is shown under their server nickname. Needs DISCORD_CLIENT_SECRET and PUBLIC_URL.
 *  - token:   a shared ACCESS_TOKEN (also accepted next to a Discord login, for scripts).
 *  - open:    no check at all, for a private machine.
 * A session is a signed cookie, so nothing is stored on the server.
 */

const SESSION_COOKIE = 'fleetsound_session';
const STATE_COOKIE = 'fleetsound_oauth';
const TOKEN_COOKIE = 'fleetsound_token';
// Signing in again is a quick redirect, since Discord remembers the consent. Who is removed
// from the server is out within a minute or so, however long is left (see stillWelcome).
const SESSION_SECONDS = 7 * 86400;
const DISCORD = 'https://discord.com';

export function sameSecret(a, b) {
  const hash = (s) => crypto.createHash('sha256').update(String(s)).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
}

export function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key !== name) continue;
    try {
      return decodeURIComponent(rest.join('='));
    } catch {
      return null; // a mangled cookie is simply no cookie
    }
  }
  return null;
}

const mac = (data, key) => crypto.createHmac('sha256', key).update(data).digest('base64url');

/** A tamper-proof cookie value holding `user` until it expires. */
export function sealSession(user, key, now = Date.now()) {
  const data = Buffer.from(JSON.stringify({ ...user, exp: now + SESSION_SECONDS * 1000 })).toString('base64url');
  return `${data}.${mac(data, key)}`;
}

/** The user in a cookie made by sealSession, or null if it is forged, mangled or expired. */
export function openSession(value, key, now = Date.now()) {
  const [data, signature] = String(value ?? '').split('.');
  if (!data || !signature || !sameSecret(signature, mac(data, key))) return null;
  try {
    const session = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    return session.exp > now ? session : null;
  } catch {
    return null;
  }
}

/** A small self-contained page for the sign-in steps (the UI's own files need a login). */
function page(res, status, message, { retry = true } = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    // The same defence in depth as the app: nothing loads from elsewhere, nothing frames it.
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(`<!DOCTYPE html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>FleetSound</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 system-ui,sans-serif;background:#14171c;color:#f0f2f5}main{text-align:center;padding:24px}h1{font-size:18px;font-weight:600;margin:0 0 8px}p{margin:0 0 20px;color:#8c95a3}a{color:inherit}</style>
<main><h1>FleetSound</h1><p>${message}</p>${retry ? '<a href="/auth/login">Sign in with Discord</a>' : ''}</main></html>`);
}

async function discordJson(path, init) {
  const res = await fetch(`${DISCORD}/api/v10${path}`, { ...init, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Discord answered ${res.status} for ${path}`);
  return res.json();
}

export function createAuth(config) {
  const discord = Boolean(config.mode === 'production' && config.discordClientSecret && config.publicUrl);
  const key = discord && crypto.createHash('sha256').update(`fleetsound-session\0${config.discordClientSecret}`).digest();
  const redirectUri = discord && new URL('/auth/callback', config.publicUrl).href;
  let bot = null; // { clientId, member(userId) }, once the Discord gateway is ready

  // Lax, not Strict: the session must survive the redirect back from discord.com.
  // Cross-site writes stay blocked, as the API only takes JSON.
  function cookie(req, name, value, maxAge, sameSite = 'Lax') {
    const secure = /^https:/i.test(config.publicUrl ?? '') || req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
    return `${name}=${encodeURIComponent(value)}; HttpOnly; SameSite=${sameSite}; Path=/; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  }

  function tokenGiven(req, url) {
    if (!config.accessToken) return false;
    const header = String(req.headers.authorization || '');
    const given = header.startsWith('Bearer ') ? header.slice(7) : url.searchParams.get('token') ?? readCookie(req, TOKEN_COOKIE);
    return given !== null && sameSecret(given, config.accessToken);
  }

  async function callback(req, res, url) {
    const expected = readCookie(req, STATE_COOKIE);
    const state = url.searchParams.get('state');
    res.setHeader('Set-Cookie', cookie(req, STATE_COOKIE, '', 0));
    if (url.searchParams.has('error')) return page(res, 403, 'Sign-in was cancelled.');
    if (!state || !expected || !sameSecret(state, expected)) return page(res, 400, 'This sign-in link has expired.');
    if (!bot) return page(res, 503, 'FleetSound is still connecting to Discord. Try again in a moment.');

    let member;
    try {
      const token = await discordJson('/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: url.searchParams.get('code') ?? '',
          redirect_uri: redirectUri,
          client_id: bot.clientId,
          client_secret: config.discordClientSecret,
        }),
      });
      const me = await discordJson('/users/@me', { headers: { Authorization: `Bearer ${token.access_token}` } });
      member = await bot.member(me.id);
    } catch (err) {
      console.error(`Discord sign-in failed: ${err.message}`);
      return page(res, 502, 'Discord did not complete the sign-in.');
    }
    if (!member) return page(res, 403, 'Only members of the server FleetSound plays in can use it.', { retry: false });

    res.writeHead(302, {
      'Set-Cookie': [cookie(req, STATE_COOKIE, '', 0), cookie(req, SESSION_COOKIE, sealSession(member, key), SESSION_SECONDS)],
      Location: '/',
    });
    res.end();
  }

  return {
    mode: discord ? 'discord' : config.accessToken ? 'token' : 'open',

    /** Called by the Discord gateway once it knows the application and the server. */
    useDiscord(gateway) {
      bot = gateway;
    },

    /**
     * Whether `viewer` may change settings, Spotify and the soundboard's sounds: the
     * access token and open access always may (that is the owner), a Discord member when
     * ADMIN_ROLE is unset or they have that role.
     */
    async isAdmin(viewer) {
      if (!viewer) return false;
      if (viewer.name === null || !config.adminRole) return true;
      if (!viewer.id || !bot?.isAdmin) return false;
      return bot.isAdmin(viewer.id).catch(() => false);
    },

    /** Whether `viewer` is still in the server; Discord is asked at most once a minute per person. */
    async stillWelcome(viewer) {
      if (!viewer.id || !bot?.isMember) return true;
      return bot.isMember(viewer.id).catch(() => true);
    },

    /** Before the first seesVoice() of someone who just opened the Web UI. */
    async meet(viewer) {
      if (viewer.id) await bot?.meet?.(viewer.id).catch(() => {}); // unknown: they see what everyone does
    },

    /** Whether `viewer` may know which voice channel FleetSound is in and who is there, as in Discord itself. */
    seesVoice(viewer) {
      return viewer.name === null || !bot?.sees || bot.sees(viewer.id);
    },

    /** Who is asking: { name, avatar } for a Discord member, { name: null } for a token or open access, else null. */
    viewer(req, url) {
      if (discord) {
        const session = openSession(readCookie(req, SESSION_COOKIE), key);
        // One from before ids were kept can't be checked with Discord: they sign in again.
        if (session?.id) return { id: session.id, name: session.name, avatar: session.avatar };
      }
      if (tokenGiven(req, url)) return { name: null };
      return discord || config.accessToken ? null : { name: null };
    },

    /** Serves the /auth/* routes and the ?token= exchange; returns whether it answered. */
    async handle(req, res, url) {
      const { pathname } = url;
      if (discord && req.method === 'GET' && pathname === '/auth/login') {
        if (!bot) {
          page(res, 503, 'FleetSound is still connecting to Discord. Try again in a moment.');
          return true;
        }
        const state = crypto.randomBytes(16).toString('base64url');
        const authorize = new URL('/oauth2/authorize', DISCORD);
        authorize.search = new URLSearchParams({
          client_id: bot.clientId,
          response_type: 'code',
          redirect_uri: redirectUri,
          scope: 'identify',
          state,
          prompt: 'none', // skip the consent screen after the first time
        });
        res.writeHead(302, { 'Set-Cookie': cookie(req, STATE_COOKIE, state, 600), Location: authorize.href });
        res.end();
        return true;
      }
      if (discord && req.method === 'GET' && pathname === '/auth/callback') {
        await callback(req, res, url);
        return true;
      }
      if (req.method === 'GET' && pathname === '/auth/logout') {
        // Only from FleetSound itself: another site can't sign people out with a hidden image.
        if (req.headers['sec-fetch-site'] === 'cross-site') {
          res.writeHead(303, { Location: '/' });
          res.end();
          return true;
        }
        res.setHeader('Set-Cookie', [cookie(req, SESSION_COOKIE, '', 0), cookie(req, TOKEN_COOKIE, '', 0)]);
        page(res, 200, 'You are signed out.', { retry: discord });
        return true;
      }
      // A valid ?token= becomes a cookie, then leaves the address bar.
      if (url.searchParams.has('token') && tokenGiven(req, url)) {
        res.writeHead(303, {
          'Set-Cookie': cookie(req, TOKEN_COOKIE, config.accessToken, 365 * 86400, 'Strict'),
          Location: '/', // never the request path: "/\\evil.example" would make this an open redirect
        });
        res.end();
        return true;
      }
      return false;
    },

    /** Turns away a request without a viewer: the UI goes to sign in, the API gets 401. */
    refuse(res, pathname) {
      if (pathname.startsWith('/api/')) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: 'Sign in first.' }));
      }
      if (discord) {
        res.writeHead(302, { Location: '/auth/login' });
        return res.end();
      }
      page(res, 401, 'Open this page once as /?token=&lt;ACCESS_TOKEN&gt;.', { retry: false });
    },
  };
}
