# Changelog

## 1.8.0 (2026-12-22)

Better search, better sound in the browser, and fewer songs passed over.

- **The song itself in the search results, too.** A search in the web remote shows the studio version from YouTube Music on top, marked as such, with YouTube's videos below it.
- **Another version when YouTube refuses one.** A song that will not download after three tries is played from another upload of the same song, about as long, instead of being passed over.
- **Listening along sounds better:** 320 kbps instead of 192. That is some 145 MB an hour.
- **Searching stays fair.** When it is busy, whoever has nothing running goes first, and one person can't take every place.
- **The queue takes 300 songs,** and says how much room there is.
- **A tip in the settings** when your voice channel is set to a lower bitrate than your server allows.
- The web remote's code is split into parts, each with one job.

## 1.7.0 (2026-12-22)

The song itself instead of its video, and a tighter door.

- **The song itself, not its video.** A Spotify link, or a search that names the artist and the song, now plays the studio version from YouTube Music when it is there, instead of a music video with an intro or a story around it. Vaguer searches, live versions and remixes go to YouTube as before, and a pasted YouTube link plays exactly that video.
- **Removed from the server is out of the web remote** within a couple of minutes, open pages and listening along included, instead of when the sign-in ran out (up to a week).
- **A hidden voice channel stays hidden** when someone's intro or goodbye plays, in the log and in the session's recap, too.
- **One person can't overload the bot.** At most three songs are looked up at once and three sounds uploaded; a short line waits, and after that FleetSound says it is busy.
- **100 sounds is 100 sounds,** also when many are uploaded at the same moment.

## 1.6.0 (2026-12-22)

The Spotify speaker is gone; Spotify links stay.

- **Spotify Connect is removed.** Spotify refuses to play on speakers like FleetSound for more and more accounts: pairing works, but every song is refused, so they race by without a sound. That can't be repaired from here. The pairing, the Jam and *Spotify or the queue first* go with it.
- **Spotify links still work,** in `/play`, the search field and playlists: FleetSound reads the titles and plays the songs from YouTube, without an account.
- **A smaller image,** with one program less in it.
- **After updating:** `ENABLE_SPOTIFY_CONNECT`, `SPOTIFY_DEVICE_NAME`, `SPOTIFY_DATA_DIR` and `HANDOVER_POLICY` do nothing any more and can go from `.env`. If you ever paired an account, delete `data/spotify` (it holds that login) and remove FleetSound's access in your Spotify account.

## 1.5.0 (2026-12-22)

Playlists, statistics, songs you start with one click, and a switch for each extra.

- **Playlists.** Give one a name and add songs to it, or paste the link of a Spotify or YouTube playlist to bring it over: everything Spotify shows without an account (100 songs at most), or up to 500 songs from YouTube. Paste the link again later and only the new songs are added. Everyone can play every playlist, also with `/playlist`; whoever made it, and admins, can change it. They are under *Library*, next to your favourites.
- **Play a song right away.** Point at a cover in the queue, *Played*, *Library* or the search results and click to hear that song now; on a phone, tap the cover. The rest of the queue stays as it is.
- **Statistics,** under *Played*: what played most in a month or a year, who picks, who skips whom, when there is music, and which sounds. Any song goes back into the queue with one click.
- **Notes.** Leave a line on a song with `/note`, and Discord shows it whenever that song plays.
- **In Discord's now-playing message** you see how often a song played before and who picked it first. The 100th, 250th, 500th and 1000th song get a message in Discord.
- **Secret queue.** One button (or `/secret`) hides who picked a song until it is over: guess whose it is.
- **A goodbye sound,** next to your intro: it plays when you leave voice (`/outro`).
- **Clip song,** on the *Sounds* page, makes a sound out of the last half minute of what plays.
- **`/recap month` and `/recap year`,** next to the week.
- **Your group decides.** Admins can turn each of these off under *Settings → Extras*, and the whole history too. What is off is gone for everyone, and nothing new is kept for it. *Erase it all* removes what was kept. Everyone can read in *Settings* what FleetSound keeps.
- **New in what it keeps:** who skipped a song and who played a sound. Turn off *Who skips and who plays sounds* if you don't want that.
- **Really a year.** History stopped at 5000 songs, which a busy server reaches sooner. It now has its own file, `history.jsonl`, next to the saved state; what you had moves there by itself. Going back to 1.4 afterwards leaves *Played* empty, so keep a copy of `data/` if you might.
- **The cover fills its square** on a computer, sharp, instead of leaving a blurred part below it.
- **The small player** on a phone has a previous button too.

