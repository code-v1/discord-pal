import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ActionRowBuilder, Client, Events, GatewayIntentBits, ChannelType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder, StringSelectMenuBuilder, escapeMarkdown } from 'discord.js';
import { entersState, generateDependencyReport, joinVoiceChannel, VoiceConnectionStatus } from '@discordjs/voice';
import { config, modelSettings } from './config.js';
import { discoverGateways } from './gateways.js';
import { Providers } from './providers.js';
import { openFriendMemory } from './friend-memory.js';
import { listenInChannel } from './discord-voice.js';
import { holdVoiceCall, serveWakePage } from './friend-sprite.js';
import { listFishVoices } from './fish-voices.js';

const palCommand = new SlashCommandBuilder().setName('pal').setDescription('Talk with Pal in voice');
palCommand
  .addSubcommand(command => command.setName('join').setDescription('Invite Pal and let it listen to you in your voice channel'))
  .addSubcommand(command => command.setName('leave').setDescription('Ask Pal to leave the voice channel'))
  .addSubcommand(command => command.setName('sources').setDescription('See the sources from your last web lookup in this call'))
  .addSubcommand(command => command.setName('voices').setDescription('Browse trending Fish voices or search by name')
    .addStringOption(option => option.setName('name').setDescription('Voice name, Fish Audio URL, or public voice ID').setMaxLength(100))
    .addIntegerOption(option => option.setName('page').setDescription('Page of results, starting at 1').setMinValue(1).setMaxValue(100)))
  .addSubcommand(command => command.setName('opt-in').setDescription('Let Pal listen to your mic for this call'))
  .addSubcommand(command => command.setName('opt-out').setDescription('Stop Pal listening to your mic'))
  .addSubcommand(command => command.setName('vibe').setDescription('Tell Pal how you like it to talk in private calls')
    .addStringOption(option => option.setName('style').setDescription('How Pal should talk with you').setRequired(true).setMaxLength(220)))
  .addSubcommand(command => command.setName('mode').setDescription('Show or change Pal’s dialogue mode for solo and group calls')
    .addStringOption(option => option.setName('style').setDescription('Leave blank to see the current mode').addChoices(
      { name: 'Unhinged', value: 'unhinged' }, { name: 'Normal', value: 'normal' }
    )))
  .addSubcommand(command => command.setName('forget').setDescription('Clear Pal’s saved private conversation and preferences')
    .addBooleanOption(option => option.setName('confirm').setDescription('Confirm that you want to clear the memory').setRequired(true)));

async function makeProvider(env, voiceMode) {
  const providerEnv = { ...env, PAL_BACKEND: 'openrouter' };
  const speech = voiceMode === 'fish' ? {
    ttsModel: 'fish-audio/drama-3',
    replyModel: env.PAL_DISCORD_REPLY_MODEL || 'meta-llama/llama-3.3-70b-instruct',
    voice: env.PAL_DISCORD_FISH_VOICE?.trim() || 'bf322df2096a46f18c579d0baa36f41d', // Fish Audio's Adrian voice.
    speechDirection: '[speak casually and steadily, like a teammate on Discord]',
    speechPlaybackFormat: 'mp3'
  } : {};
  const settings = { ...modelSettings(providerEnv), ...speech };
  const voiceServices = {
    transcriptionModel: env.PAL_DISCORD_STT_MODEL || 'elevenlabs/scribe-v2',
    lookupTimeZone: env.PAL_DISCORD_TIME_ZONE || 'America/Chicago'
  };
  if (env.PAL_TRANSPORT === 'direct' || env.OPENROUTER_GATEWAY_URL) return new Providers({ ...config(providerEnv), ...speech, ...voiceServices });
  const result = await fetch('https://api.sprites.dev/v1/gateway/list', { signal: AbortSignal.timeout(12000) });
  if (!result.ok) throw new Error('Sprite gateway discovery failed. Check the OpenRouter connector.');
  const { endpoints } = discoverGateways(await result.json(), 'openrouter');
  if (!endpoints.OPENROUTER) throw new Error('The Sprite needs access to one OpenRouter connector.');
  return new Providers({ ...settings, mode: 'sprite', endpoints, ...voiceServices });
}

function validId(value) { return /^\d{17,20}$/.test(value || ''); }

