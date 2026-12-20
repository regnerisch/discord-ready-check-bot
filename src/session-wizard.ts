import { randomUUID } from 'node:crypto';
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, ContainerBuilder, escapeMarkdown, LabelBuilder, MessageFlags, ModalBuilder,
  StringSelectMenuBuilder, TextDisplayBuilder, TextInputBuilder, TextInputStyle,
} from 'discord.js';
import type {
  ButtonInteraction, ChatInputCommandInteraction, Message, ModalMessageModalSubmitInteraction, StringSelectMenuInteraction,
} from 'discord.js';
import { DateTime } from 'luxon';
import { defaultLocale, formatMessage, getLocale } from './i18n.js';
import type { Locale, Messages } from './i18n.js';
import { fallbackArtworkFile, noMentions, sessionCard } from './session-message.js';
import { parseSessionEnd, parseSessionStart } from './session-time.js';
import type { GuildSettings, SessionDraft } from './sessions.js';
import type { Game, SteamGridDb } from './steam-grid-db.js';

type WizardInteraction = ButtonInteraction | StringSelectMenuInteraction | ModalMessageModalSubmitInteraction;
type SelectedGame = { id: number | null; name: string; heroUrl: string | null };
type DraftStep =
  | { kind: 'source' }
  | { kind: 'title' }
  | { kind: 'game'; results: Game[]; page: number }
  | { kind: 'limit'; game: SelectedGame }
  | { kind: 'time'; game: SelectedGame; limit: number | null }
  | { kind: 'review'; session: SessionDraft };
type SchedulingStep = Extract<DraftStep, { kind: 'time' | 'review' }>;
type WizardRow = ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>;

type WizardPage = {
  step: DraftStep;
  current?: string;
};
type WizardProgress = WizardPage & { history: WizardPage[] };
type WizardTarget = GuildSettings & { guildName: string };
type WizardDraft = WizardProgress & {
  target: WizardTarget;
  copy: Messages;
  id: string;
  expiry: NodeJS.Timeout;
  busy: boolean;
  dm: boolean;
  messageId?: string;
  prompt?: Message;
};
type PromptSender = (payload: ReturnType<typeof wizardMessage>) => Promise<Message>;

export type PublishResult = { content: string; published: boolean };

const draftLifetime = 15 * 60 * 1000;
const gamesPerPage = 25;

export class SessionWizard {
  private readonly drafts = new Map<string, WizardDraft>();

  constructor(
    private readonly publish: (draft: SessionDraft, target: GuildSettings) => Promise<PublishResult>,
    private readonly games?: SteamGridDb,
  ) {}

  async start(interaction: ChatInputCommandInteraction, target: WizardTarget): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const userId = interaction.user.id;
    const previous = this.drafts.get(userId);
    const copy = getLocale(target.locale).messages;
    if (previous?.busy) {
      await interaction.editReply(copy.wizard.setupBusy);
      return;
    }
    if (previous) this.finish(userId, previous.id);

