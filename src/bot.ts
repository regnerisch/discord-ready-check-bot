import {
  ApplicationCommandType, ApplicationIntegrationType, ChannelType, DiscordAPIError, Events, InteractionContextType,
  Locale as DiscordLocale, MessageFlags, PermissionFlagsBits, RESTJSONErrorCodes, Routes, SlashCommandBuilder,
} from 'discord.js';
import type {
  ButtonInteraction, ChatInputCommandInteraction, Client, Interaction, RESTGetAPIApplicationGuildCommandsResult,
} from 'discord.js';
import { IANAZone } from 'luxon';
import type { readConfig } from './config.js';
import { availableLocales, defaultLocale, formatMessage, getLocale } from './i18n.js';
import type { Locale } from './i18n.js';
import { fallbackArtworkFile, noMentions, sessionMessage } from './session-message.js';
import { SessionWizard } from './session-wizard.js';
import type { PublishResult } from './session-wizard.js';
import { maxAutoDeleteMinutes } from './sessions.js';
import type { AttendanceAction, GuildSettings, SessionDraft, Sessions, SessionTarget } from './sessions.js';
import type { SteamGridDb } from './steam-grid-db.js';

type Config = ReturnType<typeof readConfig>;
const commandName = 'create';
const setupCommandName = 'setup';
const oldGuildCommands = [commandName, 'ready-up', 'start', 'game-session'];
const attendanceButton = /^session:(\d+):(going|late|maybe|leave)$/;
const channelPermissions = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks];
const postRetryDelay = 30_000;

function commands() {
  const en = getLocale(defaultLocale).messages.bot;
  const de = getLocale('de').messages.bot;
  const create = new SlashCommandBuilder()
    .setName(commandName)
    .setDescription(en.commandDescription)
    .setDescriptionLocalization(DiscordLocale.German, de.commandDescription)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild);
  const setup = new SlashCommandBuilder()
    .setName(setupCommandName)
    .setDescription(en.setup.description)
    .setDescriptionLocalization(DiscordLocale.German, de.setup.description)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addChannelOption((option) => option.setName('channel')
      .setDescription(en.setup.channel).setDescriptionLocalization(DiscordLocale.German, de.setup.channel)
      .addChannelTypes(ChannelType.GuildText).setRequired(true))
    .addStringOption((option) => option.setName('language')
      .setDescription(en.setup.language).setDescriptionLocalization(DiscordLocale.German, de.setup.language)
      .addChoices(...availableLocales.map((value) => ({ name: new Intl.DisplayNames([value], { type: 'language' }).of(value) ?? value, value }))))
    .addStringOption((option) => option.setName('timezone')
      .setDescription(en.setup.timeZone).setDescriptionLocalization(DiscordLocale.German, de.setup.timeZone))
    .addIntegerOption((option) => option.setName('auto-delete-minutes')
      .setDescription(en.setup.autoDeleteMinutes).setDescriptionLocalization(DiscordLocale.German, de.setup.autoDeleteMinutes)
      .setMinValue(0).setMaxValue(maxAutoDeleteMinutes));
  return [create, setup];
}

export function logError(context: string, error: unknown) {
  // Discord errors can contain authenticated request URLs.
  const details = error instanceof Error ? error.name : 'Unknown error';
  const status = typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined;
  console.error(context, details, ...(typeof status === 'number' ? [`HTTP ${status}`] : []));
}

export class Bot {
  private readonly updates = new Map<number, Promise<void>>();
  private readonly wizard: SessionWizard;
  private postTimer?: NodeJS.Timeout;
  private processingPosts = false;

  constructor(
    private readonly client: Client,
    private readonly config: Config,
    private readonly sessions: Sessions,
    games?: SteamGridDb,
  ) {
    this.wizard = new SessionWizard((draft, target) => this.publishSession(draft, target), games);
  }

  async start(): Promise<void> {
    this.client.on(Events.InteractionCreate, (interaction) => {
      void this.handle(interaction).catch((error: unknown) => logError('Interaction failed.', error));
    });
    this.client.on(Events.MessageCreate, (message) => {
      void this.wizard.handleMessage(message).catch((error: unknown) => logError('Session setup message failed.', error));
    });

    this.client.once(Events.ClientReady, (readyClient) => {
      console.log(`Ready as ${readyClient.user.tag}.`);
      this.scheduleSessionPosts();
    });

    await this.registerCommands();
    await this.client.login(this.config.token);
  }

