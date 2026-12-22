<p align="center">
  <img src="docs/assets/logo.svg" width="84" height="84" alt="FleetSound logo">
</p>

<h1 align="center">FleetSound</h1>

<p align="center">
  <strong>Self-hosted music for your Discord server.</strong><br>
  YouTube, Spotify links and Spotify Connect in one voice channel, with a live web remote.
</p>

<p align="center">
  <a href="https://github.com/VR0EM/fleetsound/actions/workflows/ci.yml"><img src="https://github.com/VR0EM/fleetsound/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/VR0EM/fleetsound/releases"><img src="https://img.shields.io/github/v/release/VR0EM/fleetsound?color=14171c&label=release" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-14171c" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/docker-amd64%20%7C%20arm64-14171c" alt="Docker: amd64 and arm64">
</p>

<p align="center">
  <a href="https://vr0em.github.io/fleetsound/">Website</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#commands">Commands</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="ARCHITECTURE.md">Architecture</a>
</p>

<br>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/remote-light.webp">
    <img src="docs/assets/remote-dark.webp" alt="The FleetSound web remote: search at the top, the cover with a live waveform, who is listening, and the queue">
  </picture>
</p>

FleetSound is a music bot you run yourself, for one server of friends. Anyone in voice can `/play` a search, a YouTube link or a Spotify link; whoever has Spotify Premium can also play to FleetSound straight from the Spotify app. Everyone hears the same thing, in the same channel, and controls it from Discord or from a web remote they sign in to with Discord. Can't join voice? Listen along in the browser. And when the night is over, FleetSound posts the set.

It is one small container: Node, `ffmpeg` and `yt-dlp`, no browser, no desktop, no database. About 50 to 100 MB of memory while it plays.

## Highlights

