import { randomUUID } from 'node:crypto';
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, ContainerBuilder, escapeMarkdown, LabelBuilder, MessageFlags, ModalBuilder,
  StringSelectMenuBuilder, TextDisplayBuilder, TextInputBuilder, TextInputStyle,
} from 'discord.js';
import type {
  ButtonInteraction, ChatInputCommandInteraction, Message, ModalMessageModalSubmitInteraction, StringSelectMenuInteraction,
} from 'discord.js';
import { DateTime } from 'luxon';
import { formatMessage, getLocale } from './i18n.js';
import type { Locale, Messages } from './i18n.js';
import { noMentions, sessionCard } from './session-message.js';
import { parseSessionStart } from './session-time.js';
import type { SessionDraft } from './sessions.js';
import type { Game, SteamGridDb } from './steam-grid-db.js';

type WizardInteraction = ButtonInteraction | StringSelectMenuInteraction | ModalMessageModalSubmitInteraction;
type SelectedGame = { id: number | null; name: string; heroUrl: string | null };
type DraftStep =
  | { kind: 'game'; results: Game[] }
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
type WizardDraft = WizardProgress & {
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

export class SessionWizard {
  private readonly drafts = new Map<string, WizardDraft>();
  private readonly copy: Messages;

  constructor(
    private readonly dateSettings: { timeZone: string; locale: Locale },
    private readonly publish: (draft: SessionDraft) => Promise<PublishResult>,
    private readonly games?: SteamGridDb,
  ) {
    this.copy = getLocale(dateSettings.locale).messages;
  }

  async start(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const userId = interaction.user.id;
    const previous = this.drafts.get(userId);
    if (previous?.busy) {
      await interaction.editReply(this.copy.wizard.setupBusy);
      return;
    }
    if (previous) this.finish(userId, previous.id);

    const draftId = randomUUID();
    const expiry = setTimeout(() => this.finish(userId, draftId), draftLifetime).unref();
    const draft: WizardDraft = { id: draftId, step: { kind: 'game', results: [] }, expiry, busy: true, dm: true, history: [] };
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
      await interaction.editReply({ content: this.format(this.copy.wizard.continueInDm, { url: dm.url }), allowedMentions: noMentions });
    } finally {
      draft.busy = false;
    }
  }

  async handleMessage(message: Message): Promise<void> {
    if (message.author.bot || message.channel.type !== ChannelType.DM) return;
    const draft = this.drafts.get(message.author.id);
    const input = message.content.trim();
    if (!draft?.dm || draft.busy || !input || draft.step.kind === 'review') return;

    draft.busy = true;
    try {
      const step = draft.step;
      const previous = snapshot(draft);
      let notice;
      let answer = input;
      switch (step.kind) {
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
          notice = this.setStart(draft, step, input, message.author.id);
          break;
      }
      await this.advance(draft, previous, (payload) => message.reply(payload), notice ? undefined : answer, notice);
    } finally {
      draft.busy = false;
    }
  }

  async handle(interaction: WizardInteraction): Promise<void> {
    const [, draftId, action] = interaction.customId.split(':');
    const userId = interaction.user.id;
    const draft = this.drafts.get(userId);
    if (!draft || draft.id !== draftId) {
      await interaction.reply({ content: this.copy.wizard.expired, flags: MessageFlags.Ephemeral });
      return;
    }
    if (draft.busy) {
      await interaction.reply({ content: this.copy.wizard.wait, flags: MessageFlags.Ephemeral });
      return;
    }
    if (interaction.message.id !== draft.messageId) {
      await interaction.reply({ content: this.copy.wizard.latest, flags: MessageFlags.Ephemeral });
      return;
    }

    draft.busy = true;
    try {
      if (interaction.isButton() && action === 'cancel') {
        this.finish(userId, draft.id);
        await interaction.update(wizardMessage(this.copy.wizard.cancelled));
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
      if (step.kind === 'game') await this.chooseGame(interaction, action, draft, step);
      if (step.kind === 'limit') await this.chooseLimit(interaction, action, draft, step.game);
      if (step.kind === 'time' || step.kind === 'review') await this.schedule(interaction, action, draft, step);
    } finally {
      draft.busy = false;
    }
  }

  private async chooseGame(interaction: WizardInteraction, action: string, draft: WizardDraft, step: Extract<DraftStep, { kind: 'game' }>) {
    if (interaction.isButton() && action === 'search') {
      const title = this.games ? this.copy.wizard.gameModal : this.copy.wizard.enterGameName;
      await interaction.showModal(modal(draft, 'game-query', title, [
        field('query', this.copy.wizard.gameName, this.copy.wizard.gameExample, 100),
      ]));
    } else if (interaction.isModalSubmit() && action === 'game-query') {
      await interaction.deferUpdate();
      const previous = snapshot(draft);
      const { gameName, notice } = await this.submitGameName(draft, interaction.fields.getTextInputValue('query').trim());
      await this.advance(draft, previous, this.sender(draft, interaction), gameName, notice);
    } else if (interaction.isStringSelectMenu() && action === 'game') {
      const game = step.results.find(({ id }) => String(id) === interaction.values[0]);
      if (!game) {
        await interaction.update(this.render(draft, this.copy.wizard.selectCurrent));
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

  private async submitGameName(draft: WizardDraft, query: string) {
    if (!query) return { notice: this.copy.wizard.gameNameRequired };
    if (query.length > 100) return { notice: this.copy.wizard.queryTooLong };
    if (!this.games) {
      draft.step = { kind: 'limit', game: { id: null, name: query, heroUrl: null } };
      return { gameName: query };
    }

    try {
      const results = await this.games.search(query);
      const title = comparableTitle(query);
      const exact = results.filter((game) => comparableTitle(game.name) === title);
      if (exact.length === 1) {
        await this.selectGame(draft, exact[0]);
        return { gameName: exact[0].name };
      }

      const matches = exact.length ? [...exact, ...results.filter((game) => !exact.includes(game))] : results;
      draft.step = { kind: 'game', results: matches.slice(0, 25) };
      return { notice: results.length ? undefined : this.copy.wizard.noResults };
    } catch {
      return { notice: this.copy.wizard.searchFailed };
    }
  }

  private async selectGame(draft: WizardDraft, game: Game) {
    const heroUrl = await this.games?.hero(game.id) ?? null;
    draft.step = { kind: 'limit', game: { ...game, heroUrl } };
  }

  private setLimit(draft: WizardDraft, game: SelectedGame, value: string) {
    const limit = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(limit) || limit === 1) {
      return this.copy.wizard.limitRule;
    }
    draft.step = { kind: 'time', game, limit: limit === 0 ? null : limit };
  }

  private async chooseLimit(interaction: WizardInteraction, action: string, draft: WizardDraft, game: SelectedGame) {
    if (!draft.dm && interaction.isButton() && action === 'limit') {
      await interaction.showModal(modal(draft, 'player-limit', this.copy.wizard.setLimit, [
        field('players', this.copy.wizard.limitLabel, this.copy.wizard.limitExample, 16),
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
    if (interaction.isButton() && action === 'time') {
      const { timeZone } = this.dateSettings;
      const currentStart = step.kind === 'review'
        ? DateTime.fromMillis(step.session.startsAt, { zone: timeZone, locale: 'en-US' }).toFormat('yyyy-MM-dd HH:mm')
        : '';
      await interaction.showModal(modal(draft, 'session-start', this.copy.wizard.setStart, [
        field('start', this.format(this.copy.date.startLabel, { zone: timeZone }), this.copy.date.placeholder, 80, currentStart),
      ]));
    } else if (interaction.isModalSubmit() && action === 'session-start') {
      const start = interaction.fields.getTextInputValue('start').trim();
      await interaction.deferUpdate();
      const previous = snapshot(draft);
      const notice = this.setStart(draft, step, start, interaction.user.id);
      await this.advance(draft, previous, this.sender(draft, interaction), notice ? undefined : start, notice);
    } else if (interaction.isButton() && action === 'publish' && step.kind === 'review') {
      await interaction.deferUpdate();
      let result: PublishResult;
      try {
        result = await this.publish(step.session);
      } catch (error) {
        this.finish(interaction.user.id, draft.id);
        await interaction.editReply(wizardMessage(this.copy.wizard.publishUnconfirmed));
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
      const { title } = this.question(previous.step, true);
      const detail = answer ? this.format(this.copy.wizard.current, { answer: answerText(answer) }) : undefined;
      await oldPrompt.edit(wizardMessage(questionCard(title, detail))).catch(() => undefined);
    }
  }

  private setStart(draft: WizardDraft, step: SchedulingStep, start: string, userId: string) {
    try {
      const { timeZone, locale } = this.dateSettings;
      const startsAt = parseSessionStart(start, timeZone, Date.now(), locale);
      const session = step.kind === 'review' ? step.session : {
        gameId: step.game.id === null ? null : String(step.game.id), gameName: step.game.name.trim(), heroUrl: step.game.heroUrl,
        playerLimit: step.limit, organizerId: userId,
      };
      draft.step = { kind: 'review', session: { ...session, startsAt } };
    } catch (error) {
      return error instanceof Error ? error.message : this.copy.wizard.invalidStart;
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
    const copy = this.copy.wizard;
    const rows: WizardRow[] = [];
    const controls = new ActionRowBuilder<ButtonBuilder>();
    if (step.kind === 'game') {
      if (step.results.length) {
        rows.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          new StringSelectMenuBuilder().setCustomId(id(draft, 'game')).setPlaceholder(copy.selectGame).addOptions(
            step.results.map(({ id, name, release_date }) => {
              const year = typeof release_date === 'number' && release_date > 0
                ? new Date(release_date * 1000).getUTCFullYear()
                : undefined;
              return {
                label: name.trim().slice(0, 100).toWellFormed(),
                value: String(id),
                description: year ? this.format(copy.releaseYear, { year }) : undefined,
              };
            }),
          ),
        ));
      }
      if (!draft.dm) controls.addComponents(button(draft, 'search', this.games ? copy.searchGames : copy.enterGameName));
    } else if (step.kind === 'limit') {
      if (!draft.dm) controls.addComponents(button(draft, 'limit', copy.setLimit));
    } else if (step.kind === 'time') {
      if (!draft.dm) controls.addComponents(button(draft, 'time', copy.setTime));
    } else {
      controls.addComponents(
        button(draft, 'publish', copy.publish, ButtonStyle.Success),
        button(draft, 'time', copy.editTime, ButtonStyle.Secondary),
      );
    }

    if (draft.history.length) controls.addComponents(button(draft, 'back', copy.back, ButtonStyle.Secondary));
    rows.push(controls.addComponents(button(draft, 'cancel', copy.cancel, ButtonStyle.Secondary)));

    const { title, help } = this.question(step, draft.dm);
    const current = draft.current ? this.format(copy.current, { answer: answerText(draft.current) }) : undefined;
    const message = wizardMessage(questionCard(title, [notice, current, help].filter(Boolean).join('\n')), rows);
    if (step.kind !== 'review') return message;

    const preview = sessionCard(step.session, [{ userId: step.session.organizerId, status: 'going' }], this.dateSettings.locale);
    return { ...message, components: [preview, ...message.components] };
  }

  private question(step: DraftStep, dm: boolean): { title: string; help?: string } {
    const copy = this.copy.wizard;
    const input = dm ? 'dm' : 'form';
    switch (step.kind) {
      case 'game':
        if (!this.games) return { title: copy.enterGameName, help: dm ? copy.gameNameReply : undefined };
        return step.results.length
          ? { title: copy.resultsTitle, help: copy.resultsHelp[input] }
          : { title: copy.searchTitle, help: copy.searchHelp[input] };
      case 'limit':
        return { title: copy.limitTitle, help: this.format(copy.limitHelp[input], { game: answerText(step.game.name) }) };
      case 'time':
        return { title: copy.timeTitle, help: this.format(this.copy.date.help, { zone: this.dateSettings.timeZone }) };
      case 'review':
        return { title: copy.reviewTitle, help: copy.reviewHelp };
    }
  }

  private format(pattern: string, values: Record<string, string | number>): string {
    return formatMessage(this.dateSettings.locale, pattern, values);
  }
}

function wizardMessage(content: string | ContainerBuilder, components: WizardRow[] = []) {
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [typeof content === 'string' ? new TextDisplayBuilder().setContent(content) : content, ...components],
    allowedMentions: noMentions,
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

function comparableTitle(title: string): string {
  return title.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function id(draft: WizardDraft, action: string): string {
  return `wizard:${draft.id}:${action}`;
}

function button(draft: WizardDraft, action: string, label: string, style = ButtonStyle.Primary): ButtonBuilder {
  return new ButtonBuilder().setCustomId(id(draft, action)).setLabel(label).setStyle(style);
}

function modal(draft: WizardDraft, action: string, title: string, fields: LabelBuilder[]): ModalBuilder {
  return new ModalBuilder().setCustomId(id(draft, action)).setTitle(title).addLabelComponents(fields);
}

function field(name: string, label: string, placeholder: string, maxLength: number, value = ''): LabelBuilder {
  const input = new TextInputBuilder().setCustomId(name).setStyle(TextInputStyle.Short)
    .setPlaceholder(placeholder).setMaxLength(maxLength).setRequired(true);
  if (value) input.setValue(value);
  return new LabelBuilder().setLabel(label.slice(0, 45)).setTextInputComponent(input);
}
