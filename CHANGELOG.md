# Changelog

## 1.0.0 (2026-12-21)

The first release: a self-hosted Discord music bot for one server of friends.

- **Discord bot.** Slash commands to play, skip, go back, pause, seek, shuffle, repeat, remove, clear and change the volume. One silent *Now playing* panel with buttons follows the music; mistakes are shown only to whoever made them.
- **Sources.** YouTube searches, videos and playlists; Spotify tracks, albums and playlists, played via YouTube so nobody's Spotify account is touched.
- **Spotify Connect.** The bot is a Spotify speaker (Premium): play to it from the Spotify app, or start a Jam so friends add songs from theirs. FleetSound only ever pauses it.
- **Sound.** Encoded at the voice channel's own bitrate. The next song is always preloaded, so songs follow each other and skips are instant; seeking is instant too.
- **Web remote.** Live player, queue, Discord activity and log, with a spectrum that moves with the music and a glow from the cover art. Friends sign in with Discord: only members of the server get in, under their nickname. A shared access token works too.
- **Simulation.** Runs the whole thing without Discord or `npm install`, with made-up songs, for trying it out and for development.
- **Kept across restarts.** The queue (with the interrupted song and its position first), volume, repeat mode and handover policy survive a restart or an update.
- **Releases.** Prebuilt images for `linux/amd64` and `linux/arm64` on GitHub Container Registry.