    const draftId = randomUUID();
    const expiry = setTimeout(() => this.finish(userId, draftId), draftLifetime).unref();
    const draft: WizardDraft = { target, copy, id: draftId, step: { kind: 'source' }, expiry, busy: true, dm: true, history: [] };
    this.drafts.set(userId, draft);
    try {
      let dm;
      try {
        dm = await interaction.user.send(this.render(draft));
      } catch {
        draft.dm = false;
        const fallback = await interaction.editReply(this.render(draft));
        draft.messageId = fallback.id;
        return;
      }
      draft.messageId = dm.id;
      draft.prompt = dm;
      await interaction.editReply({ content: this.format(draft, draft.copy.wizard.continueInDm, { url: dm.url }), allowedMentions: noMentions });
    } finally {
      draft.busy = false;
    }
  }

  async handleMessage(message: Message): Promise<void> {
    if (message.author.bot || message.channel.type !== ChannelType.DM) return;
    const draft = this.drafts.get(message.author.id);
    const input = message.content.trim();
    if (!draft?.dm || draft.busy || !input || draft.step.kind === 'review') return;
    if (message.reference?.messageId && message.reference.messageId !== draft.messageId) {
      await message.reply({ content: draft.copy.wizard.latest, allowedMentions: noMentions });
      return;
    }
    if (draft.step.kind === 'source' && this.games) {
      await message.reply({ content: draft.copy.wizard.chooseSourceHelp, allowedMentions: noMentions });
      return;
    }

    draft.busy = true;
    try {
      const step = draft.step;
      const previous = snapshot(draft);
      let notice;
      let answer = input;
      switch (step.kind) {
        case 'source':
        case 'title':
          notice = this.setCustomTitle(draft, input);
          break;
        case 'game': {
          const result = await this.submitGameName(draft, input);
          notice = result.notice;
          answer = result.gameName ?? input;
          break;
        }
        case 'limit':
          notice = this.setLimit(draft, step.game, input);
          break;
        case 'time':
          notice = this.setSchedule(draft, step, input, '', message.author.id);
          break;
      }
      await this.advance(draft, previous, (payload) => message.reply(payload), notice ? undefined : answer, notice);
    } finally {
      draft.busy = false;
    }
  }

  async handle(interaction: WizardInteraction, fallbackLocale: Locale = defaultLocale): Promise<void> {
    const [, guildId, draftId, action] = interaction.customId.split(':');
    const userId = interaction.user.id;
    const draft = this.drafts.get(userId);
    if (!draft || draft.id !== draftId || draft.target.guildId !== guildId
      || (interaction.guildId != null && interaction.guildId !== guildId)) {
      await interaction.reply({ content: getLocale(fallbackLocale).messages.wizard.expired, flags: MessageFlags.Ephemeral });
      return;
    }
    if (draft.busy) {
      await interaction.reply({ content: draft.copy.wizard.wait, flags: MessageFlags.Ephemeral });
      return;
    }
    if (interaction.message.id !== draft.messageId) {
      await interaction.reply({ content: draft.copy.wizard.latest, flags: MessageFlags.Ephemeral });
      return;
    }

    draft.busy = true;
    try {
      if (interaction.isButton() && action === 'cancel') {
        this.finish(userId, draft.id);
        await interaction.update(wizardMessage(draft.copy.wizard.cancelled));
        return;
      }
      if (interaction.isButton() && action === 'back' && draft.history.length) {
        await interaction.deferUpdate();
        const previous = snapshot(draft);
        const page = draft.history.pop()!;
        draft.step = page.step;
        draft.current = page.current;
        await this.advance(draft, previous, this.sender(draft, interaction), undefined, undefined, true);
        return;
      }

      const step = draft.step;
      if (step.kind === 'source' || step.kind === 'game') await this.chooseTitle(interaction, action, draft, step);
      if (step.kind === 'limit') await this.chooseLimit(interaction, action, draft, step.game);
      if (step.kind === 'time' || step.kind === 'review') await this.schedule(interaction, action, draft, step);
    } finally {
      draft.busy = false;
    }
  }

  private async chooseTitle(
    interaction: WizardInteraction, action: string, draft: WizardDraft, step: Extract<DraftStep, { kind: 'source' | 'game' }>,
  ) {
    const copy = draft.copy.wizard;
    if (draft.dm && step.kind === 'source' && interaction.isButton()
      && (action === 'custom-title' || (action === 'search' && this.games))) {
      await interaction.deferUpdate();
      const previous = snapshot(draft);
      draft.step = action === 'search' ? { kind: 'game', results: [], page: 0 } : { kind: 'title' };
      await this.advance(draft, previous, this.sender(draft, interaction));
    } else if (!draft.dm && step.kind === 'source' && interaction.isButton() && action === 'custom-title') {
      await interaction.showModal(modal(draft, 'session-title', copy.enterTitle, [
        field('title', copy.titleLabel, copy.titleExample, 100),
      ]));
    } else if (!draft.dm && step.kind === 'source' && interaction.isModalSubmit() && action === 'session-title') {
      await interaction.deferUpdate();
      const previous = snapshot(draft);
      const title = interaction.fields.getTextInputValue('title').trim();
      const notice = this.setCustomTitle(draft, title);
      await this.advance(draft, previous, this.sender(draft, interaction), notice ? undefined : title, notice);
    } else if (step.kind === 'game' && interaction.isButton() && (action === 'previous-games' || action === 'next-games')) {
      const page = step.page + (action === 'previous-games' ? -1 : 1);
      if (page < 0 || page * gamesPerPage >= step.results.length) {
        await this.refresh(interaction, draft);
        return;
      }
      const nextStep = { ...step, page };
      await interaction.update(this.render({ ...draft, step: nextStep }));
      draft.step = nextStep;
    } else if (!draft.dm && this.games && interaction.isButton() && action === 'search') {
      await interaction.showModal(modal(draft, 'game-query', copy.gameModal, [
        field('query', copy.gameName, copy.gameExample, 100),
      ]));
    } else if (!draft.dm && this.games && interaction.isModalSubmit() && action === 'game-query') {
      await interaction.deferUpdate();
      const previous = snapshot(draft);
      const { gameName, notice } = await this.submitGameName(draft, interaction.fields.getTextInputValue('query').trim());
      await this.advance(draft, previous, this.sender(draft, interaction), gameName, notice);
    } else if (step.kind === 'game' && interaction.isStringSelectMenu() && action === 'game') {
      const game = step.results.find(({ id }) => String(id) === interaction.values[0]);
      if (!game) {
        await interaction.update(this.render(draft, draft.copy.wizard.selectCurrent));
        return;
      }
      await interaction.deferUpdate();
      const previous = snapshot(draft);
      await this.selectGame(draft, game);
      await this.advance(draft, previous, this.sender(draft, interaction), game.name);
    } else {
      await this.refresh(interaction, draft);
    }
  }

  private setCustomTitle(draft: WizardDraft, title: string) {
    if (!title) return draft.copy.wizard.titleRequired;
    if (title.length > 100) return draft.copy.wizard.titleTooLong;
    draft.step = { kind: 'limit', game: { id: null, name: title, heroUrl: null } };
  }

  private async submitGameName(draft: WizardDraft, query: string) {
    if (!query) return { notice: draft.copy.wizard.gameNameRequired };
    if (query.length > 100) return { notice: draft.copy.wizard.queryTooLong };
    if (!this.games) return { notice: draft.copy.wizard.searchFailed };

    try {
      const results = await this.games.search(query);
      if (results.length === 1) {
        await this.selectGame(draft, results[0]);
        return { gameName: results[0].name };
      }

      draft.step = { kind: 'game', results, page: 0 };
      return results.length ? { gameName: query } : { notice: draft.copy.wizard.noResults };
    } catch {
      return { notice: draft.copy.wizard.searchFailed };
    }
  }

  private async selectGame(draft: WizardDraft, game: Game) {
    const heroUrl = await this.games?.hero(game.id) ?? null;
    draft.step = { kind: 'limit', game: { ...game, heroUrl } };
  }

  private setLimit(draft: WizardDraft, game: SelectedGame, value: string) {
    const limit = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(limit) || limit === 1) {
      return draft.copy.wizard.limitRule;
    }
    draft.step = { kind: 'time', game, limit: limit === 0 ? null : limit };
  }

  private async chooseLimit(interaction: WizardInteraction, action: string, draft: WizardDraft, game: SelectedGame) {
    if (!draft.dm && interaction.isButton() && action === 'limit') {
      await interaction.showModal(modal(draft, 'player-limit', draft.copy.wizard.setLimit, [
        field('players', draft.copy.wizard.limitLabel, draft.copy.wizard.limitExample, 16),
      ]));
    } else if (!draft.dm && interaction.isModalSubmit() && action === 'player-limit') {
      await interaction.deferUpdate();
      const previous = snapshot(draft);
      const value = interaction.fields.getTextInputValue('players').trim();
      const notice = this.setLimit(draft, game, value);
      await this.advance(draft, previous, this.sender(draft, interaction), notice ? undefined : value, notice);
    } else {
      await this.refresh(interaction, draft);
    }
  }

  private async schedule(
    interaction: WizardInteraction, action: string, draft: WizardDraft, step: SchedulingStep,
  ) {
    const { timeZone } = draft.target;
    const session = step.kind === 'review' ? step.session : undefined;
    const editStart = session !== undefined && action === 'edit-start';
    const editEnd = session !== undefined && action === 'edit-end';
    const formatTime = (value?: number | null) => value == null ? '' :
      DateTime.fromMillis(value, { zone: timeZone, locale: 'en-US' }).toFormat('yyyy-MM-dd HH:mm');

    if (interaction.isButton() && ((step.kind === 'time' && action === 'time') || editStart || editEnd)) {
      const { date, wizard } = draft.copy;
      const fields: LabelBuilder[] = [];
      if (!editEnd) {
        const label = this.format(draft, date.startLabel, { zone: timeZone });
        fields.push(field('start', label, date.placeholder, 80, formatTime(session?.startsAt)));
      }
      if (!editStart) {
        fields.push(field('end', date.endLabel, date.endPlaceholder, 80, formatTime(session?.endsAt), false));
      }
      const endTitle = session?.endsAt == null ? wizard.addEnd : wizard.editEnd;
      const title = editStart ? wizard.editStart : editEnd ? endTitle : wizard.setTime;
      await interaction.showModal(modal(draft, action === 'time' ? 'session-start' : action, title, fields));
    } else if (interaction.isModalSubmit() && ((step.kind === 'time' && action === 'session-start') || editStart || editEnd)) {
      const start = editEnd ? formatTime(session?.startsAt) : interaction.fields.getTextInputValue('start').trim();
      let end = '';
      if (editStart) end = formatTime(session?.endsAt);
      else if (interaction.fields.fields.has('end')) end = interaction.fields.getTextInputValue('end') ?? '';
      await interaction.deferUpdate();
      const previous = snapshot(draft);
      const notice = this.setSchedule(draft, step, start, end, interaction.user.id);
      await this.advance(draft, previous, this.sender(draft, interaction), notice ? undefined : (editEnd ? end : start), notice);
    } else if (interaction.isButton() && action === 'publish' && step.kind === 'review') {
      await interaction.deferUpdate();
      let result: PublishResult;
      try {
        result = await this.publish(step.session, draft.target);
      } catch (error) {
        this.finish(interaction.user.id, draft.id);
        await interaction.editReply(wizardMessage(draft.copy.wizard.publishUnconfirmed));
        throw error;
      }
      if (result.published) {
        this.finish(interaction.user.id, draft.id);
        await interaction.editReply(wizardMessage(result.content));
      } else {
        await interaction.editReply(this.render(draft, result.content));
      }
    } else {
      await this.refresh(interaction, draft);
    }
  }

  private sender(draft: WizardDraft, interaction: WizardInteraction): PromptSender {
    return draft.dm ? (payload) => interaction.user.send(payload) : (payload) => interaction.editReply(payload);
  }

  private async advance(
    draft: WizardDraft, previous: WizardProgress, send: PromptSender, answer?: string, notice?: string, back = false,
  ) {
    const oldPrompt = draft.prompt;
    if (!back && draft.step.kind !== previous.step.kind) {
      draft.history.push({ step: previous.step, current: answer });
      draft.current = undefined;
    }
    try {
      const prompt = await send(this.render(draft, notice));
      if (draft.dm) {
        draft.prompt = prompt;
        draft.messageId = prompt.id;
      }
    } catch (error) {
      Object.assign(draft, previous);
      throw error;
    }

    if (oldPrompt) {
      const { title } = this.question(draft, previous.step, true);
      const detail = answer ? this.format(draft, draft.copy.wizard.current, { answer: answerText(answer) }) : undefined;
      await oldPrompt.edit(wizardMessage(questionCard(title, detail))).catch(() => undefined);
    }
  }

  private setSchedule(draft: WizardDraft, step: SchedulingStep, start: string, end: string, userId: string) {
    try {
      const { timeZone, locale } = draft.target;
      const now = Date.now();
      const startsAt = parseSessionStart(start, timeZone, now, locale);
      const endsAt = parseSessionEnd(end, timeZone, now, startsAt, locale);
      const session = step.kind === 'review' ? step.session : {
        gameId: step.game.id === null ? null : String(step.game.id), gameName: step.game.name.trim(), heroUrl: step.game.heroUrl,
        playerLimit: step.limit, organizerId: userId,
      };
      draft.step = { kind: 'review', session: { ...session, startsAt, endsAt } };
    } catch (error) {
      return error instanceof Error ? error.message : draft.copy.wizard.invalidStart;
    }
  }

  private async refresh(interaction: WizardInteraction, draft: WizardDraft) {
    await interaction.update(this.render(draft));
  }

  private finish(userId: string, draftId: string): void {
    const draft = this.drafts.get(userId);
    if (!draft || draft.id !== draftId) return;
    clearTimeout(draft.expiry);
    this.drafts.delete(userId);
  }

  private render(draft: WizardDraft, notice?: string) {
    const step = draft.step;
    const copy = draft.copy.wizard;
    const rows: WizardRow[] = [];
    const controls = new ActionRowBuilder<ButtonBuilder>();
    if (step.kind === 'source') {
      if (this.games) controls.addComponents(button(draft, 'search', copy.searchGames));
      controls.addComponents(button(draft, 'custom-title', copy.enterTitle, this.games ? ButtonStyle.Secondary : ButtonStyle.Primary));
    } else if (step.kind === 'game') {
      if (step.results.length) {
        const start = step.page * gamesPerPage;
        rows.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          new StringSelectMenuBuilder().setCustomId(id(draft, 'game')).setPlaceholder(copy.selectGame).addOptions(
            step.results.slice(start, start + gamesPerPage).map(({ id, name, release_date }) => {
              const year = typeof release_date === 'number' && release_date > 0
                ? new Date(release_date * 1000).getUTCFullYear()
                : undefined;
              return {
                label: name.trim().slice(0, 100).toWellFormed(),
                value: String(id),
                description: year ? this.format(draft, copy.releaseYear, { year }) : undefined,
              };
            }),
          ),
        ));
        if (start > 0) controls.addComponents(button(draft, 'previous-games', copy.previousGames, ButtonStyle.Secondary));
        if (start + gamesPerPage < step.results.length) controls.addComponents(button(draft, 'next-games', copy.nextGames, ButtonStyle.Secondary));
      }
      if (!draft.dm) controls.addComponents(button(draft, 'search', copy.searchGames));
    } else if (step.kind === 'limit') {
      if (!draft.dm) controls.addComponents(button(draft, 'limit', copy.setLimit));
    } else if (step.kind === 'time') {
      controls.addComponents(button(draft, 'time', copy.setTime));
    } else if (step.kind === 'review') {
      controls.addComponents(
        button(draft, 'publish', copy.publish, ButtonStyle.Success),
        button(draft, 'edit-start', copy.editStart, ButtonStyle.Secondary),
        button(draft, 'edit-end', step.session.endsAt == null ? copy.addEnd : copy.editEnd, ButtonStyle.Secondary),
      );
    }

    if (draft.history.length) controls.addComponents(button(draft, 'back', copy.back, ButtonStyle.Secondary));
    rows.push(controls.addComponents(button(draft, 'cancel', copy.cancel, ButtonStyle.Secondary)));

    const { title, help } = this.question(draft, step, draft.dm);
    const current = draft.current ? this.format(draft, copy.current, { answer: answerText(draft.current) }) : undefined;
    const destination = step.kind === 'review' || step.kind === 'source'
      ? this.format(draft, copy.target, { channelId: draft.target.channelId, guildName: answerText(draft.target.guildName) })
      : undefined;
    const message = wizardMessage(questionCard(title, [notice, current, help, destination].filter(Boolean).join('\n')), rows);
    if (step.kind !== 'review') return message;

    const fallback = step.session.gameId === null && !step.session.heroUrl;
    const preview = sessionCard(step.session, [{ userId: step.session.organizerId, status: 'going' }], draft.target.locale, fallback);
    return { ...message, components: [preview, ...message.components], files: fallback ? [fallbackArtworkFile] : [] };
  }

  private question(draft: WizardDraft, step: DraftStep, dm: boolean): { title: string; help?: string } {
    const copy = draft.copy.wizard;
    const input = dm ? 'dm' : 'form';
    switch (step.kind) {
      case 'source':
        if (this.games) return { title: copy.chooseSource };
        return { title: copy.enterTitle, help: dm ? copy.titleReply : undefined };
      case 'title':
        return { title: copy.enterTitle, help: copy.titleReply };
      case 'game':
        return step.results.length
          ? { title: copy.resultsTitle, help: copy.resultsHelp[input] }
          : { title: copy.searchTitle, help: copy.searchHelp[input] };
      case 'limit':
        return { title: copy.limitTitle, help: this.format(draft, copy.limitHelp[input], { title: answerText(step.game.name) }) };
      case 'time':
        return { title: copy.timeTitle, help: this.format(draft, draft.copy.date.help, { zone: draft.target.timeZone }) };
      case 'review':
        return { title: copy.reviewTitle, help: copy.reviewHelp };
    }
  }

  private format(draft: WizardDraft, pattern: string, values: Record<string, string | number>): string {
    return formatMessage(draft.target.locale, pattern, values);
  }
}

