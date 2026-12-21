import { HANDOVER_POLICIES } from './core/audioEngine.js';

function parseIntInRange(raw, fallback, min, max) {
  const parsed = Number.parseInt(raw ?? '', 10);
  if (Number.isNaN(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function loadConfig(env = process.env) {
  return {
    mode: env.FLEETSOUND_MODE === 'production' ? 'production' : 'simulation',
    port: parseIntInRange(env.PORT, 3080, 1, 65535),
    accessToken: env.ACCESS_TOKEN || null,
    handoverPolicy: HANDOVER_POLICIES.includes(env.HANDOVER_POLICY) ? env.HANDOVER_POLICY : 'queue_priority',
    autoDisconnectSeconds: parseIntInRange(env.AUTO_DISCONNECT_SECONDS, 300, 5, 3600),
    defaultVolume: parseIntInRange(env.DEFAULT_VOLUME, 75, 0, 100),
    ytCookiesPath: env.YT_COOKIES_PATH || '/data/cookies.txt',
    enableSpotifyConnect: env.ENABLE_SPOTIFY_CONNECT !== 'false',
    spotifyDeviceName: env.SPOTIFY_DEVICE_NAME || 'FleetSound Discord Bot',
    spotifyDataDir: env.SPOTIFY_DATA_DIR || '/data/spotify',
    discordBotToken: env.DISCORD_BOT_TOKEN || null,
    discordGuildId: env.DISCORD_GUILD_ID || null,
    // Discord sign-in for the Web UI (production only): the application's OAuth2 secret
    // and the address people open the UI at, e.g. https://music.example.com.
    discordClientSecret: env.DISCORD_CLIENT_SECRET || null,
    publicUrl: env.PUBLIC_URL?.replace(/\/+$/, '') || null,
    // The queue and settings, kept across restarts (production only).
    statePath: env.STATE_PATH || '/data/fleetsound.json',
    // The soundboard's sounds (production only).
    soundsDir: env.SOUNDS_DIR || '/data/sounds',
    adminRole: (env.ADMIN_ROLE || '').trim(), // a Discord role (name or id) for settings; empty: everyone
    lyrics: env.LYRICS !== 'off',
    searchSuggestions: env.SEARCH_SUGGESTIONS !== 'off',
  };
}

/** Settings without which a mode can't start; returns human-readable problems. */
export function configProblems(config) {
  if (config.mode !== 'production') return [];
  const problems = [];
  if (!config.discordBotToken) problems.push('DISCORD_BOT_TOKEN is required in production.');
  if (!/^\d{17,20}$/.test(config.discordGuildId ?? '')) problems.push('DISCORD_GUILD_ID must be a server id (17–20 digits).');
  if (Boolean(config.discordClientSecret) !== Boolean(config.publicUrl)) {
    problems.push('Discord sign-in needs both DISCORD_CLIENT_SECRET and PUBLIC_URL.');
  } else if (config.publicUrl && !/^https?:\/\/[^/\s]+$/i.test(config.publicUrl)) {
    problems.push('PUBLIC_URL must be the bare address of the Web UI, like https://music.example.com.');
  }
  return problems;
}