## 1.4.0 (2026-12-22)

A new web remote.

- **On a phone it works like an app.** The pages are in a bar at the bottom, the player and the next songs fit on one screen, and a small player stays in reach on the other pages. You can also put FleetSound on your home screen (*Add to Home Screen*).
- **On a large screen** the cover, the lyrics and the queue grow with the window.
- **Search and choose.** The search field is at the top of every page. It shows what YouTube finds, with covers and lengths, and what you played before on top. Add a song, or play it next. A pasted link still goes straight into the queue.
- **Sounds are big coloured pads** with an emoji, the most used first; keys 1 to 9 play the first nine. You see who pressed one. Adding a sound now lets you hear it, choose which part to keep and give it an emoji; *Edit* changes the emoji later.
- **Played:** what played, evening by evening, and who picked it. Play a whole evening again, without the songs that were skipped. History is now kept for a year instead of 30 days, and everyone who can sign in can see it.
- **Who is listening:** press the pictures at the top for the names, and how many songs each has waiting.
- **Settings** has your theme and intro for everyone; what was under *System* is below that, for admins.
- **In Discord:** titles in links no longer show backslashes, and used in a private channel FleetSound can't post in, its now-playing panel goes to the voice channel's chat.
- **Smaller things:** suggestions no longer show the same song twice; a heart beside every song; when the queue will be done; ↑ and ↓ for the volume (admins); bigger lyrics; keyboard shortcuts above the list of commands.

## 1.3.2 (2026-12-22)

- **Autoplay keeps going.** It fell silent when someone removed its pick, YouTube refused it, or one lookup failed; now it takes the next one it found, or looks again. After a restart it no longer picks what just played.
- **Stop means stop.** Skipping the last song and stopping right after could start autoplay two seconds later.
- **A song that won't play says so,** in the web remote and in Discord, instead of just disappearing. Refused songs from earlier no longer turn up again after you stopped, cleared the queue or left.
- **Dragging a song** and letting go beside the queue no longer freezes the list on that screen.
- **Tapping Add twice** adds the song once.
- **On a phone:** tap the channel's name to see who is listening, and the page no longer zooms in when you search on an iPhone.
- **In Discord:** a channel FleetSound can't join is told only to whoever asked; the now-playing panel survives a hiccup at Discord instead of leaving a dead one behind; moved to a channel with better sound, FleetSound uses it; and a new song always goes after the ones already waiting.
- **Recaps count right:** a song on repeat counts every time, an interrupted one only once.
- **Smaller repairs:** seeking while paused makes no sound; lyrics that failed to load are asked for again; moving through a song while Spotify plays no longer makes the bar jump; Escape in the search field closes the suggestions first; *Played earlier* survives a restart; `.ogg` files upload from every system; stopping FleetSound saves the queue even while Discord is out of reach; a sound that is cut off no longer stays in memory; someone who loses access to a voice channel stops seeing who is in it within a minute or two.

## 1.3.1 (2026-12-22)

A security release: please update. Each of these needed someone who can already use FleetSound, except the lyrics, which anyone can add to LRCLIB.

- **YouTube links lead to YouTube only.** A specially written link could make yt-dlp visit another address, also one on your own network. FleetSound now builds each link anew from the video or playlist in it, and yt-dlp only talks to YouTube.
- **Your own YouTube lists stay yours.** With a `cookies.txt`, others could queue from your *Watch later*, liked videos and recommendations. Those are refused now. Links to a channel, a clip or a search page no longer work either: use a video or a playlist.
- **Favourites and intros can't be taken over.** Someone could get another member's by choosing a certain nickname. They now belong to the Discord account alone.
- **Oversized lyrics no longer stall FleetSound.** Lyrics made to be huge could fill its memory or hold up the music; what comes from LRCLIB is now limited in size.

## 1.3.0 (2026-12-22)