- **Plays what people paste.** YouTube searches, videos and playlists; Spotify tracks, albums and playlists (played via YouTube, so nobody's Spotify account is touched).
- **A Spotify Connect speaker.** Pick FleetSound in the Spotify app, start a Jam, and the whole channel listens along.
- **No gaps, instant skips.** The next song is always preloaded, and seeking is instant.
- **The best sound Discord allows.** Opus at exactly your voice channel's bitrate.
- **A web remote for everyone.** The cover, the queue and who is listening, with a waveform that moves with the music as it is played; drag it to jump through the song. FleetSound in no channel yet? One click brings it to yours.
- **Undo.** Removed a song, or cleared the whole queue? One click (or Ctrl Z), within a minute, puts it back.
- **Made for your phone too.** It works like an app, with the pages at the bottom and a small player in reach on each of them; put it on your home screen if you like.
- **Listen along from anywhere.** Not in voice, at work, on your phone? Tap the headphones in the web remote and hear the same music in the browser, with the song on your lock screen. Behind the same Discord sign-in.
- **A soundboard for your friends.** Drop an audio clip on the web remote, keep the part you like, give it an emoji, and everyone can fire it over the music, from the browser, with `/sound` or with a grid of buttons in Discord. Every clip is evened out in loudness, so nobody blows out the channel, and the soundboard has its own volume.
- **Your own entrance, and exit.** Pick a sound that plays when you join the voice channel, and one for when you leave. Heard something good? *Clip song* makes a sound out of the last half minute of the music.
- **The party doesn't stop.** Autoplay keeps going with related songs when the queue runs out; *take turns* plays everyone's first song before anyone's second, so one playlist can't take over the night.
- **Lyrics that follow along.** The line being sung lights up in the web remote; tap a line to jump there.
- **Search and choose.** The web remote shows what YouTube finds, with covers and lengths, and the songs you played before on top. Add one, play it next, or click its cover to hear it right away: the rest of the queue stays as it is. While you type, there and with `/play`, your favourites and recent songs are suggested first.
- **Favourites.** Heart a song (or `/like` it), and `/favorites` queues yours, shuffled. The web remote lists them, to queue or remove one by one.
- **Playlists.** Make your own, or paste the link of a Spotify or YouTube playlist to bring it over. Everyone can play them, from the web remote or with `/playlist`.
- **Play last night again.** *Played* lists what played, evening by evening, for a year. Queue a whole evening again, without the songs that were skipped.
- **A recap of every session.** When FleetSound leaves, it posts the set: how many songs, the top DJ, what was on repeat, what got skipped the quickest. `/recap` sums up the week, the month or the year.
- **Statistics.** What played most in a month or a year, who picks, who skips whom, and when there is music.
- **Songs with a memory.** Discord shows how often a song played before and who picked it first, and the note you left on it with `/note`.
- **Guess who.** The secret queue hides who picked a song until it is over.
- **You decide what it keeps.** Everything stays on your own machine. Admins can turn off the history, the statistics and each of the extras, and erase what was kept; everyone can see in *Settings* what that is.
- **Stays up.** When Discord's voice server or your network drops out, FleetSound comes back by itself and the song goes on. The queue, volume and settings survive restarts and updates.
- **Respects your channels.** A voice channel someone can't see in Discord stays hidden from them in the web remote too.
- **Polite in chat.** One silent now-playing panel; mistakes are shown only to whoever made them.

<br>

<table>
  <tr>
    <td width="50%"><img src="docs/assets/phone.webp" alt="The web remote on a phone: the player and the next songs in dark, search results with the small player in light"></td>
    <td width="50%"><img src="docs/assets/discord.webp" alt="The now-playing panel in a Discord channel, with buttons"></td>
  </tr>
  <tr>
    <td><img src="docs/assets/lyrics.webp" alt="Synced lyrics in the web remote, the current line lit"></td>
    <td><img src="docs/assets/sounds.webp" alt="The soundboard in the web remote: coloured pads with an emoji, the most used first"></td>
  </tr>
</table>

## How it works

<p align="center">
  <img src="docs/assets/how.webp" alt="Discord, the web remote and the Spotify app all drive FleetSound, which plays into one voice channel">
</p>

Discord commands, the web remote and the Spotify app all talk to one engine. It owns the voice channel and decides who plays: the queue, or Spotify Connect (`HANDOVER_POLICY` says what happens when both want to). Songs are fetched with `yt-dlp`, decoded by `ffmpeg` and encoded to Opus for Discord. More in [ARCHITECTURE.md](ARCHITECTURE.md).

## Quick start

### Try it without Discord

The simulation runs the whole thing with made-up songs, no Discord and no `npm install`. It needs **Node.js 22+**:

```bash
git clone https://github.com/VR0EM/fleetsound.git
cd fleetsound
npm start
```

Open <http://localhost:3080>, add songs, and try the Discord commands as `You`, `Alex`, `Sam` or `Maya` in the *Discord* tab.

### Run the bot

You need Docker and a Discord server where you can add bots.

1. In the [Discord Developer Portal](https://discord.com/developers/applications), create an application. Copy its **Application ID**, and under **Bot** its token.
2. Invite the bot to your server, with exactly the permissions it needs (view channels, send messages, embed links, connect and speak). Put your Application ID in this link and open it:

   ```text
   https://discord.com/oauth2/authorize?client_id=YOUR_APPLICATION_ID&scope=bot+applications.commands&permissions=3165184
   ```

3. Copy your server id: enable Developer Mode in Discord, right-click the server, *Copy Server ID*.
4. Get FleetSound and make its settings file:

   ```bash
   git clone https://github.com/VR0EM/fleetsound.git && cd fleetsound
   cp .env.example .env
   ```

5. In `.env`, set `FLEETSOUND_MODE=production` (it starts as `simulation`), `DISCORD_BOT_TOKEN` and `DISCORD_GUILD_ID` (the server id). Then start it:

   ```bash
   mkdir -p data && sudo chown 1000 data    # Linux only: FleetSound saves here as uid 1000
   docker compose up -d
   ```

Join a voice channel and type `/play`. The web remote is at `http://<your-server>:3080`.

Compose pulls the prebuilt image for `amd64` or `arm64`; with local changes, `docker compose up -d --build` builds it instead. To update: `git pull && docker compose pull && docker compose up -d`. Everything worth keeping (queue, settings, sounds, favourites, Spotify login) lives in `./data`.

<details>
<summary><strong>Spotify Connect</strong> (optional, needs Spotify Premium)</summary>

<p align="center"><img src="docs/assets/spotify.webp" width="640" alt="Picking FleetSound as a Spotify Connect device; the voice channel listens along"></p>

1. On first start, the web remote (*Settings*, at the top) shows a pairing link and code. Open it and approve; the login is kept, so this happens once.
2. Bring FleetSound into a voice channel (`/join`), pick *FleetSound* under *Connect to a device* in the Spotify app, and press play.
3. To let friends add songs, start a **Jam** in the Spotify app while it plays on FleetSound.

The speaker is logged in to the account that paired it, so FleetSound never starts, skips or seeks it by itself: only the Spotify app does that. FleetSound may only pause it, to hand over to the queue or when it leaves the channel. For a fully separate speaker, pair it with a second Premium account: stop FleetSound, delete `data/spotify/state.json`, start again and approve with that account.

</details>

<details>
<summary><strong>Sign in to the web remote with Discord</strong></summary>

Only members of your server get in, and what they do shows under their server nickname.

1. In the Developer Portal, under *OAuth2*, copy the **Client Secret** and add the redirect `<PUBLIC_URL>/auth/callback`, for example `https://music.example.com/auth/callback`.
2. In `.env`, set `DISCORD_CLIENT_SECRET` and `PUBLIC_URL` (the address people open the remote at) and restart.

Without them you can set `ACCESS_TOKEN` (one shared secret: open `/?token=…` once), or leave both empty on a private network. The token also keeps working next to Discord sign-in, for scripts (`Authorization: Bearer …`).

To share the remote outside your home network without opening ports, put it behind a tunnel such as Cloudflare Tunnel or Tailscale Funnel, and use that address as `PUBLIC_URL`.

Everyone who gets in can play, pause, skip, queue, remove their own songs and use the soundboard. Set `ADMIN_ROLE` to the name or id of a role in your server to keep the rest to a few people: stopping, the volumes, clearing the queue and removing other people's songs, replacing or removing sounds, Spotify Connect (including its pairing link), the settings and the log. The same goes for the slash commands (`/stop`, `/leave`, `/clear`, `/volume <level>`, and `/remove` for someone else's song). The server's owner and the access token always count as admins.

</details>

<details>
<summary><strong>Better sound</strong></summary>

FleetSound encodes at exactly the voice channel's bitrate. Raise it under *Edit Channel → Bitrate*: 96 kbps for everyone, more with server boosts. YouTube audio is around 128 to 160 kbps Opus to begin with; an optional `data/cookies.txt` (Netscape format) can help on servers that YouTube asks to sign in.

</details>

## Commands

| Command | What it does |
|---|---|
| `/play <search or link>` | Queue a song or playlist: search text, a YouTube link or a Spotify link (up to 100 songs) |
| `/pause` · `/resume` | Pause or continue |
| `/skip` · `/previous` | Next or previous song |
| `/seek <1:30>` | Jump to a time in the song |
| `/nowplaying` | What is playing, with progress |
| `/queue` | What is up next |
| `/shuffle` | Shuffle the queue |
| `/loop [off · this song · the queue]` | Repeat the song or the queue |
| `/remove <number>` · `/clear` | Remove one song, or all |
| `/volume [0–100]` | Show or set the volume |
| `/stop` | Stop playback; the queue stays |
| `/join` · `/leave` | Bring FleetSound to your channel, also from another one with the song playing on, or send it away |
| `/sound <name>` · `/soundboard` | Play a sound over the music, or post a grid of sound buttons |
| `/intro [sound · off]` · `/outro [sound · off]` | The sound that plays when you join voice, or leave it |
| `/like` · `/favorites` | Save the song that plays, or queue your favourites, shuffled |
| `/playlist <name>` | Queue a playlist from the web remote |
| `/autoplay` · `/turns` | Keep playing related songs when the queue runs out; take turns between people (on/off) |
| `/secret` | Hide who picked a song until it is over (on/off) |
| `/note [text]` | Leave a line on the song that plays; without text it goes |
| `/recap [week · month · year]` | Songs, top DJ, on repeat, skips |
| `/help` | List the commands |

The now-playing panel has buttons for previous, play/pause, skip, shuffle and repeat. FleetSound leaves on its own once its channel has been empty for `AUTO_DISCONNECT_SECONDS`; after a session of three songs or more it posts the set, silently, where it was used.

## Configuration

All settings are environment variables, in `.env` next to `docker-compose.yml`. See [.env.example](.env.example).

| Variable | Default | Description |
|---|---|---|
| `FLEETSOUND_MODE` | `simulation` | `simulation` (no Discord) or `production` (the real bot) |
| `DISCORD_BOT_TOKEN` | | Bot token, required in production |
| `DISCORD_GUILD_ID` | | The server FleetSound plays in, required in production |
| `PORT` | `3080` | Port of the web remote and API |
| `DISCORD_CLIENT_SECRET` | | OAuth2 client secret: turns on Discord sign-in |
| `PUBLIC_URL` | | Where people open the web remote, e.g. `https://music.example.com` |
| `ADMIN_ROLE` | | A role in your server (name or id) whose members are admins (volumes, stopping, the whole queue, sounds, Spotify Connect, settings and the log); empty: everyone who gets in |
| `ACCESS_TOKEN` | | A shared secret for the web remote and API; `/api/health` stays open |
| `HANDOVER_POLICY` | `queue_priority` | When the queue and Spotify collide: `queue_priority`, `spotify_priority` or `strict_lock` |
| `AUTO_DISCONNECT_SECONDS` | `300` | Seconds before leaving an empty voice channel (5–3600) |
| `DEFAULT_VOLUME` | `75` | Volume on first start (0–100); after that the last volume is kept |
| `STATE_PATH` | `/data/fleetsound.json` | Where the queue, settings, intros, favourites, playlists and notes are saved; what played goes in `history.jsonl` next to it |
| `SOUNDS_DIR` | `/data/sounds` | Where the soundboard's sounds are kept |
| `SEARCH_SUGGESTIONS` | `on` | `off` stops asking YouTube's suggestion service while people type a search (the typed text is sent there); favourites and recent songs are still suggested |
| `LYRICS` | `on` | `off` stops looking up lyrics on [LRCLIB](https://lrclib.net) (only the playing song's artist, title and length are sent, when someone opens the lyrics) |
| `YT_COOKIES_PATH` | `/data/cookies.txt` | Optional Netscape `cookies.txt` for yt-dlp |
| `ENABLE_SPOTIFY_CONNECT` | `true` | Run the Spotify Connect speaker |
| `SPOTIFY_DEVICE_NAME` | `FleetSound Discord Bot` | The name shown in the Spotify app |
| `SPOTIFY_DATA_DIR` | `/data/spotify` | The speaker's login and audio pipe |

## FAQ

**Does it cost anything?** No. FleetSound, Discord bots and the libraries are free. Spotify Connect needs a Premium account; everything else works without.

**Can it play in several servers?** No, on purpose: one bot per server of friends keeps it simple. Run a second container with another bot token for another server.

**Live streams?** Not supported. Searches skip them, and songs over two hours, which keeps memory in check.

**Songs won't play?** YouTube sometimes refuses a server for a while. After three refused songs in a row FleetSound stops and keeps the queue; try *play* again later, or give it a `cookies.txt` (see *Better sound*). The log in *Settings* says what YouTube answered.

**Is this allowed?** Streaming YouTube with `yt-dlp` and running an unofficial Spotify client are against the terms of service of YouTube and Spotify, and public music bots built this way have been shut down. FleetSound is meant for a private server among friends; you are responsible for how you use it.

**Who made this?** Someone who isn't a programmer, with AI. I wanted to listen to music with my friends, and the bots I found didn't do quite what I wanted, so I described what I was after and let AI (mostly Claude) write the code. There are tests and I use it with my own friends, but no professional developer has reviewed it. Keep that in mind before you put it on the open internet, and please [open an issue](https://github.com/VR0EM/fleetsound/issues) when something is off.

## Development

```bash
npm start     # the simulation on http://localhost:3080
npm test      # node:test, no extra tools
npm run dev   # restart on changes
```

The code is plain Node ES modules with three runtime dependencies (discord.js, @discordjs/voice, opusscript), loaded only in production, and a web remote without a build step. [ARCHITECTURE.md](ARCHITECTURE.md) explains how it fits together; [CONTRIBUTING.md](CONTRIBUTING.md) how to help and how releases are made.

## License

[MIT](LICENSE). The bundled Plus Jakarta Sans font is under the [SIL Open Font License](public/fonts/OFL.txt). The Docker image also contains the unmodified release binary of [go-librespot](https://github.com/devgianlu/go-librespot) (GPL-3.0), which runs as a separate process. FleetSound is not affiliated with Discord, Spotify or YouTube.
