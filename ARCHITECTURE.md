# Architecture

How FleetSound fits together, and why it is built this way.

## Layers

```text
   Discord              Web remote             Spotify app
   /play, buttons       sign in with Discord   Connect, Jam
        │                     │                     │
        ▼                     ▼                     ▼
 discordGateway ──▶ discordAdapter      app.js (HTTP, SSE)    spotifyConnect (go-librespot)
        └──────────────────┬──────────────────┘                     │
                           ▼                                        │
                 ┌───────────────────┐                              │
                 │    AudioEngine    │◀──── device events ──────────┘
                 │ IDLE·QUEUE·SPOTIFY│
                 └─────────┬─────────┘
                           ▼
                      voiceOutput
   yt-dlp ─▶ Download (memory) ─▶ ffmpeg ─▶ PCM ─▶ meter ─▶ @discordjs/voice ─▶ voice channel
   go-librespot ─▶ FIFO ─────────▶ ffmpeg ─┘          │        (Opus at the channel's bitrate)
                                                      └─▶ live levels to the web remote
```

- `src/core/` is the engine: plain state, no Discord, YouTube or Spotify code. It talks to the outside through small interfaces (an output, a Spotify device, a resolver), so the simulation and the tests swap in fakes.
- `src/adapters/` holds the integrations. The `*Live` and `voiceOutput`/`discordGateway`/`spotifyConnect` modules are production-only and loaded lazily, so the simulation runs without `npm install`.
- `src/app.js` is the HTTP layer: a route table, input validation, a server-sent event stream and the static web remote in `public/` (no build step).

## Who owns the voice channel

A queue (track by track) and Spotify Connect (a continuous stream) behave differently, so the engine has one `activeSource`:

| State | Meaning |
|---|---|
| `IDLE` | Nothing plays. Leaves the channel once it has been empty for `AUTO_DISCONNECT_SECONDS`. |
| `QUEUE` | The shared queue plays, through `yt-dlp` and `ffmpeg`. |
| `SPOTIFY_CONNECT` | Whatever someone plays to FleetSound from the Spotify app. |

`HANDOVER_POLICY` decides what happens when both want to play:

- `queue_priority` (default): `/play` pauses Spotify and the queue takes over.
- `spotify_priority`: Spotify keeps playing; songs wait in the queue until it pauses.
- `strict_lock`: neither interrupts the other.

The engine treats Spotify as a device that *reports* what happens (`playing`, `paused`, `track`, `stopped`), because people control it from the Spotify app. FleetSound itself only ever pauses it.

## The audio path

- **Download once, play from memory.** A song is downloaded by `yt-dlp` into a `Download`, an in-memory buffer that can be read again. Seeking restarts only `ffmpeg` on the same bytes, so it takes about 0.1 s. Songs over two hours are skipped, and a download is capped at 200 MB.
- **The next song is always on its way.** The engine keeps the first queued song downloading, so it follows without a gap and a skip is instant.
- **A short head start.** Playback starts once one second of audio is buffered, and reads up to ten seconds ahead, which rides out network hiccups.
- **Opus at the channel's bitrate.** `@discordjs/voice` encodes with `opusscript` (WebAssembly, no native build). The bitrate is set to the voice channel's own, the most Discord forwards.
- **Live levels.** Right before the player, a pass-through runs a small FFT and reports 24 band levels about 23 times a second. The player pulls audio at playback pace, so the web remote's bars follow what people hear.
- **YouTube hiccups.** A download that YouTube refuses (HTTP 403) before any audio arrives is retried up to three times.

## Spotify Connect

FleetSound runs [go-librespot](https://github.com/devgianlu/go-librespot) as a child process. It was chosen over librespot because it ships release binaries, logs in with a pairing code (no mDNS or host networking) and has a REST API with websocket events, so FleetSound can pause it on a handover instead of only listening.

Its PCM goes through a FIFO into `ffmpeg`. go-librespot writes as fast as it is read, so the Discord player sets the pace. With nobody reading, the FIFO is drained, because a blocked write would also block its controls. That is also why pausing happens at the device and never at the Discord player.

## Spotify and YouTube links

Spotify tracks, albums and playlists are read from Spotify's public embed pages (title, artist, duration, cover) and searched on YouTube only when their turn comes, so a long playlist queues at once. YouTube playlists come from `yt-dlp --flat-playlist`. Both are capped at 100 songs. Nobody's Spotify account is involved.

## Access to the web remote

`src/auth.js` has three modes:

- **Discord sign-in** (`DISCORD_CLIENT_SECRET` and `PUBLIC_URL`): OAuth2 with only the `identify` scope. The bot then looks the user up in its own server, so only members get in and their actions carry their server nickname. The session is an HMAC-signed cookie valid for seven days; the server keeps no session store.
- **A shared token** (`ACCESS_TOKEN`): opened once as `/?token=…`, remembered in a cookie, or sent as a Bearer token by scripts. It also works next to Discord sign-in.
- **Open**, on a private network.

Writes only accept JSON, which a cross-site form cannot send, and every page carries a strict Content-Security-Policy.

## State across restarts

The queue (with an interrupted song and its position first), volume, repeat mode and handover policy are written to `STATE_PATH` a few seconds after they change and on shutdown (`src/store.js`). The engine only offers `persistent()` and `restore()`; the file lives outside it.

## Not planned, on purpose

- **Several servers per bot.** One bot per server of friends keeps the code and the setup simple.
- **A database.** One small JSON file is enough.
- **Live streams.** They have no end and no fixed size, which the in-memory download relies on.
