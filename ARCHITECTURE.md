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
   yt-dlp ─▶ Download (memory) ─▶ ffmpeg ─▶ PCM ─▶ Mixer ─▶ meter ─▶ @discordjs/voice ─▶ voice channel
   go-librespot ─▶ FIFO ─────────▶ ffmpeg ─┘        ▲        │        (Opus at the channel's bitrate)
   sounds/*.ogg ──────────────────▶ ffmpeg ─────────┘        ├─▶ live levels to the web remote
                                                              └─▶ Broadcast: ffmpeg ─▶ MP3 ─▶ /api/listen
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
- **One stream, mixed.** Discord plays one resource for as long as FleetSound is in the channel: the `Mixer` (`src/adapters/mixer.js`). It takes the music (a song or Spotify Connect) and up to three soundboard sounds, applies the music's volume and the soundboard's own volume (0–200%), and hands out 20 ms frames. Sounds are evened out to −16 LUFS while songs from YouTube measured around −6 to −8 LUFS, so at 100% sounds get +6 dB (about as loud as the music) and 200% doubles that; the music is never turned down for them. A soft limiter bends peaks of sounds over music below full scale instead of clipping them; music on its own never goes through it. A new song or a seek swaps the music under it. With nothing to play it hands out nothing, so FleetSound stops speaking; pausing a song simply stops reading it, while sounds go on.
- **Live levels.** Right before the player, a pass-through runs a small FFT and reports 24 band levels about 23 times a second. The player pulls audio at playback pace, so the web remote's bars follow what people hear.
- **Listen along.** The meter also hands each chunk to a `Broadcast`, which runs one `ffmpeg` (PCM to 192 kbps MP3) while at least one browser has `/api/listen` open, and none otherwise. Pauses and gaps are filled with silence so browsers keep the stream. Listeners hear what the channel hears, sounds and volume included. A listener that falls a megabyte behind is dropped.
- **YouTube hiccups.** A download that YouTube refuses (HTTP 403) before any audio arrives is retried up to three times. A song that still will not play is passed over, and a `notice` event says so in the Web UI and in Discord. When three in a row will not play, the engine stops and puts them back at the front of the queue, instead of running through all of it.
- **Staying connected.** `voiceOutput` keeps asking for the voice connection while it is lost, at a steady pace, for up to ten minutes; the song waits and goes on where it was. Only then does FleetSound leave the channel.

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

What a browser gets depends on who is signed in. `stateFor()` in `src/app.js` hides the voice channel's name and listeners from members who can't see that channel in Discord, and the Spotify pairing link from everyone but admins; the log goes to admins only. Of the engine's other events, only those in `SHARED_EVENTS` leave the server.

Removing songs, clearing the queue and removing a favourite answer with an undo token that works for a minute; `POST /api/undo` puts the songs back.

## State across restarts

The queue (with an interrupted song and its position first), volume, repeat mode and handover policy are written to `STATE_PATH` a few seconds after they change and on shutdown (`src/store.js`). The engine only offers `persistent()` and `restore()`; the file lives outside it.

## Recaps

`src/recap.js` keeps a diary next to the engine, not in it: it follows the state events and notes each song that played ten seconds or more (title, artist, link, who asked, how long it played, whether it was skipped and by whom; the cover follows from a YouTube link). On repeat, every time counts; a song that was interrupted and goes on later stays one play. When the voice channel is left after three songs or more, it emits a `recap` event, which the gateway posts as a silent embed. `/recap` sums up a week, a month or a year. Who played which sound is noted too. All of it is kept for a year in `history.jsonl` next to `STATE_PATH`: one line per song, added as it ends, so a long history costs nothing to save. The web remote's *Played* page lists them per evening (`/api/played`, 100 at a time) and can queue an evening again without what was skipped.

`src/stats.js` counts a month or a year out of the diary when someone opens the statistics (`/api/stats`), in the time zone of whoever asks; it answers with names, never with Discord ids. `public/stats.js` draws them, and is only loaded when needed.

## What an admin can turn off

`src/features.js` lists the extras: the history and what is built on it, playlists, notes, the secret queue, goodbye sounds and clips. Whoever records something asks `features.on(name)` first, so what is off is not kept. The page hides what carries its `data-feature`, and Discord's command list follows. Only what is off is saved. `POST /api/history/erase` empties the history file.

The secret queue is a view, not a gap in the data: `veiled()` in the engine takes the names out of the state on its way to the page and to Discord, and leaves you your own.

## Soundboard

`src/sounds.js` keeps sounds as Opus files in `SOUNDS_DIR`. An upload (at most 5 MB, any audio or video `ffmpeg` reads) is cut to the part chosen in the browser, 15 seconds at most, and loudness-normalised to −16 LUFS on the way in, so a sound never needs its own volume. *Clip song* fetches the last half minute of the playing song as an MP3 (`/api/clip`, cut from what is downloaded already) and opens it in the same form. Names are 1 to 32 letters, digits, spaces, `-` or `_`, which also keeps them safe as file names. At most 100 sounds; one play a second per person. The emoji of each sound and how often it was played (the most used come first) are in the state file. Playing decodes the file with `ffmpeg` into the mixer, which starts it within about a quarter of a second, also over music: the streams behind the mixer hold only about 0.15 s.

## The queue: turns and autoplay

Two switches in the engine, saved with the queue. *Take turns* places a new song with `fairIndex()`: rounds are counted per person (the playing song is its requester's first), and the song goes before the first song of a later round than its own. *Autoplay* works from the engine's one-second tick: once the last song people asked for plays, it asks the yt-dlp adapter for songs related to it (`related()`: YouTube's own mix for that video, about 2 s) and queues the first one not played lately, preferring another artist. Being in the queue early, it preloads like any other song. The other finds are kept, for when someone removes the pick or YouTube refuses it; a failed lookup is tried again a few times, each after a longer wait. If the queue ran out meanwhile, the pick starts by itself, but never after a stop. What played lately is saved with the queue, so a restart does not bring it back. Songs people add go before autoplay's pick.

A click on a cover plays that song right away (`playNow()`): it goes to the front and the song that plays is skipped, whatever the turns are; the rest of the queue keeps its order. Where Spotify goes first, it is refused.

## Intros and favourites

`src/profiles.js` keeps, per person (by Discord user id, so a new nickname loses nothing), an intro and a goodbye sound, and up to 500 favourite songs, in the state file. A nickname never opens a profile: everyone picks their own, someone else's id included. The engine announces newcomers to the voice channel as `arrived` events (not who is there when FleetSound joins), and the soundboard plays their intro, at most once a minute each; `left` events do the same for a goodbye, at most once in five minutes. A favourite is saved with its link, title, artist and length, so `/favorites` queues it without a new lookup.

## Playlists

`src/playlists.js` keeps up to 50 playlists of 500 songs in the state file, each song saved like a favourite. `lookUp()` in the engine finds the songs behind a link without queueing them, so an import takes the same path as `/play`: Spotify's public embed page, or a flat YouTube listing. A song that is in the list already is skipped, which makes pasting the same link again an update. Everyone reads and plays every playlist (100 songs at a time); only its maker and admins change it. A change sends pages an empty `playlists` event, and whoever has the page open reads it again (`public/playlists.js`, loaded when first opened).

## Search

`src/search.js` asks YouTube for twelve results as one flat listing (`ytsearch12:`), so a search costs one request and no video is looked up. Answers are remembered for half an hour. The page names a song only by its key (its link, or artist and title); the server queues it from what it knows itself: the queue, your favourites, a playlist, the diary or a recent search. So a page can't make FleetSound open an address of its own choosing.

## The web remote's layout

Up to 900 pixels wide the web remote shows one page at a time, with the tabs as a bar at the bottom; from 901 the player stands beside the tabs, and from 1441 both grow with the window, as far as its height allows (`--player` in `public/styles.css`). It can be installed as an app: the manifest and icons are the only files served without a sign-in, as phones ask for them without one.

## Lyrics

`src/lyrics.js` asks [LRCLIB](https://lrclib.net) for synced lyrics when a browser opens them: first the exact song (artist, title, length), then a search, taking a result within five seconds of the song's length. YouTube titles are cleaned first ("Artist - Song (Official Video)" becomes the artist and the song). Anyone can add lyrics there, so the size of an answer, its lines and their length are capped. Results are cached per song, and lookups for the same song share one request. The browser lights the line by the song's position, moving between the server's one-second ticks.

## Not planned, on purpose

- **Several servers per bot.** One bot per server of friends keeps the code and the setup simple.
- **A database.** One small JSON file is enough.
- **Live streams.** They have no end and no fixed size, which the in-memory download relies on.