async function main(env) {
  const token = env.DISCORD_TOKEN;
  const onlyGuildId = env.DISCORD_GUILD_ID;
  let ownerId = env.DISCORD_OWNER_ID, memory;
  if (process.argv.includes('--doctor')) {
    console.log(generateDependencyReport());
    console.log(token ? 'Discord token is configured.' : 'Still needed: DISCORD_TOKEN');
    return;
  }
  if (!token) throw new Error('Set DISCORD_TOKEN before starting Pal.');
  if ((onlyGuildId && !validId(onlyGuildId)) || (ownerId && !validId(ownerId))) throw new Error('The optional Discord server and owner IDs must be numeric Discord IDs.');
  const voiceMode = env.PAL_VOICE_MODE || 'fish';
  const provider = await makeProvider(env, voiceMode);
  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
  const metrics = data => console.log(JSON.stringify({ type: 'voice-turn', ...data }));
  const diagnostic = (stage, outcome, details) => console.log(JSON.stringify({ type: 'voice-diagnostic', stage, outcome, ...details }));
  const warn = (stage, error) => {
    const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? ` (HTTP ${error.status})` : '';
    console.error(`Pal voice: ${stage} failed${status}.`);
  };
  const voiceOptions = ['fish', 'cascade'].includes(voiceMode) ? undefined : {
    model: env.PAL_DISCORD_VOICE_MODEL || 'openai/gpt-audio-mini',
    voice: env.PAL_DISCORD_VOICE || 'alloy'
  };
  let room = null;
  let joining = false;
  const wakePort = Number(env.PAL_DISCORD_WAKE_PORT || 0);
  const statusPage = wakePort ? serveWakePage(wakePort, () => client.isReady() && !!memory) : null;
  const servesGuild = id => !!id && (!onlyGuildId || id === onlyGuildId);

  async function registerPalCommand(guild) {
    if (!servesGuild(guild.id) || !guild.available) return false;
    try {
      await guild.commands.create(palCommand.toJSON());
      console.log('Registered /pal in a Discord server.');
      return true;
    } catch {
      console.error('Pal could not register commands in a Discord server. Check its app install and command access.');
      return false;
    }
  }

  function leave() {
    const previous = room;
    room = null;
    if (!previous) return;
    previous.listener?.close();
    previous.releaseHold?.();
    if (previous.connection.state.status !== VoiceConnectionStatus.Destroyed) previous.connection.destroy();
  }

  const whisper = (interaction, content) => interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  const inCall = interaction => room?.listener && room.guildId === interaction.guildId &&
    interaction.guild.voiceStates.cache.get(interaction.user.id)?.channelId === room.channel.id;

  async function showVoices(interaction) {
    if (voiceMode !== 'fish') return await whisper(interaction, 'The voice catalog is available in Fish mode.');
    const name = interaction.options.getString('name')?.trim() || '';
    const page = interaction.options.getInteger('page') ?? 1;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    let voices;
    try { voices = await listFishVoices(name, { page, pageSize: 12 }); }
    catch { return await interaction.editReply('I couldn’t reach the Fish voice catalog. Try again in a moment.'); }
    if (!voices.length) return await interaction.editReply(page > 1 ? 'No voices on this page. Try an earlier page or another name.' : 'No matching public voices. Try another name or paste a Fish voice link.');
    const lines = voices.map(({ name: title, id }) =>
      `[${escapeMarkdown(title.slice(0, 48).replace(/[\[\]]/g, '') || 'Voice preview')}](<https://fish.audio/m/${id}/>)`
    );
    const heading = `${name ? 'Matching Fish voices' : 'Trending Fish voices'} · Page ${page}`;
    const canChoose = interaction.user.id === ownerId && inCall(interaction);
    const components = [];
    if (canChoose) {
      const menuId = 'pal-voice:' + randomUUID();
      const menu = new StringSelectMenuBuilder().setCustomId(menuId).setPlaceholder('Choose Pal’s voice for this call');
      menu.addOptions({ label: 'Default voice', value: 'default', default: !room.listener.voice });
      menu.addOptions(voices.map(voice => ({
        label: voice.name,
        value: voice.id,
        default: room.listener.voice?.id === voice.id,
        description: [voice.author, voice.licensed ? 'Licensed' : null].filter(Boolean).join(' · ') || 'Public Fish voice'
      })));
      room.voiceMenu = { id: menuId, voices };
      components.push(new ActionRowBuilder().addComponents(menu));
    }
    const instruction = canChoose ? 'Pick a voice below. Pal will remember it for future calls.' : 'The person who starts the call can select a voice.';
    const more = page < 100 && voices.length > 1 ? `For more, run /pal voices${name ? ' with the same name and' : ' with'} page ${page + 1}.` : '';
    return await interaction.editReply({ content: [heading, ...lines, '', instruction, more].filter(Boolean).join('\n'), components, allowedMentions: { parse: [] } });
  }

  async function chooseVoice(interaction) {
    const current = room;
    if (interaction.user.id !== ownerId || !inCall(interaction) || current?.voiceMenu?.id !== interaction.customId) {
      return await whisper(interaction, 'Open /pal voices again in your current call to change my voice.');
    }
    const id = interaction.values[0];
    const voice = current.voiceMenu.voices.find(option => option.id === id) || null;
    if (!voice && id !== 'default') return await whisper(interaction, 'That voice isn’t in this menu. Open /pal voices again.');
    current.voiceMenu = null;
    await interaction.deferUpdate();
    let content;
    try {
      const changed = await current.listener.selectVoice(voice);
      content = changed
        ? voice ? `I’ll use **${escapeMarkdown(voice.name)}** until you change it.` : 'I’ll use my original default voice again.'
        : 'That voice change expired. Open /pal voices again.';
    } catch (error) {
      warn('voice selection', error);
      content = 'Fish couldn’t play that voice through Pal’s connection. Pick another one.';
    }
    await interaction.editReply({ content, components: [], allowedMentions: { parse: [] } });
  }

  client.once(Events.ClientReady, async ready => {
    try {
      if (!ownerId) {
        const { owner } = await ready.application.fetch();
        ownerId = owner?.ownerId || owner?.id;
      }
      if (!validId(ownerId)) throw new Error('Could not establish the Discord application owner.');
      memory = await openFriendMemory(path.resolve(env.PAL_MEMORY_DIR || 'artifacts/discord-memory', `${ownerId}.json`));
      const registered = await Promise.all([...ready.guilds.cache.values()].map(registerPalCommand));
      console.log(`Pal is online. /pal join registered in ${registered.filter(Boolean).length} Discord server(s).`);
    } catch {
      console.error('Pal could not load its Discord owner or open its memory.');
      client.destroy();
      statusPage?.close();
      process.exitCode = 1;
    }
  });
  const registerNewGuild = guild => { if (memory) void registerPalCommand(guild); };
  client.on(Events.GuildCreate, registerNewGuild);
  client.on(Events.GuildAvailable, registerNewGuild);
  client.on(Events.GuildDelete, guild => { if (room?.guildId === guild.id) leave(); });
  client.on(Events.Error, () => warn('Discord connection'));
  client.on(Events.VoiceStateUpdate, (before, after) => {
    if (!room || after.guild.id !== room.guildId || before.channelId === after.channelId) return;
    if (after.id === client.user.id || after.id === ownerId) {
      if (before.channelId === room.channel.id && after.channelId !== room.channel.id) leave();
      return;
    }
    if (before.channelId === room.channel.id) room.listener?.revoke(before.id);
    if (before.channelId === room.channel.id || after.channelId === room.channel.id) room.listener?.roomChanged();
  });

  client.on(Events.InteractionCreate, async interaction => {
    if (!memory || !interaction.inCachedGuild() || !servesGuild(interaction.guildId)) return;
    if (interaction.isStringSelectMenu() && interaction.customId.startsWith('pal-voice:')) {
      await chooseVoice(interaction).catch(() => warn('voice selection'));
      return;
    }
    if (!interaction.isChatInputCommand() || interaction.commandName !== 'pal') return;
    const action = interaction.options.getSubcommand();
    const id = interaction.user.id;
    let joinedRoom;
    try {
      if (action === 'voices') return await showVoices(interaction);
      if (action === 'opt-in' || action === 'opt-out') {
        if (!inCall(interaction)) {
          return await whisper(interaction, 'Join the voice channel Pal is in first.');
        }
        if (action === 'opt-out') {
          room.listener.revoke(id);
          return await whisper(interaction, 'Pal stopped listening to your mic.');
        }
        room.listener.allow(id, interaction.guild.members.cache.get(id)?.displayName || interaction.user.displayName);
        return await whisper(interaction, 'Pal can hear you for this call. OpenRouter processes your speech. Group chat context stays in this call. Say “Hey Pal” to jump in, or use /pal opt-out to stop.');
      }
      if (action === 'sources') {
        const sources = inCall(interaction) ? room.listener.sourcesFor(id) : null;
        return await whisper(interaction, sources?.length
          ? 'Sources from your latest lookup\n' + sources.map(url => `<${url}>`).join('\n')
          : 'No sources yet. Try “Hey Pal, look up…” in the voice call.');
      }
      if (id !== ownerId) return await whisper(interaction, 'That command is for the person who set up Pal. You can use /pal opt-in in the voice channel.');
      if (action === 'leave') {
        if (room && room.guildId !== interaction.guildId) return await whisper(interaction, 'Pal is in a call on another server. Run /pal leave there.');
        leave();
        return await whisper(interaction, 'Pal left the call.');
      }
      if (action === 'vibe') {
        await memory.setStyle(interaction.options.getString('style', true));
        return await whisper(interaction, 'Got it. I’ll use that style in our private chats.');
      }
      if (action === 'mode') {
        const mode = interaction.options.getString('style');
        if (mode && mode !== memory.dialogueMode) {
          room?.listener?.interrupt();
          await memory.setDialogueMode(mode);
        }
        return await whisper(interaction, `Pal’s dialogue mode is **${memory.dialogueMode === 'unhinged' ? 'Unhinged' : 'Normal'}**.`);
      }
      if (action === 'forget') {
        if (!interaction.options.getBoolean('confirm', true)) return await whisper(interaction, 'Memory is still saved.');
        room?.listener?.roomChanged();
        await memory.clear();
        return await whisper(interaction, 'Pal cleared its saved private conversations and preferences.');
      }
      if (room || joining) return await whisper(interaction, 'Pal is already in a call or joining one. End that call before inviting Pal here.');
      const channel = interaction.guild.voiceStates.cache.get(id)?.channel;
      if (channel?.type !== ChannelType.GuildVoice) return await whisper(interaction, 'Join a regular voice channel first, then run /pal join.');
      if (!channel.permissionsFor(client.user)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak])) {
        return await whisper(interaction, 'Pal needs View Channel, Connect, and Speak in that voice channel.');
      }
      joining = true;
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const connection = joinVoiceChannel({
          guildId: interaction.guildId, channelId: channel.id, adapterCreator: interaction.guild.voiceAdapterCreator,
          selfDeaf: false, selfMute: false, daveEncryption: true
        });
        const current = { connection, channel, guildId: interaction.guildId, listener: null };
        room = joinedRoom = current;
        connection.on('error', () => warn('Discord audio connection'));
        connection.on(VoiceConnectionStatus.Destroyed, () => { if (room === current) leave(); });
        connection.on(VoiceConnectionStatus.Disconnected, () => {
          if (room !== current) return;
          current.listener?.roomChanged();
          void entersState(connection, VoiceConnectionStatus.Ready, 5000).catch(() => { if (room === current) leave(); });
        });
        try {
          await entersState(connection, VoiceConnectionStatus.Ready, 12000);
        } catch {
          if (room === current) leave();
          return await interaction.editReply('Pal couldn’t connect to voice. Check its channel permissions and try /pal join again.');
        }
        if (room !== current || interaction.guild.voiceStates.cache.get(id)?.channelId !== channel.id) {
          if (room === current) leave();
          return await interaction.editReply('The voice channel changed while Pal was joining.');
        }
        const isGroup = () => [...interaction.guild.voiceStates.cache.values()].filter(state =>
          state.channelId === channel.id && state.id !== client.user.id && !state.member?.user.bot
        ).length > 1;
        const isPerson = userId => {
          const state = interaction.guild.voiceStates.cache.get(userId);
          return userId !== client.user.id && state?.channelId === channel.id && !state.member?.user.bot;
        };
        current.listener = listenInChannel(connection, {
          provider, memory, isGroup, isPerson, ownerId, character: env.PAL_CHARACTER || '', voiceOptions,
          onLeave: () => { if (room === current) leave(); },
          onMetrics: metrics, onDiagnostic: diagnostic, onError: warn
        });
        if (wakePort) current.releaseHold = holdVoiceCall(warn);
        current.listener.allow(ownerId, interaction.user.displayName);
        diagnostic('connection', 'ready', { group: isGroup() });
        await interaction.editReply('Pal joined and can hear you. Start every request with “Hey Pal,” including follow-ups. Friends can use /pal opt-in to join the conversation. Speech goes through OpenRouter. Pal saves short text memory from one-on-one calls. Say “Hey Pal, leave the call” or use /pal leave to disconnect.');
      } finally { joining = false; }
    } catch {
      if (room && room === joinedRoom) leave();
      warn('command');
      const error = 'Pal hit a problem. Try again in a moment.';
      if (interaction.deferred || interaction.replied) await interaction.editReply(error).catch(() => {});
      else await whisper(interaction, error).catch(() => {});
    }
  });
  for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => { leave(); client.destroy(); statusPage?.close(); });
  try { await client.login(token); }
  catch { statusPage?.close(); client.destroy(); throw new Error('Discord login failed. Check the bot token and Discord connectivity.'); }
}

main(process.env).catch(error => { console.error(error.message); process.exitCode = 1; });
