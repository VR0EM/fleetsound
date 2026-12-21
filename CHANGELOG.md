# Changelog

## Unreleased

- **Listen along.** The web remote's headphones button plays the same audio as the voice channel in the browser (an MP3 stream from the server, encoded once for everyone, only while someone listens). The phone's lock screen shows the song. Only for people who are signed in.
- **Soundboard.** Upload short clips in the web remote (drag and drop, up to 5 MB); they are cut to 15 seconds and evened out in loudness. Play them over the music, or while it is paused, from the web remote, with `/sound` (with autocomplete) or with the buttons `/soundboard` posts. Stored in `SOUNDS_DIR`.
- **One audio stream.** Music and sounds are mixed into one stream that Discord plays for as long as FleetSound is in the channel. Listeners in the browser now hear the volume and the sounds too.
- **Intros.** Everyone can pick a soundboard sound that plays when they join the voice channel (`/intro`, or in the Sounds tab), at most once a minute.
- **Autoplay.** When the queue runs out, FleetSound keeps going with a related song from YouTube's mix for the last one, never one played lately. It shows as up next, so it follows without a gap. `/autoplay` or the switch under the queue.
- **Take turns.** With it on, everyone's first song plays before anyone's second (`/turns`, or the switch under the queue).
- **Lyrics.** The web remote shows synced lyrics from LRCLIB in the stage, the current line lit; tap a line to jump there. `LYRICS=off` turns it off.
- **Favourites.** The heart in the web remote or `/like` saves the playing song; `/favorites` (or the button in an empty queue) queues yours, shuffled.
- **Drag to reorder.** Songs in the web remote's queue move by their grip, with a mouse or a finger, or with the arrow keys.
- **A clearer queue.** The web remote's queue shows what is playing, what is up next (with covers, the total time and a Clear button) and the last five songs, which you can queue again.
- **Safer uploads.** ffmpeg reads an uploaded sound only as an ordinary audio or video file, never as a playlist or anything else that points to other files or URLs.
- **Recaps.** When FleetSound leaves a voice channel after three songs or more, it posts the set: songs, time, top DJ, the song on repeat and the quickest skip. `/recap` does the same for the last seven days. Plays are kept for 30 days in `STATE_PATH`.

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
