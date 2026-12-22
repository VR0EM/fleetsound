import { ChannelType, Client, Events, GatewayIntentBits, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';

import { Admins, isGone } from '../admins.js';
import { UserError } from '../core/errors.js';
import { escapeMarkdown } from './discordAdapter.js';

/** Slash commands registered in the guild. */
export const COMMANDS = [
  new SlashCommandBuilder()
    .setName('play')
    .setDescription('Queue a song or playlist: search text, a YouTube link or a Spotify link')
    .addStringOption((o) => o.setName('query').setDescription('What to play').setRequired(true).setMaxLength(500).setAutocomplete(true)),
  new SlashCommandBuilder().setName('skip').setDescription('Skip to the next song'),
  new SlashCommandBuilder().setName('previous').setDescription('Back to the previous song'),
  new SlashCommandBuilder().setName('pause').setDescription('Pause playback'),
  new SlashCommandBuilder().setName('resume').setDescription('Resume playback'),
  new SlashCommandBuilder()
    .setName('seek')
    .setDescription('Jump to a time in the song')
    .addStringOption((o) => o.setName('time').setDescription('Seconds or m:ss, e.g. 1:30').setRequired(true).setMaxLength(8)),
  new SlashCommandBuilder().setName('nowplaying').setDescription('What is playing, with progress'),
  new SlashCommandBuilder().setName('queue').setDescription('What is up next'),
  new SlashCommandBuilder().setName('shuffle').setDescription('Shuffle the queue'),
  new SlashCommandBuilder()
    .setName('loop')
    .setDescription('Repeat the song or the queue')
    .addStringOption((o) =>
      o.setName('mode').setDescription('Leave empty to switch to the next mode').addChoices(
        { name: 'off', value: 'off' },
        { name: 'this song', value: 'track' },
        { name: 'the queue', value: 'queue' }
      )
    ),
  new SlashCommandBuilder()
    .setName('remove')
    .setDescription('Remove a song from the queue')
    .addIntegerOption((o) => o.setName('number').setDescription('Its number in /queue').setRequired(true).setMinValue(1)),
  new SlashCommandBuilder().setName('clear').setDescription('Empty the queue'),
  new SlashCommandBuilder()
    .setName('volume')
    .setDescription('Show or set the volume')
    .addIntegerOption((o) => o.setName('level').setDescription('0–100').setMinValue(0).setMaxValue(100)),
  new SlashCommandBuilder().setName('stop').setDescription('Stop playback (the queue stays)'),
  new SlashCommandBuilder().setName('autoplay').setDescription('Keep playing related songs when the queue runs out (on/off)'),
  new SlashCommandBuilder().setName('turns').setDescription("Take turns: everyone's first song before anyone's second (on/off)"),
  new SlashCommandBuilder().setName('secret').setDescription('Hide who picked a song until it is over (on/off)'),
  new SlashCommandBuilder().setName('join').setDescription('Bring FleetSound to your voice channel'),
  new SlashCommandBuilder().setName('leave').setDescription('Disconnect FleetSound from voice'),
  new SlashCommandBuilder()
    .setName('sound')
    .setDescription('Play a soundboard sound over the music')
    .addStringOption((o) => o.setName('name').setDescription('Which sound').setRequired(true).setAutocomplete(true).setMaxLength(32)),
  new SlashCommandBuilder().setName('soundboard').setDescription('Post the soundboard as buttons'),
  new SlashCommandBuilder()
    .setName('intro')
    .setDescription('The sound that plays when you join voice')
    .addStringOption((o) => o.setName('sound').setDescription('A soundboard sound, or "off"').setAutocomplete(true).setMaxLength(32)),
  new SlashCommandBuilder()
    .setName('outro')
    .setDescription('The sound that plays when you leave voice')
    .addStringOption((o) => o.setName('sound').setDescription('A soundboard sound, or "off"').setAutocomplete(true).setMaxLength(32)),
  new SlashCommandBuilder().setName('like').setDescription('Save the song that plays to your favourites (again to remove it)'),
  new SlashCommandBuilder().setName('favorites').setDescription('Queue your favourite songs, shuffled'),
  new SlashCommandBuilder()
    .setName('playlist')
    .setDescription('Queue a playlist from the web remote')
    .addStringOption((o) => o.setName('name').setDescription('Which playlist').setRequired(true).setAutocomplete(true)),
  new SlashCommandBuilder()
    .setName('note')
    .setDescription('Leave a line on the song that plays, shown whenever it plays')
    .addStringOption((o) => o.setName('text').setDescription('Leave empty to take it away').setMaxLength(120)),
  new SlashCommandBuilder()
    .setName('recap')
    .setDescription('What the server listened to')
    .addStringOption((o) =>
      o.setName('time').setDescription('Leave empty for the last seven days').addChoices(
        { name: 'week', value: 'week' },
        { name: 'month', value: 'month' },
        { name: 'year', value: 'year' }
      )
    ),
  new SlashCommandBuilder().setName('help').setDescription('What every command does (only you see it)'),
].map((command) => command.toJSON());

const NO_VOICE_NEEDED = new Set(['queue', 'nowplaying', 'recap', 'soundboard', 'help', 'autoplay', 'turns', 'secret', 'intro', 'outro', 'note', 'like']);
// Commands whose answer only matters to whoever used them: no message in the channel.
const QUIET = new Set(['sound', 'intro', 'outro', 'note', 'like', 'help']);
const PICKS = new Set(['play', 'favorites', 'playlist']); // and these while who picks a song is a secret
const NO_MENTIONS = { parse: [] }; // track titles must never ping @everyone
const UNKNOWN_MESSAGE = 10008; // Discord's code for a message that was deleted
const COLORS = { card: 0xe8e6e3, error: 0xed4245 };

/** A neutral card from DiscordAdapter as Discord embed data. */
export function toEmbed(card, { error = false } = {}) {
  return {
    color: error ? COLORS.error : COLORS.card,
    ...(card.title && { title: card.title.slice(0, 256) }),
    ...(card.description && { description: card.description.slice(0, 4096) }),
    ...(card.fields?.length && { fields: card.fields.map((f) => ({ ...f, value: String(f.value || '—').slice(0, 1024) })) }),
    ...(/^https:\/\//.test(card.thumbnail ?? '') && { thumbnail: { url: card.thumbnail } }),
    ...(card.footer && { footer: { text: card.footer.slice(0, 2048) } }),
  };
}

/** The now-playing panel's buttons, reflecting play/pause and repeat. */
export function panelButtons(state) {
  const button = (action, emoji, { active = false, disabled = false } = {}) => ({
    type: 2,
    style: active ? 1 : 2, // primary when on, secondary otherwise
    custom_id: `fleetsound:${action}`,
    emoji: { name: emoji },
    disabled,
  });
  return [
    {
      type: 1,
      components: [
        button('previous', '⏮️'),
        button('toggle', state.isPlaying ? '⏸️' : '▶️'),
        button('skip', '⏭️'),
        button('shuffle', '🔀', { disabled: state.queue.length < 2 }),
        button('loop', state.loopMode === 'track' ? '🔂' : '🔁', { active: state.loopMode !== 'off' }),
      ],
    },
  ];
}

/** A /play suggestion as a Discord choice: "♥ Song · Artist", its link or search as the value. */
export function suggestionChoice({ label, detail, value, kind }) {
  const mark = { favorite: '♥ ', recent: '↺ ' }[kind] ?? '';
  return { name: `${mark}${label}${detail ? ` · ${detail}` : ''}`.slice(0, 100), value: value.slice(0, 100) };
}

/** Soundboard buttons: five rows of five, at most. */
export function soundButtons(names) {
  const rows = [];
  for (let i = 0; i < names.length && rows.length < 5; i += 5) {
    rows.push({
      type: 1,
      components: names.slice(i, i + 5).map((name) => ({ type: 2, style: 2, custom_id: `fleetsound:sound:${name}`, label: name.slice(0, 80) })),
    });
  }
  return rows;
}

const PANEL_RIGHTS = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks];

/** Where the panel goes after someone used FleetSound; `current` is where it is now. */
export const panelChannel = ({ appPermissions, channel, member }, current) =>
  appPermissions?.has(PANEL_RIGHTS) === false ? current ?? member?.voice?.channel ?? null : channel;

/** What changes the panel; everything else (like the clock) is left alone. */
export function panelKey(state) {
  const t = state.currentTrack;
  return t ? [t.id, state.isPlaying, state.loopMode, state.volume, state.queue[0]?.id, state.queue.length, state.secret].join('|') : '';
}

/** The link that adds the bot to a server with just the permissions it uses. */
export function inviteUrl(clientId) {
  const permissions = (1n << 10n) | (1n << 11n) | (1n << 14n) | (1n << 20n) | (1n << 21n); // view, send, embed, connect, speak
  return `https://discord.com/oauth2/authorize?client_id=${clientId}&scope=bot+applications.commands&permissions=${permissions}`;
}

/**
 * From the Web UI: brings FleetSound to `channel`, where the member who asks is. Only when
 * it is in no channel (`current`): one click never takes it away from other listeners.
 */
export async function bringTo(channel, { current, join }) {
  if (!channel) throw new UserError('Join a voice channel in Discord first; FleetSound comes to you there.');
  if (current && current.id !== channel.id) {
    throw new UserError(`FleetSound is already in ${current.name}. Go there, or use /join in Discord to move it.`);
  }
  if (!current) {
    await join(channel).catch((err) => {
      if (err instanceof UserError) throw err; // already says what is wrong
      throw new UserError(`${err.message} Is FleetSound allowed to connect and speak there?`);
    });
  }
  return { ok: true, channel: channel.name };
}

/**
 * Whether a member may see a voice channel: they are in it, or Discord shows it to them.
 * Someone Discord didn't tell us about yet sees what everyone in the server does.
 */
export function seesChannel(channel, userId) {
  const { members, roles } = channel.guild;
  return channel.members.has(userId) || channel.permissionsFor(members.cache.get(userId) ?? roles.everyone).has(PermissionFlagsBits.ViewChannel);
}

/**
 * Connects the bot to Discord: slash commands and panel buttons go through the shared
 * DiscordAdapter, voice-channel membership feeds the engine's auto-disconnect, and one
 * "now playing" panel follows the music in the channel where people use FleetSound.
 */
export async function startDiscordGateway({ config, engine, discord, output, eventBus, auth }) {
  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });

  /** For the tip in the settings. A stage has a limit of its own, so there is none for it. */
  const noteBitrate = (channel) => engine.setBitrate(channel.bitrate, channel.type === ChannelType.GuildVoice ? channel.guild.maximumBitrate : channel.bitrate);

  function syncListeners() {
    const channel = output.connectedChannelId && client.channels.cache.get(output.connectedChannelId);
    if (!channel) return;
    noteBitrate(channel);
    const people = [...channel.members.filter((m) => !m.user.bot).values()];
    engine.setVoiceListeners(people.map((m) => m.displayName), people.map((m) => m.id), people.map((m) => m.displayAvatarURL({ size: 64 })));
  }

  /** Joins a voice channel; the engine counts as in it at once, so a song can be looked up meanwhile. */
  async function joinChannel(channel) {
    // Discord never answers a bot that may not connect; asking anyway would cost the channel it is in.
    if (!channel.joinable) throw new UserError('FleetSound cannot join your voice channel: it is full, or FleetSound is not allowed to connect there.');
    const joining = output.connect(channel).then(syncListeners, (err) => {
      // Not when another join took over meanwhile: that one stands.
      if (!output.connectedChannelId) engine.leaveVoice('Could not join');
      throw err;
    });
    engine.joinVoice(channel.name);
    return joining;
  }

  discord.joinMember = (userId) => {
    const channelId = output.connectedChannelId;
    return bringTo(client.guilds.cache.get(config.discordGuildId)?.voiceStates.cache.get(userId)?.channel, {
      current: channelId && { id: channelId, name: seesChannel(client.channels.cache.get(channelId), userId) ? engine.voiceChannel.name : 'another channel' },
      join: async (channel) => {
        await joinChannel(channel);
        // Nobody used a command yet (after a restart, say): the panel goes to the voice channel's own chat.
        panel.channel ??= channel;
      },
    });
  };

  // A voice connection that drops for good (not a deliberate leave) ends the session.
  output.onDisconnect(() => engine.leaveVoice('Voice connection lost'));

  // --- now-playing panel -----------------------------------------------------------
  const panel = { channel: null, message: null, trackId: null, key: '', timer: null, busy: false, warned: false };

  /** The panel goes where FleetSound is used; where it can't post (a private channel, say), it stays or goes to the voice channel's chat. */
  function follow(interaction) {
    panel.channel = panelChannel(interaction, panel.channel);
  }

  /** One render at a time; changes that arrive meanwhile get one more render after it. */
  async function renderPanel() {
    panel.timer = null;
    if (panel.busy) {
      panel.timer = setTimeout(renderPanel, 300);
      return;
    }
    panel.busy = true;
    try {
      await drawPanel();
    } finally {
      panel.busy = false;
    }
  }

  async function drawPanel() {
    const state = engine.getState();
    const key = panelKey(state);
    if (key === panel.key) return;
    panel.key = key;

    const card = discord.nowPlayingCard(state, { progress: false });
    try {
      if (!card) {
        await panel.message?.delete().catch(() => {});
        panel.message = null;
        panel.trackId = null;
        return;
      }
      const payload = { embeds: [toEmbed(card)], components: panelButtons(state), allowedMentions: NO_MENTIONS };
      if (panel.message && panel.trackId === state.currentTrack.id) {
        try {
          await panel.message.edit(payload);
          return;
        } catch (err) {
          if (err.code !== UNKNOWN_MESSAGE) {
            panel.key = null; // a hiccup: the panel is still there, and brought up to date with the next change
            throw err;
          }
          panel.message = null; // someone deleted it: post a fresh one below
        }
      }
      if (panel.channel) {
        // A new song: post the panel again so it sits at the bottom of the channel, as a
        // silent message (like @silent) so every song change doesn't notify everyone.
        // The old one goes meanwhile, not first.
        panel.message?.delete().catch(() => {});
        panel.message = await panel.channel.send({ ...payload, flags: MessageFlags.SuppressNotifications });
        panel.trackId = state.currentTrack.id;
      }
    } catch (err) {
      // Usually missing channel permissions (Discord codes 50001 and 50013).
      const hint = [50001, 50013].includes(err.code)
        ? 'give FleetSound "View Channel", "Send Messages" and "Embed Links" in the channel where you use it'
        : err.message;
      if (!panel.warned) eventBus.log('discord', `Could not post the now-playing panel: ${hint}.`, 'warn');
      panel.warned = true;
    }
  }

  eventBus.subscribe((event, state) => {
    if (event === 'state' && panelKey(state) !== panel.key && !panel.timer) panel.timer = setTimeout(renderPanel, 250);
    // When FleetSound leaves, the session's set; and when a song would not play, that it didn't.
    // Not in which voice channel that was: some who read along may not see it.
    if (event === 'recap') post(toEmbed(discord.recapCard({ ...state, channel: null })));
    if (event === 'milestone') post(toEmbed(discord.milestoneCard(state)));
    if (event === 'features' && client.isReady()) listCommands().catch((err) => eventBus.log('discord', `Could not update the slash commands: ${err.message}`, 'warn'));
    if (event === 'notice') post(toEmbed({ description: escapeMarkdown(state.text) }, { error: true }));
  });

  /** A card in the channel where FleetSound was last used, silently. */
  async function post(embed) {
    await panel.channel?.send({ embeds: [embed], allowedMentions: NO_MENTIONS, flags: MessageFlags.SuppressNotifications })
      .catch((err) => eventBus.log('discord', `Could not post in the channel where FleetSound was used: ${err.message}`, 'warn'));
  }

  const admins = new Admins({
    role: config.adminRole,
    async fetchMember(userId) {
      const { members } = client.guilds.cache.get(config.discordGuildId);
      try {
        return await members.fetch({ user: userId, force: true });
      } catch (err) {
        if (isGone(err)) members.cache.delete(userId); // no longer in the server: nor are their roles
        throw err;
      }
    },
  });

  /** Discord lists the commands that do something here: not those of what is turned off. */
  async function listCommands() {
    const commands = COMMANDS.filter(({ name }) => discord.features?.allows(`/${name}`) !== false);
    await client.guilds.cache.get(config.discordGuildId)?.commands.set(commands);
    return commands.length;
  }

  // --- Discord events ------------------------------------------------------------------
  client.once(Events.ClientReady, async () => {
    try {
      const guild = await client.guilds.fetch(config.discordGuildId).catch(() => null);
      if (!guild) {
        eventBus.log('discord', `Bot is not in server ${config.discordGuildId}. Invite it: ${inviteUrl(client.application.id)}`, 'error');
        return;
      }
      // The Web UI's Discord sign-in lets in members of this server, under their nickname.
      auth?.useDiscord({
        clientId: client.application.id,
        member: async (userId) => {
          const member = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
          return member && { id: member.id, name: member.displayName, avatar: member.displayAvatarURL({ size: 64 }) };
        },
        isAdmin: (userId) => admins.check(userId),
        isMember: (userId) => admins.isMember(userId),
        meet: (userId) => admins.check(userId), // so their roles, which sees() goes by, are of this minute
        sees: (userId) => {
          const channel = client.channels.cache.get(output.connectedChannelId);
          return !channel || seesChannel(channel, userId);
        },
      });
      const count = await listCommands();
      eventBus.log('discord', `Logged in as ${client.user.tag}; ${count} commands ready in ${guild.name}.`, 'success');
    } catch (err) {
      eventBus.log('discord', `Could not register the slash commands: ${err.message}`, 'error');
    }
  });

  client.on(Events.VoiceStateUpdate, (before, after) => {
    if (after.guild.id !== config.discordGuildId) return;
    if (after.id === client.user.id) {
      // Moving with /join leaves the old channel first: that is not the end of the session.
      if (!after.channelId && engine.voiceChannel.connected && !output.connecting) engine.leaveVoice('Disconnected from Discord');
      else if (after.channelId && after.channelId !== before.channelId) {
        engine.joinVoice(after.channel.name);
        output.setBitrate(after.channel.bitrate);
        setImmediate(syncListeners); // moved by someone: count who is in the new channel
      }
    }
    const botChannel = output.connectedChannelId;
    if (botChannel && (before.channelId === botChannel || after.channelId === botChannel)) syncListeners();
  });

  // A channel's bitrate is the ceiling for our Opus stream: follow it when it changes.
  client.on(Events.ChannelUpdate, (_before, after) => {
    if (after.id !== output.connectedChannelId || !after.bitrate) return;
    output.setBitrate(after.bitrate);
    noteBitrate(after);
  });

  /** Voice rules shared by commands and buttons; returns a refusal, or null. */
  function voiceRefusal(name, memberChannel) {
    if (NO_VOICE_NEEDED.has(name)) return null;
    if (!memberChannel) return 'Join a voice channel first.';
    const botChannel = output.connectedChannelId;
    if (botChannel && botChannel !== memberChannel.id && name !== 'join') {
      return `I'm playing in <#${botChannel}>: join that channel to control me, or use /join.`;
    }
    return null;
  }

  function commandText(interaction) {
    const name = interaction.commandName;
    const option = {
      play: () => interaction.options.getString('query', true),
      seek: () => interaction.options.getString('time', true),
      loop: () => interaction.options.getString('mode') ?? '',
      remove: () => interaction.options.getInteger('number', true),
      volume: () => interaction.options.getInteger('level') ?? '',
      sound: () => interaction.options.getString('name', true),
      playlist: () => interaction.options.getString('name', true),
      intro: () => interaction.options.getString('sound') ?? '',
      outro: () => interaction.options.getString('sound') ?? '',
      note: () => interaction.options.getString('text') ?? '',
      recap: () => interaction.options.getString('time') ?? '',
    }[name];
    return `/${name} ${option ? option() : ''}`.trim();
  }

  async function onButton(interaction) {
    const action = interaction.customId.slice('fleetsound:'.length);
    const member = interaction.member;
    const sound = action.startsWith('sound:') ? action.slice('sound:'.length) : null;
    const refusal = interaction.guildId === config.discordGuildId ? voiceRefusal(sound ? 'sound' : action, member.voice?.channel) : 'Not here.';
    if (refusal) return interaction.reply({ content: refusal, flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });

    if (sound) {
      // The soundboard message stays as it is; only mistakes get an answer.
      const res = await discord.handleCommand(member.displayName, `/sound ${sound}`, member.id, admins.has(member));
      if (!res.ok) return interaction.reply({ content: res.reply, flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
      return interaction.deferUpdate();
    }

    follow(interaction);
    const text = action === 'toggle' ? (engine.isPlaying ? '/pause' : '/resume') : `/${action}`;
    const res = await discord.handleCommand(member.displayName, text, member.id, admins.has(member));
    if (!res.ok) return interaction.reply({ content: res.reply, flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
    return interaction.deferUpdate(); // the panel itself shows the change
  }

  client.on(Events.InteractionCreate, async (interaction) => {
    // Every Discord call can fail (an expired interaction, an API hiccup): never let one escape.
    try {
      if (interaction.isAutocomplete()) await onAutocomplete(interaction);
      else if (interaction.isButton() && interaction.customId.startsWith('fleetsound:')) await onButton(interaction);
      else if (interaction.isChatInputCommand()) await onCommand(interaction);
    } catch (err) {
      eventBus.log('discord', `Interaction failed: ${err.message}`, 'error');
    }
  });

  /** /play suggests songs as you type; /playlist the playlists; /sound, /intro and /outro the soundboard's sounds. */
  async function onAutocomplete(interaction) {
    if (interaction.commandName === 'play') {
      const who = { id: interaction.member.id, name: interaction.member.displayName };
      const items = (await discord.suggestions?.for(String(interaction.options.getFocused() ?? ''), who)) ?? [];
      return interaction.respond(items.slice(0, 25).map(suggestionChoice));
    }
    const typed = String(interaction.options.getFocused() ?? '').toLowerCase();
    if (interaction.commandName === 'playlist') {
      const lists = (discord.playlists?.all() ?? []).filter((l) => l.name.toLowerCase().includes(typed)).slice(0, 25);
      return interaction.respond(lists.map((l) => ({ name: `${l.name} · ${l.by}`.slice(0, 100), value: l.id })));
    }
    const names = [...(interaction.commandName === 'sound' ? [] : ['off']), ...(discord.soundboard?.list() ?? [])];
    const matches = names.filter((n) => n.includes(typed)).slice(0, 25);
    await interaction.respond(matches.map((name) => ({ name, value: name })));
  }

  async function onCommand(interaction) {
    const ephemeral = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
    if (interaction.guildId !== config.discordGuildId) return ephemeral('FleetSound only plays in its home server.');

    const name = interaction.commandName;
    const member = interaction.member;
    const memberChannel = member.voice?.channel;
    const refusal = voiceRefusal(name, memberChannel);
    if (refusal) return ephemeral(refusal);

    follow(interaction);
    /** Refusals and mistakes are only shown to whoever made them. */
    const refuse = async (description) => {
      await interaction.deleteReply().catch(() => {});
      await interaction.followUp({ embeds: [toEmbed({ description }, { error: true })], flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
    };
    // Acknowledged to Discord while the command already runs, not before it (a round trip saved).
    const quiet = QUIET.has(name) || (engine.secret && PICKS.has(name));
    const deferring = interaction.deferReply(quiet ? { flags: MessageFlags.Ephemeral } : {});
    try {
      // Joining (1–2 s) and looking up the song (about 3 s) run side by side.
      let joining = null;
      if (['play', 'join', 'sound', 'favorites', 'playlist'].includes(name) && output.connectedChannelId !== memberChannel.id) {
        joining = joinChannel(memberChannel);
      }

      const [res] = await Promise.all([
        name === 'join' ? { ok: true, reply: `Joined <#${memberChannel.id}>.` } : discord.handleCommand(member.displayName, commandText(interaction), member.id, admins.has(member)),
        joining,
        deferring,
      ]);

      if (!res.ok) return await refuse(res.reply);
      if (quiet) {
        // Only for whoever asked: as a card when there is one (/help), else one line.
        await interaction.editReply(res.card ? { embeds: [toEmbed(res.card)], allowedMentions: NO_MENTIONS } : { content: res.reply, allowedMentions: NO_MENTIONS });
        return;
      }
      const components = res.sounds ? soundButtons(res.sounds) : [];
      await interaction.editReply({ embeds: [toEmbed(res.card ?? { description: res.reply })], components, allowedMentions: NO_MENTIONS });
    } catch (err) {
      eventBus.log('discord', `/${name} failed: ${err.message}`, 'error');
      await deferring.catch(() => {}); // a reply can only be edited once it was deferred
      await refuse(err instanceof UserError ? err.message : `Something went wrong: ${err.message}`).catch(() => {});
    }
  }

  await client.login(config.discordBotToken);
  return client;
}