function wizardMessage(content: string | ContainerBuilder, components: WizardRow[] = []) {
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [typeof content === 'string' ? new TextDisplayBuilder().setContent(content) : content, ...components],
    allowedMentions: noMentions,
    attachments: [],
  };
}

function questionCard(title: string, detail?: string): ContainerBuilder {
  return new ContainerBuilder().setAccentColor(0x5865f2).addTextDisplayComponents(
    new TextDisplayBuilder().setContent(detail ? `## ${title}\n${detail}` : `## ${title}`),
  );
}

function snapshot(draft: WizardDraft): WizardProgress {
  return { step: draft.step, current: draft.current, history: [...draft.history] };
}

function answerText(answer: string): string {
  return escapeMarkdown(answer.replace(/\s+/g, ' ').trim().slice(0, 256).toWellFormed());
}

function id(draft: WizardDraft, action: string): string {
  return `wizard:${draft.target.guildId}:${draft.id}:${action}`;
}

function button(draft: WizardDraft, action: string, label: string, style = ButtonStyle.Primary): ButtonBuilder {
  return new ButtonBuilder().setCustomId(id(draft, action)).setLabel(label).setStyle(style);
}

function modal(draft: WizardDraft, action: string, title: string, fields: LabelBuilder[]): ModalBuilder {
  return new ModalBuilder().setCustomId(id(draft, action)).setTitle(title).addLabelComponents(fields);
}

function field(name: string, label: string, placeholder: string, maxLength: number, value = '', required = true): LabelBuilder {
  const input = new TextInputBuilder().setCustomId(name).setStyle(TextInputStyle.Short)
    .setPlaceholder(placeholder).setMaxLength(maxLength).setRequired(required);
  if (value) input.setValue(value);
  return new LabelBuilder().setLabel(label.slice(0, 45)).setTextInputComponent(input);
}
