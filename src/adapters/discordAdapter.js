import { AdminOnlyError, UserError } from '../core/errors.js';
import { AUTOPLAY, LOOP_MODES, shuffled, veiled } from '../core/audioEngine.js';

export const COMMAND_HELP = [
  ['/play <search, link>', 'Queue a song or playlist (YouTube or Spotify)'],
  ['/pause · /resume', 'Pause or continue'],
  ['/skip · /previous', 'Next or previous song'],
  ['/seek <1:30>', 'Jump to a time in the song'],
  ['/nowplaying', 'What is playing, with progress'],
  ['/queue', 'What is up next'],
  ['/shuffle', 'Shuffle the queue'],
  ['/loop [off|track|queue]', 'Repeat the song or the queue'],
  ['/remove <number> · /clear', 'Remove a song of yours, or (admins) all'],
  ['/volume <0-100>', 'Show, or (admins) set the volume'],
  ['/stop', 'Stop; the queue stays (admins)'],
  ['/autoplay', 'Keep playing related songs when the queue runs out (on/off)'],
  ['/turns', 'Take turns: everyone\'s first song before anyone\'s second (on/off)'],
  ['/secret', 'Hide who picked a song until it is over (on/off)'],
  ['/join · /leave', 'Bring FleetSound in, or (admins) send it away'],
  ['/sound <name>', 'Play a soundboard sound over the music'],
  ['/soundboard', 'Post the soundboard as buttons'],
  ['/intro [sound|off]', 'The sound that plays when you join voice'],
  ['/outro [sound|off]', 'The sound that plays when you leave voice'],
  ['/playlist <name>', 'Queue a playlist from the web remote'],
  ['/like · /favorites', 'Save the song that plays, or queue your favourites'],
  ['/note [text]', 'Leave a line on the song that plays; without text it goes'],
  ['/recap [week|month|year]', 'What the server listened to'],
];

// Only for admins (ADMIN_ROLE), as in the Web UI. /leave ends the music for everyone, like
// /stop; /volume without a number only shows it.
const ADMIN_COMMANDS = new Set(['/stop', '/clear', '/leave']);
const forAdmins = (cmd, arg) => ADMIN_COMMANDS.has(cmd) || (cmd === '/volume' && arg !== '');

const RECAPS = { 7: 'This week on FleetSound', 30: 'This month on FleetSound', 365: 'This year on FleetSound' };
const RECAP_DAYS = { week: 7, month: 30, year: 365 };

const LOOP_LABEL = { off: 'Repeat off', track: 'Repeating this song', queue: 'Repeating the queue' };

