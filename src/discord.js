import path from 'node:path';
import { Client, Events, GatewayIntentBits, ChannelType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { entersState, generateDependencyReport, joinVoiceChannel, VoiceConnectionStatus } from '@discordjs/voice';
import { config, modelSettings } from './config.js';
import { discoverGateways } from './gateways.js';
import { Providers } from './providers.js';
import { openFriendMemory } from './friend-memory.js';
import { listenInChannel } from './discord-voice.js';
import { holdVoiceCall, serveWakePage } from './friend-sprite.js';

const palCommand = new SlashCommandBuilder().setName('pal').setDescription('Talk with Pal in voice');
palCommand
  .addSubcommand(command => command.setName('join').setDescription('Invite Pal and let it listen to you in your voice channel'))
  .addSubcommand(command => command.setName('leave').setDescription('Ask Pal to leave the voice channel'))
  .addSubcommand(command => command.setName('opt-in').setDescription('Let Pal listen to your mic for this call'))
  .addSubcommand(command => command.setName('opt-out').setDescription('Stop Pal listening to your mic'))
  .addSubcommand(command => command.setName('vibe').setDescription('Tell Pal how you like it to talk in private calls')
    .addStringOption(option => option.setName('style').setDescription('How Pal should talk with you').setRequired(true).setMaxLength(220)))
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
  const transcriptionModel = env.PAL_DISCORD_STT_MODEL || 'elevenlabs/scribe-v2';
  if (env.PAL_TRANSPORT === 'direct' || env.OPENROUTER_GATEWAY_URL) return new Providers({ ...config(providerEnv), ...speech, transcriptionModel });
  const result = await fetch('https://api.sprites.dev/v1/gateway/list', { signal: AbortSignal.timeout(12000) });
  if (!result.ok) throw new Error('Sprite gateway discovery failed. Check the OpenRouter connector.');
  const { endpoints } = discoverGateways(await result.json(), 'openrouter');
  if (!endpoints.OPENROUTER) throw new Error('The Sprite needs access to one OpenRouter connector.');
  return new Providers({ ...settings, mode: 'sprite', endpoints, transcriptionModel });
}

function validId(value) { return /^\d{17,20}$/.test(value || ''); }

