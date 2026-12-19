import {
  ApplicationCommandType, ChannelType, DiscordAPIError, Events, MessageFlags, RESTJSONErrorCodes, Routes, SlashCommandBuilder,
} from 'discord.js';
import type {
  ButtonInteraction, Client, Interaction, RESTGetAPIApplicationGuildCommandsResult,
} from 'discord.js';
import type { readConfig } from './config.js';
import { formatMessage, getLocale } from './i18n.js';
import type { Messages } from './i18n.js';
import { noMentions, sessionMessage } from './session-message.js';
import { SessionWizard } from './session-wizard.js';
import type { PublishResult } from './session-wizard.js';
import type { AttendanceAction, SessionDraft, Sessions } from './sessions.js';
import type { SteamGridDb } from './steam-grid-db.js';

type Config = ReturnType<typeof readConfig>;
const commandName = 'create';
const oldCommandNames = ['ready-up', 'start', 'game-session'];
const attendanceButton = /^session:(\d+):(going|late|maybe|leave)$/;

export function logError(context: string, error: unknown) {
  // Discord errors can contain authenticated request URLs.
  const details = error instanceof Error ? error.name : 'Unknown error';
  const status = typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined;
  console.error(context, details, ...(typeof status === 'number' ? [`HTTP ${status}`] : []));
}

export class Bot {
  private readonly updates = new Map<number, Promise<void>>();
  private readonly wizard: SessionWizard;
  private readonly copy: Messages;

  constructor(
    private readonly client: Client,
    private readonly config: Config,
    private readonly sessions: Sessions,
    games?: SteamGridDb,
  ) {
    this.copy = getLocale(config.locale).messages;
    this.wizard = new SessionWizard(config, (draft) => this.publishSession(draft), games);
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
    });

    await this.registerCommand();
    await this.client.login(this.config.token);
  }

  private async registerCommand(): Promise<void> {
    const { applicationId, guildId, token } = this.config;
    const rest = this.client.rest.setToken(token);
    const commandsRoute = Routes.applicationGuildCommands(applicationId, guildId);
    const registered = await rest.get(commandsRoute) as RESTGetAPIApplicationGuildCommandsResult;
    const slashCommands = registered.filter((entry) => entry.type === ApplicationCommandType.ChatInput);
    const legacy = oldCommandNames.flatMap((name) => slashCommands.filter((entry) => entry.name === name));
    const rename = slashCommands.some((entry) => entry.name === commandName) ? undefined : legacy[0];
    const body = new SlashCommandBuilder().setName(commandName).setDescription(this.copy.bot.commandDescription).toJSON();

    if (rename) {
      await rest.patch(Routes.applicationGuildCommand(applicationId, guildId, rename.id), { body });
    } else {
      await rest.post(commandsRoute, { body });
    }
    for (const retired of legacy) {
      if (retired.id !== rename?.id) {
        await rest.delete(Routes.applicationGuildCommand(applicationId, guildId, retired.id));
      }
    }
  }

  private async handle(interaction: Interaction): Promise<void> {
    if ((interaction.guildId === null || interaction.guildId === this.config.guildId)
      && (interaction.isButton() || interaction.isStringSelectMenu() || (interaction.isModalSubmit() && interaction.isFromMessage()))
      && interaction.customId.startsWith('wizard:')) {
      await this.wizard.handle(interaction);
      return;
    }

    if (interaction.guildId !== this.config.guildId) return;

    if (interaction.isChatInputCommand() && interaction.commandName === commandName) {
      await this.wizard.start(interaction);
    } else if (interaction.isButton() && interaction.channelId === this.config.channelId) {
      const match = attendanceButton.exec(interaction.customId);
      if (match) await this.changeAttendance(interaction, Number(match[1]), match[2] as AttendanceAction);
    }
  }

  private async publishSession(draft: SessionDraft): Promise<PublishResult> {
    const { channelId, guildId } = this.config;
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (channel?.type !== ChannelType.GuildText || channel.guildId !== guildId) {
        return { published: false, content: this.copy.bot.wrongChannel };
      }
      if (draft.startsAt <= Date.now()) return { published: false, content: this.copy.date.past };

      // Persist first so the buttons work even if Discord accepts the post and the response is lost.
      const session = this.sessions.create(draft);
      const message = await channel.send(sessionMessage(session, this.sessions.attendance(session.id), this.config.locale));
      return { published: true, content: formatMessage(this.config.locale, this.copy.bot.posted, { url: message.url }) };
    } catch (error) {
      if (!(error instanceof DiscordAPIError)) throw error;

      switch (error.code) {
        case RESTJSONErrorCodes.MissingAccess:
        case RESTJSONErrorCodes.MissingPermissions:
          logError('Session channel access denied.', error);
          return {
            published: false,
            content: formatMessage(this.config.locale, this.copy.bot.channelAccess, { channelId }),
          };
        case RESTJSONErrorCodes.UnknownChannel:
          logError('Session channel was not found.', error);
          return { published: false, content: this.copy.bot.missingChannel };
        default:
          throw error;
      }
    }
  }

  private async changeAttendance(interaction: ButtonInteraction, id: number, action: AttendanceAction): Promise<void> {
    await interaction.deferUpdate();

    // Serialize writes to the Discord message so a slower edit cannot restore an old roster.
    const previous = this.updates.get(id) ?? Promise.resolve();
    const update = previous.catch(() => undefined).then(async () => {
      const result = this.sessions.changeAttendance(id, interaction.user.id, action, Date.now());
      if (typeof result === 'string') {
        await interaction.followUp({ content: this.copy.bot.attendance[result], flags: MessageFlags.Ephemeral, allowedMentions: noMentions });
        return;
      }

      try {
        const people = this.sessions.attendance(id);
        const message = sessionMessage(result.session, people, this.config.locale);
        if (interaction.message.flags.has(MessageFlags.IsComponentsV2)) {
          await interaction.message.edit(message);
        } else {
          await interaction.message.edit({ ...message, content: null, embeds: [] });
        }
      } catch (error) {
        logError('Session message update failed.', error);
        await interaction.followUp({
          content: this.copy.bot.refreshFailed,
          flags: MessageFlags.Ephemeral,
        });
      }
    });

    this.updates.set(id, update);
    try {
      await update;
    } finally {
      if (this.updates.get(id) === update) this.updates.delete(id);
    }
  }
}