/** 75 → "1:15", 3725 → "1:02:05". */
export function formatTime(seconds = 0) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${rest}` : `${m}:${rest}`;
}

/** "90", "1:30" or "1:02:03" → seconds, or null. */
export function parseTime(text) {
  if (!/^\d+(:\d{1,2}){0,2}$/.test(String(text).trim())) return null;
  return String(text).trim().split(':').reduce((total, part) => total * 60 + Number(part), 0);
}

/** A 16-step bar: "━━━━━●──────────". */
export function progressBar(elapsed, duration, steps = 16) {
  const at = duration ? Math.min(steps - 1, Math.floor((elapsed / duration) * steps)) : 0;
  return '━'.repeat(at) + '●' + '─'.repeat(steps - at - 1);
}

/** A recap as one line of plain text, for the simulator's chat. */
function recapText(recap) {
  const head = recap.kind === 'session' ? "That's a wrap" : `The last ${recap.days} days`;
  const dj = recap.topDj ? ` Top DJ: ${recap.topDj.name} (${recap.topDj.count}).` : '';
  const repeat = recap.onRepeat ? ` On repeat: ${recap.onRepeat.title} (${recap.onRepeat.count}×).` : '';
  const skips = recap.skipped ? ` Skipped: ${recap.skipped}.` : '';
  return `${head}: ${songs(recap.songs)}, ${formatTime(recap.seconds)}.${dj}${repeat}${skips}`;
}

/** Markdown-safe text: a title like "Song [Remix](x)" must not become a link of its own. */
export const escapeMarkdown = (text) => String(text).replace(/[\\[\]()*_~`|>]/g, '\\$&');
/** A title as a link. In there Discord shows an escaped bracket with its backslash, so [ ] become ( ), which need none. */
export const trackLink = (t) =>
  /^https?:\/\/[^\s)]+$/.test(t.sourceUrl ?? '')
    ? `[${String(t.title).replaceAll('[', '(').replaceAll(']', ')').replace(/[\\*_~`|>]/g, '\\$&')}](${t.sourceUrl})`
    : escapeMarkdown(t.title);

/** A milestone as one line. */
const milestoneText = ({ total, title, by }) => `That was song number ${total.toLocaleString('en-US')}: "${title}", picked by ${by}.`;

const songs = (count) => `${count} ${count === 1 ? 'song' : 'songs'}`;

/**
 * Turns slash-command text into engine calls. Shared by the simulator and the live gateway.
 * Each result is { ok, reply, card }: `reply` is plain text (the simulator's chat), `card`
 * a neutral description the live gateway renders as a Discord embed.
 */
export class DiscordAdapter {
  constructor({ engine, eventBus, diary = null, soundboard = null, profiles = null, suggestions = null, features = null, notes = null, playlists = null, about = () => ({}) }) {
    this.engine = engine;
    this.suggestions = suggestions;
    this.features = features;
    this.notes = notes;
    this.playlists = playlists;
    this.about = about; // (track) → { times, first, note }: what there is to say about it
    this.profiles = profiles;
    this.eventBus = eventBus;
    this.diary = diary;
    this.soundboard = soundboard;
    // A session's recap and a milestone also show in the Web UI's Discord feed.
    eventBus.subscribe((event, payload) => {
      if (event === 'recap') this.#pushMessage('FleetSound Bot', recapText(payload), true);
      if (event === 'milestone') this.#pushMessage('FleetSound Bot', milestoneText(payload), true);
    });
    this.messages = [
      {
        id: 'welcome',
        author: 'FleetSound Bot',
        isBot: true,
        time: new Date().toLocaleTimeString('en-GB', { hour12: false }),
        text: 'Try /play lofi, /play <Spotify link>, /queue or /help.',
      },
    ];
  }

  /** (userId) → brings FleetSound to the voice channel that member is in; set by the Discord gateway. */
  joinMember = null;

  getMessages() {
    return this.messages;
  }

  #pushMessage(author, text, isBot = false) {
    const msg = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      author,
      isBot,
      time: new Date().toLocaleTimeString('en-GB', { hour12: false }),
      text,
    };
    this.messages.push(msg);
    if (this.messages.length > 40) this.messages.shift();
    this.eventBus.emit('discord', this.messages);
    return msg;
  }

  /**
   * `user` is who is shown; `id` their Discord id, which their intro, favourites and songs in
   * the queue belong to; `admin` whether they may use the commands for admins.
   */
  async handleCommand(user, rawCommand, id = null, admin = false) {
    const input = String(rawCommand || '').trim();
    if (!input) return { ok: false, reply: 'Empty command.' };

    this.#pushMessage(user, input, false);
    const [cmdRaw, ...rest] = input.split(/\s+/);
    const cmd = cmdRaw.toLowerCase();
    const arg = rest.join(' ').trim();

    let result;
    try {
      if (!admin && forAdmins(cmd, arg)) throw new AdminOnlyError();
      if (this.features?.allows(cmd) === false) throw new UserError('That is turned off here.');
      result = await this.#run(cmd, arg, user, id ? { id, name: user } : user, { id, name: user, admin });
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      result = { ok: false, reply: err.message };
    }
    result = { ok: true, ...result };

    this.#pushMessage('FleetSound Bot', result.reply, true);
    return result;
  }

  /** The card for what is playing now (also used by the live now-playing panel). */
  nowPlayingCard(full = this.engine.getState(), { progress = true } = {}) {
    const state = veiled(full);
    const t = state.currentTrack;
    if (!t) return null;
    const spotify = state.activeSource === 'SPOTIFY_CONNECT';
    const timing = progress
      ? `\`${formatTime(t.elapsed)}\` ${progressBar(t.elapsed, t.duration)} \`${formatTime(t.duration)}\``
      : `\`${formatTime(t.duration)}\``;
    return {
      title: state.isPlaying ? 'Now playing' : 'Paused',
      description: `**${trackLink(t)}**\n${escapeMarkdown(t.artist)}\n\n${timing}${this.#aside(state)}`,
      thumbnail: t.thumbnail,
      accent: spotify ? 'spotify' : 'queue',
      fields: [
        { name: 'Requested by', value: escapeMarkdown(t.requestedBy), inline: true },
        { name: 'Up next', value: state.queue[0] ? escapeMarkdown(state.queue[0].title) : (spotify ? 'Spotify decides' : 'Nothing'), inline: true },
        { name: 'Volume', value: `${state.volume}%`, inline: true },
      ],
      footer: `${spotify ? 'Spotify Connect' : `${state.queue.length} in queue`} · ${LOOP_LABEL[state.loopMode]}`,
    };
  }

  /** What else there is to say on the card: the song's note, how often it played before, and whose the last one was. */
  #aside({ currentTrack, secret, recent }) {
    const { times, first, note } = this.about(currentTrack);
    const lines = [];
    if (note) lines.push(`“${escapeMarkdown(note.text)}” · ${escapeMarkdown(note.by)}`);
    if (times) lines.push(`Played ${times === 1 ? 'once' : `${times} times`} before${secret ? '' : `, first by ${escapeMarkdown(first.by)}`}`);
    const [last] = recent;
    if (secret && last && last.requestedBy !== AUTOPLAY) lines.push(`The one before was ${escapeMarkdown(last.requestedBy)}'s`);
    return lines.length ? `\n\n${lines.join('\n')}` : '';
  }

  /** The card for a milestone: the 100th song, the 1000th… */
  milestoneCard(song) {
    return {
      title: `Song number ${song.total.toLocaleString('en-US')}`,
      description: `**${trackLink(song)}**\n${escapeMarkdown(song.artist)}`,
      thumbnail: song.thumbnail,
      footer: `Picked by ${song.by}`,
    };
  }

  /** The card for a recap: a session's set when FleetSound leaves, or the days /recap looks back. */
  recapCard(recap) {
    const session = recap.kind === 'session';
    const shown = session ? recap.setlist.slice(0, 10) : [];
    const setlist = shown.map((t, i) => `\`${i + 1}.\` ${escapeMarkdown(t.title)} · ${escapeMarkdown(t.artist)}`).join('\n');
    const more = recap.setlist.length > shown.length && session ? `\n…and ${recap.setlist.length - shown.length} more` : '';
    const fields = [];
    if (recap.topDj) fields.push({ name: 'Top DJ', value: `${escapeMarkdown(recap.topDj.name)} · ${songs(recap.topDj.count)}`, inline: true });
    if (recap.onRepeat) fields.push({ name: 'On repeat', value: `${escapeMarkdown(recap.onRepeat.title)} · ${recap.onRepeat.count}×`, inline: true });
    if (recap.skipped) {
      const quickest = recap.quickestSkip ? `\nquickest: ${escapeMarkdown(recap.quickestSkip.title)} after ${formatTime(recap.quickestSkip.played)}` : '';
      fields.push({ name: 'Skipped', value: `${songs(recap.skipped)}${quickest}`, inline: true });
    }
    const where = session && recap.channel ? ` in ${escapeMarkdown(recap.channel)}` : '';
    return {
      title: session ? "That's a wrap" : RECAPS[recap.days],
      description: `**${songs(recap.songs)} · ${formatTime(recap.seconds)}**${where}${setlist ? `\n\n${setlist}${more}` : ''}`,
      fields,
      footer: session ? '/recap shows the whole week' : `The last ${recap.days} days`,
    };
  }

  async #run(cmd, arg, user, who, by) {
    const engine = this.engine;
    const refused = (res) => ({ ok: false, reply: res.reason ?? 'That did not work.' });

    switch (cmd) {
      case '/play': {
        if (!arg) return { ok: false, reply: 'Usage: /play <search, YouTube link or Spotify link>' };
        const res = await engine.enqueue(arg, user, 'discord', by.id);
        const [first] = res.added;
        if (res.added.length > 1) {
          return {
            reply: `Queued ${res.added.length} tracks for ${user}.`,
            card: {
              title: `Added ${res.added.length} songs`,
              description: res.added.slice(0, 5).map((t, i) => `${i + 1}. ${escapeMarkdown(t.title)} · ${escapeMarkdown(t.artist)}`).join('\n')
                + (res.added.length > 5 ? `\n…and ${res.added.length - 5} more` : ''),
              thumbnail: first.thumbnail,
              footer: `Requested by ${user}`,
            },
          };
        }
        const position = engine.queue.findIndex((t) => t.id === first.id) + 1;
        return {
          reply: `Queued "${first.title}" (${first.streamInfo.bitrate}).`,
          card: {
            title: 'Added to queue',
            description: `**${trackLink(first)}**\n${escapeMarkdown(first.artist)}`,
            thumbnail: first.thumbnail,
            fields: [
              { name: 'Length', value: formatTime(first.duration), inline: true },
              { name: 'Position', value: position ? String(position) : 'Playing now', inline: true },
              { name: 'Requested by', value: user, inline: true },
            ],
          },
        };
      }

      case '/skip': {
        const res = engine.skip(user, by.id);
        if (!res.ok) return refused(res);
        if (res.pending) return { reply: `Skipped by ${user}.` };
        return { reply: res.currentTrack ? `Skipped by ${user}. Now playing: ${res.currentTrack.title}.` : `Skipped by ${user}. Queue is now empty.` };
      }

      case '/previous':
      case '/prev': {
        const res = engine.previous(user);
        return res.ok ? { reply: engine.currentTrack ? `Back to: ${engine.currentTrack.title}.` : 'Nothing to go back to.' } : refused(res);
      }

      case '/pause':
      case '/resume': {
        const playing = cmd === '/resume';
        const res = playing ? engine.resume(user) : engine.pause(user);
        if (!res.ok) return refused(res);
        if (res.unchanged) return { reply: playing ? 'Already playing.' : 'Already paused.' };
        return { reply: playing ? `Resumed by ${user}.` : `Paused by ${user}.` };
      }

      case '/seek': {
        const seconds = parseTime(arg);
        if (seconds === null) return { ok: false, reply: 'Usage: /seek <seconds or m:ss>, for example /seek 1:30' };
        const res = engine.seek(seconds, user);
        return res.ok ? { reply: `Jumped to ${formatTime(res.elapsed)}.` } : refused(res);
      }

      case '/stop': {
        engine.stop(user);
        return { reply: `Playback stopped by ${user}.` };
      }

      case '/volume': {
        const num = Number(arg);
        if (!arg || Number.isNaN(num)) return { reply: `Current volume: ${engine.volume}%. Usage: /volume <0-100>.` };
        return { reply: `Volume set to ${engine.setVolume(num, user).volume}% by ${user}.` };
      }

      case '/shuffle': {
        if (engine.queue.length < 2) return { ok: false, reply: 'There is nothing to shuffle yet.' };
        engine.shuffleQueue(user);
        return { reply: `Shuffled ${engine.queue.length} songs.` };
      }

      case '/loop': {
        const mode = arg ? arg.toLowerCase() : undefined;
        if (mode && !LOOP_MODES.includes(mode)) return { ok: false, reply: 'Usage: /loop [off|track|queue]' };
        const res = engine.setLoop(mode, user);
        return { reply: `${LOOP_LABEL[res.loopMode]}.` };
      }

      case '/remove': {
        const position = Number(arg);
        if (!Number.isInteger(position) || position < 1) return { ok: false, reply: 'Usage: /remove <number from /queue>' };
        const res = engine.removeAt(position, user, by);
        return res.ok ? { reply: `Removed "${res.removed.title}".` } : refused(res);
      }

      case '/clear': {
        const res = engine.clearQueue(user);
        return { reply: res.removed ? `Cleared ${songs(res.removed)} from the queue.` : 'The queue was already empty.' };
      }

      case '/autoplay': {
        const res = engine.setAutoplay(!engine.autoplay, user);
        return { reply: res.autoplay ? 'Autoplay on: when the queue runs out, related songs follow.' : 'Autoplay off.' };
      }

      case '/turns': {
        const res = engine.setFairQueue(!engine.fairQueue, user);
        return { reply: res.fairQueue ? "Taking turns: everyone's first song plays before anyone's second." : 'Taking turns off: songs play in the order they were added.' };
      }

      case '/secret': {
        const res = engine.setSecret(!engine.secret, user);
        return { reply: res.secret ? 'Secret queue on: who picked a song shows once it is over.' : 'Secret queue off.' };
      }

      case '/note': {
        if (!this.notes) return { ok: false, reply: 'There are no notes here.' };
        const track = engine.currentTrack;
        const res = this.notes.write(track, arg, by);
        return { reply: res.note ? `Your note is on "${track.title}": it shows whenever it plays.` : `No note on "${track.title}" any more.` };
      }

      case '/nowplaying':
      case '/np': {
        const state = engine.getState();
        const card = this.nowPlayingCard(state);
        if (!card) return { reply: 'Nothing is playing. Use /play to start.' };
        const t = state.currentTrack;
        return { reply: `Now playing: ${t.title} (${formatTime(t.elapsed)} / ${formatTime(t.duration)}).`, card };
      }

      case '/queue': {
        const state = veiled(engine.getState());
        if (!state.currentTrack && state.queue.length === 0) return { reply: 'Queue is empty. Use /play <query> to add a track.' };
        const shown = state.queue.slice(0, 10);
        const total = state.queue.reduce((sum, t) => sum + (t.duration || 0), 0);
        const now = state.currentTrack ? `**Now:** ${trackLink(state.currentTrack)} · ${escapeMarkdown(state.currentTrack.artist)}` : '**Now:** nothing';
        const next = shown.map((t, i) => `\`${i + 1}.\` ${escapeMarkdown(t.title)} · ${escapeMarkdown(t.artist)} \`${formatTime(t.duration)}\``).join('\n');
        return {
          reply: `Now playing: ${state.currentTrack?.title ?? 'None'}\n${shown.map((t, i) => `${i + 1}. ${t.title} (${t.requestedBy})`).join('\n') || 'No upcoming tracks.'}`,
          card: {
            title: 'Queue',
            description: `${now}\n\n${next || 'Nothing up next.'}${state.queue.length > 10 ? `\n…and ${state.queue.length - 10} more` : ''}`,
            footer: `${songs(state.queue.length)} · ${formatTime(total)} · ${LOOP_LABEL[state.loopMode]}`,
          },
        };
      }

      case '/jam': {
        const res = engine.toggleSpotifyJam(user);
        if (!res.ok) return refused(res);
        return { reply: res.jamActive ? `Spotify Jam started: ${res.jamUrl}` : 'Spotify Jam ended.' };
      }

      case '/join': {
        engine.joinVoice(arg || '#music-lounge');
        return { reply: `Joined ${engine.voiceChannel.name}.` };
      }

      case '/leave': {
        engine.leaveVoice(`/leave by ${user}`);
        return { reply: `Left voice channel (${user}).` };
      }

      case '/sound': {
        if (!this.soundboard) return { ok: false, reply: 'There is no soundboard here.' };
        if (!arg) return { ok: false, reply: `Usage: /sound <name>. Sounds: ${this.soundboard.list().join(', ') || 'none yet (add them in the Web UI)'}.` };
        const res = this.soundboard.play(arg, user, by.id);
        return { reply: `${user} played "${res.name}".` };
      }

      case '/intro':
      case '/outro': {
        if (!this.soundboard || !this.profiles) return { ok: false, reply: 'There is no soundboard here.' };
        const which = cmd.slice(1);
        if (!arg) {
          const sound = this.profiles.intro(who, which);
          return { reply: sound ? `Your ${which} is "${sound}". ${cmd} off removes it.` : `You have no ${which} yet: ${cmd} <sound> picks one.` };
        }
        const res = this.soundboard.setIntro(arg.toLowerCase() === 'off' ? null : arg, who, which);
        return { reply: res.intro ? `"${res.intro}" plays when you ${which === 'intro' ? 'join' : 'leave'} voice.` : `Your ${which} is off.` };
      }

      case '/like': {
        if (!this.profiles) return { ok: false, reply: 'Favourites are not available here.' };
        const res = this.profiles.toggleFavorite(who, engine.currentTrack);
        return { reply: res.liked ? `Saved "${res.title}" to your favourites. /favorites plays them.` : `Removed "${res.title}" from your favourites.` };
      }

      case '/favorites':
      case '/favourites': {
        const saved = this.profiles?.favorites(who) ?? [];
        if (!saved.length) return { ok: false, reply: 'No favourites yet: /like saves the song that plays.' };
        // Shuffled, and at most 50 at a time.
        const picked = shuffled(saved).slice(0, 50);
        const res = engine.enqueueSaved(picked, user, by.id);
        return {
          reply: `Queued ${res.added.length} of ${user}'s favourites.`,
          card: { title: `${user}'s favourites`, description: `${songs(res.added.length)}, shuffled${saved.length > 50 ? ` (50 of ${saved.length})` : ''}.` },
        };
      }

      case '/playlist': {
        const list = arg && this.playlists?.find(arg);
        if (!list) return { ok: false, reply: arg ? `There is no playlist "${arg}". Make or import one in the web remote.` : 'Usage: /playlist <name>' };
        if (!list.songs.length) return { ok: false, reply: `"${list.name}" has no songs yet.` };
        const res = engine.enqueueSaved(list.songs.slice(0, 100), user, by.id);
        return {
          reply: `Queued ${songs(res.added.length)} from "${list.name}".`,
          card: { title: list.name, description: `${songs(res.added.length)}${list.songs.length > 100 ? ` (the first of ${list.songs.length})` : ''} · ${list.by}'s playlist` },
        };
      }

      case '/soundboard': {
        const names = this.soundboard?.list() ?? [];
        if (!names.length) return { reply: 'The soundboard is empty. Add sounds in the Web UI.' };
        const shown = names.slice(0, 25); // Discord shows at most 25 buttons
        return {
          reply: `Soundboard: ${shown.join(', ')}`,
          card: { title: 'Soundboard', footer: names.length > shown.length ? `${shown.length} of ${names.length} sounds · /sound plays any of them` : 'Tap to play over the music' },
          sounds: shown,
        };
      }

      case '/recap': {
        const days = RECAP_DAYS[arg.toLowerCase() || 'week'];
        if (!days) return { ok: false, reply: 'Usage: /recap [week|month|year]' };
        const recap = this.diary?.last(days);
        if (!recap?.songs) return { reply: `Nothing played in the last ${days} days yet.` };
        return { reply: recapText(recap), card: this.recapCard(recap) };
      }

      case '/help': {
        const commands = COMMAND_HELP.filter(([c]) => this.features?.allows(c.split(' ')[0]) !== false);
        return {
          reply: `Commands: ${commands.map(([c]) => c).join(', ')}`,
          card: {
            title: 'FleetSound commands',
            description: commands.map(([c, d]) => `\`${c}\` ${d}`).join('\n'),
            footer: 'Only you see this · the web remote lists them too, behind the ?',
          },
        };
      }

      default:
        return { ok: false, reply: `Unknown command "${cmd}". Type /help for available commands.` };
    }
  }
}