  private async registerCommands(): Promise<void> {
    const { applicationId, legacyGuild, token } = this.config;
    const rest = this.client.rest.setToken(token);
    for (const command of commands()) {
      await rest.post(Routes.applicationCommands(applicationId), { body: command.toJSON() });
    }
    if (!legacyGuild) return;

    // Guild-scoped commands from older versions would shadow the global commands.
    try {
      const { guildId } = legacyGuild;
      const registered = await rest.get(Routes.applicationGuildCommands(applicationId, guildId)) as RESTGetAPIApplicationGuildCommandsResult;
      for (const entry of registered) {
        if (entry.type === ApplicationCommandType.ChatInput && oldGuildCommands.includes(entry.name)) {
          await rest.delete(Routes.applicationGuildCommand(applicationId, guildId, entry.id));
        }
      }
    } catch (error) {
      logError('Legacy guild command cleanup failed.', error);
    }
  }

  private async handle(interaction: Interaction): Promise<void> {
    if ((interaction.isButton() || interaction.isStringSelectMenu() || (interaction.isModalSubmit() && interaction.isFromMessage()))
      && interaction.customId.startsWith('wizard:')) {
      const guildId = interaction.guildId ?? interaction.customId.split(':')[1];
      await this.wizard.handle(interaction, this.sessions.guildSettings(guildId)?.locale);
      return;
    }

    const { guildId, channelId } = interaction;
    if (!guildId) return;
    const settings = this.sessions.guildSettings(guildId);
    if (interaction.isChatInputCommand()) {
      if (interaction.commandName === setupCommandName) {
        await this.setup(interaction, guildId, settings);
      } else if (interaction.commandName === commandName) {
        if (!settings) {
          const locale = interaction.locale === DiscordLocale.German ? 'de' : defaultLocale;
          await interaction.reply({ content: getLocale(locale).messages.bot.setup.required, flags: MessageFlags.Ephemeral });
          return;
        }
        await this.wizard.start(interaction, { ...settings, guildName: interaction.guild?.name ?? guildId });
      }
    } else if (interaction.isButton() && channelId) {
      const match = attendanceButton.exec(interaction.customId);
      if (match) await this.changeAttendance(interaction, Number(match[1]), { guildId, channelId }, match[2] as AttendanceAction, settings?.locale ?? defaultLocale);
    }
  }

  private async setup(interaction: ChatInputCommandInteraction, guildId: string, current?: GuildSettings): Promise<void> {
    const initialLocale = current?.locale ?? (interaction.locale === DiscordLocale.German ? 'de' : defaultLocale);
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      await interaction.reply({ content: getLocale(initialLocale).messages.bot.setup.forbidden, flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const selectedLocale = interaction.options.getString('language');
    const locale = availableLocales.find((code) => code === selectedLocale) ?? current?.locale ?? defaultLocale;
    const copy = getLocale(locale).messages.bot;
    const timeZone = interaction.options.getString('timezone')?.trim() || current?.timeZone || 'UTC';
    if (!IANAZone.isValidZone(timeZone)) {
      await interaction.editReply(copy.setup.invalidTimeZone);
      return;
    }

    const { id: channelId } = interaction.options.getChannel('channel', true);
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (channel?.type !== ChannelType.GuildText || channel.guildId !== guildId) {
        await interaction.editReply(copy.wrongChannel);
        return;
      }
      const botMember = channel.guild.members.me ?? await channel.guild.members.fetchMe();
      if (!channel.permissionsFor(botMember)?.has(channelPermissions)) {
        await interaction.editReply(formatMessage(locale, copy.channelAccess, { channelId }));
        return;
      }
    } catch (error) {
      logError('Setup channel validation failed.', error);
      await interaction.editReply(formatMessage(locale, copy.channelAccess, { channelId }));
      return;
    }

    const saved = this.sessions.saveGuildSettings({
      guildId, channelId, timeZone, locale,
      autoDeleteMinutes: interaction.options.getInteger('auto-delete-minutes') ?? undefined,
    });
    this.scheduleSessionPosts();
    await interaction.editReply({
      content: formatMessage(locale, copy.setup.saved, saved),
      allowedMentions: noMentions,
    });
  }

  private async publishSession(draft: SessionDraft, target: GuildSettings): Promise<PublishResult> {
    const { channelId, guildId, locale } = target;
    const copy = getLocale(locale).messages;
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (channel?.type !== ChannelType.GuildText || channel.guildId !== guildId) {
        return { published: false, content: copy.bot.wrongChannel };
      }
      if (draft.startsAt <= Date.now()) return { published: false, content: copy.date.past };

      const attachArtwork = draft.gameId === null && !draft.heroUrl
        && channel.permissionsFor(channel.guild.members.me ?? await channel.guild.members.fetchMe())?.has(PermissionFlagsBits.AttachFiles);
      // Persist first so the buttons work even if Discord accepts the post and the response is lost.
      const session = this.sessions.create(draft, target);
      const message = await channel.send({
        ...sessionMessage(session, this.sessions.attendance(session.id), locale, attachArtwork),
        files: attachArtwork ? [fallbackArtworkFile] : [],
      });
      if (this.sessions.trackSessionPost(session.id, message.id, Boolean(attachArtwork))) this.scheduleSessionPosts();
      return { published: true, content: formatMessage(locale, copy.bot.posted, { url: message.url }) };
    } catch (error) {
      if (!(error instanceof DiscordAPIError)) throw error;

      switch (error.code) {
        case RESTJSONErrorCodes.MissingAccess:
        case RESTJSONErrorCodes.MissingPermissions:
          logError('Session channel access denied.', error);
          return {
            published: false,
            content: formatMessage(locale, copy.bot.channelAccess, { channelId }),
          };
        case RESTJSONErrorCodes.UnknownChannel:
          logError('Session channel was not found.', error);
          return { published: false, content: copy.bot.missingChannel };
        default:
          throw error;
      }
    }
  }