- **Bring FleetSound in from the web remote.** While it is in no voice channel, *Join my voice channel* brings it to the one you are in, without `/join` in Discord. It never takes FleetSound away from a channel it is already in.
- **A new look for the player.** The whole cover, blending into its own colours, with the waveform on it as the seek bar: drag it, or use the arrow keys. Play is in the middle; Stop sits beside the music volume.
- **Who is listening.** The Discord pictures of the people in the channel are at the top, and whoever asked for the song is under its title.
- **Undo.** Removed a song or a favourite, or cleared the queue? *Undo* (or Ctrl Z) puts it back.
- **On a phone** a small player stays at the bottom while you scroll through the queue, and songs show their whole title more often.
- **One place for messages.** What was done or went wrong shows in one line at the bottom, instead of a different spot per tab. The System tab says things in plain words.
- **A voice channel you can't see in Discord stays hidden here too:** its name and who is in it are no longer shown to you.
- **Lighter for your computer.** The blurred background no longer moves (it did even on pause), and the bars are drawn half as often: less than half the drawing work for the page.
- **It stays up.** A voice server that goes away no longer ends FleetSound: it comes back and the song goes on, also after a network outage of minutes. Skipping and seeking no longer leave some 4 MB in memory each time.
- **`/join` from another channel** moves FleetSound, with the song playing on, instead of throwing it out. A channel it may not join says so at once.
- **When YouTube refuses everything,** FleetSound stops after three songs in a row and keeps the queue, instead of running through all of it; *play* tries again.
- **Smaller repairs:** play and skip start the waiting queue when Spotify is paused in its own app; joining from the web remote also posts the now-playing panel (in the voice channel's chat, when no command was used yet); a full disk no longer ends FleetSound; a damaged state file is set aside rather than written over, favourites and all.
- **Fixes:** the System tab no longer sticks out of its panel in a window around 900 to 960 pixels wide; seeking just as the song changes no longer jumps in the next song; who joined the channel (name and Discord id) and the session's recap are no longer sent along to every open browser, where nothing showed them; the channel and its listeners are forgotten once FleetSound leaves.

## 1.2.0 (2026-12-22)

- **Your favourites, in the web remote.** A tab with the songs you hearted, newest first: queue one, remove one, or queue them shuffled.
- **Admins and everyone else.** With `ADMIN_ROLE` set, stopping, the volumes, clearing the queue, removing other people's songs, the System tab and the engine log are for admins, in the web remote and as slash commands (`/stop`, `/leave`, `/clear`, `/volume <level>`, `/remove`). Everyone still plays, pauses, skips, queues, removes their own songs and uses the soundboard. Without it, nothing changes.
- **An account menu.** Your picture opens a small menu with your name, whether you are an admin, and the way out, instead of signing you out at once.
- **Simpler on a phone.** The waveform is low there, so the queue and sounds show without scrolling.
- **Finding a sound:** type in the soundboard's field to narrow it down. Both volume sliders say what they are for.
- **Commands and shortcuts** moved from the Discord tab to a **?** at the top; the tab is only in the simulation now. The audio details beside the waveform moved to the System tab.
- The progress bar works with the arrow keys, and the waveform no longer keeps drawing while nothing moves.
- **Fixes:** uploading a sound under an existing name no longer replaces it (only admins can); everyone's browser gets only their own favourites and intro; a hiccup at Discord no longer takes an admin's rights away for a minute, and a changed role shows on open pages by itself.

## 1.1.8 (2026-12-21)

- **Updates reach every browser at once.** The page asks for its script and styles by version, so a browser that kept an old `app.js` (Cloudflare tells it to for 4 hours when an app says nothing, as FleetSound did up to 1.1.5) no longer runs it next to a new page. That left the soundboard volume slider moving without doing anything.

## 1.1.7 (2026-12-21)

- **The soundboard volume slider works in every browser.** It no longer rewrote its own value while being moved (which kept some browsers from reporting the change), the server's updates no longer move it back mid-drag, and a release anywhere saves it.
- **Sounds are louder, and the music stays as it is.** At a soundboard volume of 100% sounds are now about as loud as the music (measured: from about 9 dB quieter to within 2 dB), and 200% puts them clearly above it. The music is no longer ducked under sounds.
- **Fixes:** a sound whose decoder closed without finishing no longer lingers in the mix, and music on its own is never touched by the limiter.

## 1.1.6 (2026-12-21)

- **No stale web remote after an update.** Its files are sent as private and revalidated (with an ETag, so an unchanged file is a quick 304), so a CDN such as Cloudflare no longer serves an old `app.js` next to a new page; API answers are never stored along the way.

## 1.1.5 (2026-12-21)

- **A louder soundboard.** The music ducks by about 6 dB while a sound plays and comes back gently after, and the Sounds tab has the soundboard's own volume, up to 200%. A soft limiter keeps loud sounds over loud music from clipping.

## 1.1.4 (2026-12-21)

- **Every command explained.** `/help` now answers only whoever asked, with what each command does, and the web remote lists the same under Discord → Slash commands.

## 1.1.3 (2026-12-21)

- **Admins.** `ADMIN_ROLE` names a role in your server whose members may change the settings, control Spotify Connect and remove sounds; everyone else still plays, queues and uses the soundboard. The server's owner and the access token always may. Without it, nothing changes.
- **The Spotify pairing link** is shown to admins only, and no longer written to the log or into refusals: whoever opens it logs their own account in.

## 1.1.2 (2026-12-21)

- **Intros and favourites follow your Discord account**, not your nickname: changing it keeps them, and someone taking an old nickname gets nothing. Profiles saved by nickname move over by themselves.
- **Sturdier.** The listen-along stream restarts by itself if its encoder dies; a stopped download lets waiting readers go; sound uploads are processed one at a time without blocking the music; a song over half an hour is no longer preloaded, so two long mixes can't crowd the container's memory.
- **Fixes.** The web remote works in browsers that block storage; the volume slider no longer stops following others after a click without a change; the sign-in pages send the same security headers as the app, and signing out works only from FleetSound itself; favourites are shuffled evenly.
- **Releases** stop before building images when CHANGELOG.md has no section for the version.

## 1.1.1 (2026-12-21)

- **Suggestions as you type.** `/play` in Discord and the search field in the web remote suggest your favourites and recently played songs first, then YouTube's own searches; pick one with the arrow keys or a tap. `SEARCH_SUGGESTIONS=off` keeps the typed text from YouTube's suggestion service.

## 1.1.0 (2026-12-21)

A soundboard with intros, synced lyrics, autoplay and fair turns, and everything feels quicker.

- **Soundboard.** Upload short clips in the web remote (drag and drop, up to 5 MB); they are cut to 15 seconds and evened out in loudness. Play them over the music, or while it is paused, from the web remote, with `/sound` (with autocomplete) or with the buttons `/soundboard` posts. Stored in `SOUNDS_DIR`.
- **Intros.** Everyone can pick a soundboard sound that plays when they join the voice channel (`/intro`, or in the Sounds tab), at most once a minute.
- **Lyrics.** The web remote shows synced lyrics from LRCLIB in the stage, the current line lit; tap a line to jump there. The version timed for the very upload is preferred (a music video often starts later than the album). `LYRICS=off` turns it off.
- **Autoplay.** When the queue runs out, FleetSound keeps going with a related song from YouTube's mix for the last one, never one played lately (nor another upload or remix of it). It shows as up next, so it follows without a gap. `/autoplay` or the switch under the queue.
- **Take turns.** With it on, everyone's first song plays before anyone's second (`/turns`, or the switch under the queue).
- **Listen along.** The web remote's headphones button plays the same audio as the voice channel in the browser (an MP3 stream from the server, encoded once for everyone, only while someone listens). The phone's lock screen shows the song. Only for people who are signed in.
- **Favourites.** The heart in the web remote or `/like` saves the playing song; `/favorites` (or the button in an empty queue) queues yours, shuffled.
- **Recaps.** When FleetSound leaves a voice channel after three songs or more, it posts the set: songs, time, top DJ, the song on repeat and the quickest skip. `/recap` does the same for the last seven days. Plays are kept for 30 days in `STATE_PATH`.
- **A clearer queue.** The web remote's queue shows what is playing, what is up next (with covers, the total time and a Clear button) and the last five songs, which you can queue again. Songs move by their grip, with a mouse, a finger or the arrow keys.
- **Quicker.** A skip or seek cuts the old song at once and starts after half a second of buffer instead of one. Slash commands run while Discord is still being told, panel updates follow in a quarter of a second, and the web remote gets a small tick each second instead of the whole state. The clock follows what was actually played, so lyrics and the progress bar no longer run ahead.
- **One audio stream.** Music and sounds are mixed into one stream that Discord plays for as long as FleetSound is in the channel, with small buffers behind it, so a sound starts within about a quarter of a second, also over music. Listeners in the browser hear the volume and the sounds too.
- **Safer uploads.** ffmpeg reads an uploaded sound only as an ordinary audio or video file, never as a playlist or anything else that points to other files or URLs.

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