async function main(env) {
  const token = env.DISCORD_TOKEN;
  let guildId = env.DISCORD_GUILD_ID, ownerId = env.DISCORD_OWNER_ID, memory;
  if (process.argv.includes('--doctor')) {
    console.log(generateDependencyReport());
    console.log(token ? 'Discord token is configured.' : 'Still needed: DISCORD_TOKEN');
    return;
  }
  if (!token) throw new Error('Set DISCORD_TOKEN before starting Pal.');
  if ((guildId && !validId(guildId)) || (ownerId && !validId(ownerId))) throw new Error('The optional Discord server and owner IDs must be numeric Discord IDs.');
  const voiceMode = env.PAL_VOICE_MODE || 'fish';
  const provider = await makeProvider(env, voiceMode);
  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
  const metrics = data => console.log(JSON.stringify({ type: 'voice-turn', ...data }));
  const warn = stage => console.error(`Pal voice: ${stage} failed.`);
  const voiceOptions = ['fish', 'cascade'].includes(voiceMode) ? undefined : {
    model: env.PAL_DISCORD_VOICE_MODEL || 'openai/gpt-audio-mini',
    voice: env.PAL_DISCORD_VOICE || 'alloy'
  };
  let room = null;
  let joining = false;
  const wakePort = Number(env.PAL_DISCORD_WAKE_PORT || 0);
  const statusPage = wakePort ? serveWakePage(wakePort, () => client.isReady() && !!memory) : null;

  function leave() {
    const previous = room;
    room = null;
    if (!previous) return;
    previous.listener?.close();
    previous.releaseHold?.();
    if (previous.connection.state.status !== VoiceConnectionStatus.Destroyed) previous.connection.destroy();
  }

  const whisper = (interaction, content) => interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  client.once(Events.ClientReady, async ready => {
    try {
      if (!guildId) {
        if (ready.guilds.cache.size !== 1) {
          console.error('Install Pal in a single test server, or set DISCORD_GUILD_ID.');
          client.destroy();
          statusPage?.close();
          process.exitCode = 1;
          return;
        }
        guildId = ready.guilds.cache.first().id;
      }
      if (!ownerId) {
        const { owner } = await ready.application.fetch();
        ownerId = owner?.ownerId || owner?.id;
      }
      if (!validId(ownerId)) throw new Error('Could not establish the Discord application owner.');
      const guild = await ready.guilds.fetch(guildId);
      memory = await openFriendMemory(path.resolve(env.PAL_MEMORY_DIR || 'artifacts/discord-memory', `${ownerId}.json`));
      await guild.commands.create(palCommand.toJSON());
      console.log('Pal is online. /pal join is ready in the configured Discord server.');
    } catch {
      console.error('Pal could not register commands. Check the server ID and install the bot with command access.');
      client.destroy();
      statusPage?.close();
      process.exitCode = 1;
    }
  });
  client.on(Events.Error, () => warn('Discord connection'));
  client.on(Events.VoiceStateUpdate, (before, after) => {
    if (!room || after.guild.id !== guildId || before.channelId === after.channelId) return;
    if (after.id === client.user.id || after.id === ownerId) {
      if (before.channelId === room.channel.id && after.channelId !== room.channel.id) leave();
      return;
    }
    if (before.channelId === room.channel.id) room.listener?.revoke(before.id);
    if (before.channelId === room.channel.id || after.channelId === room.channel.id) room.listener?.roomChanged();
  });

  client.on(Events.InteractionCreate, async interaction => {
    if (!memory || !interaction.isChatInputCommand() || interaction.commandName !== 'pal' || interaction.guildId !== guildId) return;
    const action = interaction.options.getSubcommand();
    const id = interaction.user.id;
    try {
      if (action === 'opt-in' || action === 'opt-out') {
        if (!room?.listener || interaction.guild.voiceStates.cache.get(id)?.channelId !== room.channel.id) {
          return await whisper(interaction, 'Join the voice channel Pal is in first.');
        }
        if (action === 'opt-out') {
          room.listener.revoke(id);
          return await whisper(interaction, 'Pal stopped listening to your mic.');
        }
        room.listener.allow(id, interaction.guild.members.cache.get(id)?.displayName || interaction.user.displayName);
        return await whisper(interaction, 'Pal can hear you for this call. OpenRouter processes your speech. Group chat context stays in this call. Say “Hey Pal” to jump in, or use /pal opt-out to stop.');
      }
      if (id !== ownerId) return await whisper(interaction, 'That command is for the person who set up Pal. You can use /pal opt-in in the voice channel.');
      if (action === 'leave') {
        leave();
        return await whisper(interaction, 'Pal left the call.');
      }
      if (action === 'vibe') {
        await memory.setStyle(interaction.options.getString('style', true));
        return await whisper(interaction, 'Got it. I’ll use that style in our private chats.');
      }
      if (action === 'forget') {
        if (!interaction.options.getBoolean('confirm', true)) return await whisper(interaction, 'Memory is still saved.');
        room?.listener?.roomChanged();
        await memory.clear();
        return await whisper(interaction, 'Pal cleared its saved private conversations and preferences.');
      }
      if (room || joining) return await whisper(interaction, 'Pal is already in a call or joining one.');
      const channel = interaction.guild.voiceStates.cache.get(id)?.channel;
      if (channel?.type !== ChannelType.GuildVoice) return await whisper(interaction, 'Join a regular voice channel first, then run /pal join.');
      if (!channel.permissionsFor(client.user)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak])) {
        return await whisper(interaction, 'Pal needs View Channel, Connect, and Speak in that voice channel.');
      }
      joining = true;
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const connection = joinVoiceChannel({
          guildId, channelId: channel.id, adapterCreator: interaction.guild.voiceAdapterCreator,
          selfDeaf: false, selfMute: false, daveEncryption: true
        });
        const current = { connection, channel, listener: null };
        room = current;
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
          onMetrics: metrics, onError: warn
        });
        if (wakePort) current.releaseHold = holdVoiceCall(warn);
        current.listener.allow(ownerId, interaction.user.displayName);
        await interaction.editReply('Pal joined and can hear you. Speech goes through OpenRouter. Pal saves short text memory from one-on-one calls. Friends can use /pal opt-in, then say “Hey Pal.” Say “Hey Pal, leave the call” or use /pal leave to disconnect.');
      } finally { joining = false; }
    } catch {
      if (action === 'join') leave();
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