  private scheduleSessionPosts(retryDelay = 0): void {
    if (this.processingPosts) return;
    clearTimeout(this.postTimer);
    const next = this.sessions.nextSessionPostAction();
    if (next === null) return;

    const delay = Math.min(2_147_483_647, Math.max(retryDelay, next - Date.now()));
    this.postTimer = setTimeout(() => {
      void this.processSessionPosts().catch((error: unknown) => logError('Session post processing failed.', error));
    }, delay).unref();
  }

  private async processSessionPosts(): Promise<void> {
    this.processingPosts = true;
    let retryDelay = postRetryDelay;
    try {
      const results = await Promise.allSettled(this.sessions.dueSessionPostActions(Date.now()).map((post) =>
        this.updateSessionMessage(post.id, async () => {
          try {
            const channel = await this.client.channels.fetch(post.channelId);
            if (channel?.type === ChannelType.GuildText && channel.guildId === post.guildId) {
              if (post.action === 'delete') {
                if (!this.sessions.isSessionPostDeletionDue(post.id, Date.now())) return;
                await channel.messages.delete(post.messageId);
              } else {
                const locale = this.sessions.guildSettings(post.guildId)?.locale ?? defaultLocale;
                const message = sessionMessage(post, this.sessions.attendance(post.id), locale, post.showFallback);
                await channel.messages.edit(post.messageId, message);
                this.sessions.finishSessionClosure(post.id);
                return;
              }
            }
          } catch (error) {
            if (!(error instanceof DiscordAPIError) ||
              (error.code !== RESTJSONErrorCodes.UnknownMessage && error.code !== RESTJSONErrorCodes.UnknownChannel)) throw error;
          }
          this.sessions.forgetSessionPost(post.id);
        }),
      ));
      retryDelay = 0;
      for (const result of results) {
        if (result.status === 'rejected') {
          logError('Session post update failed.', result.reason);
          retryDelay = postRetryDelay;
        }
      }
    } finally {
      this.processingPosts = false;
      this.scheduleSessionPosts(retryDelay);
    }
  }

  private async changeAttendance(interaction: ButtonInteraction, id: number, target: SessionTarget, action: AttendanceAction, locale: Locale): Promise<void> {
    await interaction.deferUpdate();

    await this.updateSessionMessage(id, async () => {
      const copy = getLocale(locale).messages.bot;
      const now = Date.now();
      const result = this.sessions.changeAttendance(id, target, interaction.user.id, action, now);
      if (typeof result === 'string') {
        await interaction.followUp({ content: copy.attendance[result], flags: MessageFlags.Ephemeral, allowedMentions: noMentions });
        if (result !== 'closed') return;
      }

      const session = result === 'closed' ? this.sessions.get(id, target) : result.session;
      if (!session) return;
      try {
        const people = this.sessions.attendance(id);
        const attachments = interaction.message.attachments;
        const showFallback = attachments.some(({ name }) => name === fallbackArtworkFile.name);
        const message = {
          ...sessionMessage(session, people, locale, showFallback, now),
          attachments: showFallback ? attachments.map(({ id }) => ({ id })) : undefined,
        };
        if (interaction.message.flags.has(MessageFlags.IsComponentsV2)) {
          await interaction.message.edit(message);
        } else {
          await interaction.message.edit({ ...message, content: null, embeds: [] });
        }
        if (this.sessions.trackSessionPost(id, interaction.message.id, showFallback, result === 'closed')) {
          this.scheduleSessionPosts();
        }
      } catch (error) {
        logError('Session message update failed.', error);
        if (result !== 'closed') {
          await interaction.followUp({ content: copy.refreshFailed, flags: MessageFlags.Ephemeral });
        }
      }
    });
  }

  private async updateSessionMessage(id: number, apply: () => Promise<void>): Promise<void> {
    // Serialize roster edits, closure edits, and deletion for the same post.
    const previous = this.updates.get(id) ?? Promise.resolve();
    const update = previous.catch(() => undefined).then(apply);
    this.updates.set(id, update);
    try {
      await update;
    } finally {
      if (this.updates.get(id) === update) this.updates.delete(id);
    }
  }
}
