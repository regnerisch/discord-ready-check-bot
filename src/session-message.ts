import { fileURLToPath } from 'node:url';
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, escapeMarkdown, MediaGalleryBuilder,
  MediaGalleryItemBuilder, MessageFlags, SeparatorBuilder, TextDisplayBuilder,
} from 'discord.js';
import type { MessageMentionOptions } from 'discord.js';
import { defaultLocale, formatMessage, getLocale } from './i18n.js';
import type { Locale } from './i18n.js';
import type { Attendance, Session, SessionDraft } from './sessions.js';

export const noMentions: MessageMentionOptions = { parse: [], repliedUser: false };

export const fallbackArtworkFile = {
  attachment: fileURLToPath(new URL('../assets/session-artwork.png', import.meta.url)),
  name: 'session-artwork.png',
};

const attendanceGroups = [
  { status: 'going', emoji: '✅', style: ButtonStyle.Success },
  { status: 'late', emoji: '🕒', style: ButtonStyle.Primary },
  { status: 'maybe', emoji: '❔', style: ButtonStyle.Secondary },
] as const;

function roster(members: Attendance[], locale: Locale): string {
  if (members.length === 0) return '—';

  const lines = members.slice(0, 10).map((person) => `<@${person.userId}>`);
  if (members.length > 10) {
    lines.push(`*${formatMessage(locale, getLocale(locale).messages.card.more, { count: members.length - 10 })}*`);
  }
  return lines.join('\n');
}

export function sessionCard(session: SessionDraft, people: Attendance[], locale: Locale = defaultLocale, showFallback = false, closed = false) {
  const copy = getLocale(locale).messages.card;
  const occupied = people.filter((person) => person.status !== 'maybe').length;
  const open = session.playerLimit === null ? null : session.playerLimit - occupied;
  const availability = open === null ? copy.unlimited : open === 0 ? copy.full : formatMessage(locale, copy.open, { count: open });
  const confirmed = session.playerLimit === null ? `${occupied}` : `${occupied} / ${session.playerLimit}`;
  const start = session.startsAt / 1000;
  const schedule = [`**${copy.starts}** <t:${start}:F> · <t:${start}:R>`];
  if (session.endsAt != null) schedule.push(`**${copy.ends}** <t:${session.endsAt / 1000}:F>`);

  const title = session.gameName.replace(/\s+/g, ' ').trim().slice(0, 256).toWellFormed();
  const card = new ContainerBuilder().setAccentColor(closed ? 0x80848e : 0x5865f2);
  const host = formatMessage(locale, copy.hostedBy, { id: session.organizerId });
  const heading = `# ${escapeMarkdown(title)}\n${closed ? `**🔒 ${copy.closed}**\n` : ''}${host}`;
  const attendance = `**${formatMessage(locale, copy.confirmed, { count: confirmed })}**`;
  const artwork = session.heroUrl ?? (showFallback ? `attachment://${fallbackArtworkFile.name}` : null);
  if (artwork) {
    card.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(
      new MediaGalleryItemBuilder().setURL(artwork)
        .setDescription(session.heroUrl ? formatMessage(locale, copy.artwork, { title }) : copy.fallbackArtwork),
    ));
  }
  return card
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(heading))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`${schedule.join('\n')}\n${closed ? attendance : `${attendance} · ${availability}`}`))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(...attendanceGroups.map(({ status, emoji }) => {
      const members = people.filter((person) => person.status === status);
      return new TextDisplayBuilder().setContent(`**${emoji} ${copy.groups[status].label} (${members.length})**\n${roster(members, locale)}`);
    }));
}

export function sessionMessage(session: Session, people: Attendance[], locale: Locale = defaultLocale, showFallback = false, now = Date.now()) {
  const copy = getLocale(locale).messages.card;
  const closed = session.startsAt <= now;
  const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
    ...attendanceGroups.map(({ status, style, emoji }) => new ButtonBuilder()
      .setCustomId(`session:${session.id}:${status}`).setLabel(copy.groups[status].button).setStyle(style).setEmoji(emoji).setDisabled(closed)),
    new ButtonBuilder().setCustomId(`session:${session.id}:leave`).setLabel(copy.leave).setStyle(ButtonStyle.Danger).setDisabled(closed),
  );

  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [sessionCard(session, people, locale, showFallback, closed).addActionRowComponents(buttons)],
    allowedMentions: noMentions,
  };
}
