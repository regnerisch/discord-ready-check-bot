import { IANAZone } from 'luxon';
import { resolveLocale } from './i18n.js';

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set ${name} in your environment.`);
  return value;
}

function discordId(name: string): string {
  const value = required(name);
  if (!/^\d{17,20}$/.test(value)) throw new Error(`${name} must be a Discord ID.`);
  return value;
}

export function readConfig() {
  const timeZone = process.env.TIME_ZONE?.trim() || 'UTC';
  if (!IANAZone.isValidZone(timeZone)) {
    throw new Error('TIME_ZONE must be an IANA time zone, such as UTC or America/New_York.');
  }
  const locale = resolveLocale(process.env.LOCALE);
  const hasGuild = Boolean(process.env.DISCORD_GUILD_ID?.trim());
  const hasChannel = Boolean(process.env.DISCORD_CHANNEL_ID?.trim());
  if (hasGuild !== hasChannel) throw new Error('Set both DISCORD_GUILD_ID and DISCORD_CHANNEL_ID, or leave both empty and use /setup.');
  const legacyGuild = hasGuild ? {
    guildId: discordId('DISCORD_GUILD_ID'), channelId: discordId('DISCORD_CHANNEL_ID'), timeZone, locale,
  } : undefined;

  return {
    token: required('DISCORD_TOKEN'),
    applicationId: discordId('DISCORD_APPLICATION_ID'),
    legacyGuild,
    steamGridDbKey: process.env.STEAMGRIDDB_API_KEY?.trim(),
    databasePath: process.env.DATABASE_PATH?.trim() || 'data/ready-check.sqlite',
  } as const;
}
