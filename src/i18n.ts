import { de as germanDates, en as englishDates } from 'chrono-node';
import { IntlMessageFormat } from 'intl-messageformat';
import de from '../locales/de.json' with { type: 'json' };
import en from '../locales/en.json' with { type: 'json' };

export type Messages = typeof en;

type LocaleDefinition = {
  messages: Messages;
  aliases?: readonly string[];
  dateParser?: Pick<typeof englishDates, 'parse'>;
};

const locales = {
  en: { messages: en, aliases: ['en-us'] },
  de: { messages: de, aliases: ['de-de'], dateParser: germanDates },
} satisfies Record<string, LocaleDefinition>;

export type Locale = keyof typeof locales;
export const defaultLocale = 'en' satisfies Locale;
export const availableLocales = Object.keys(locales) as Locale[];

export function resolveLocale(value?: string): Locale {
  const requested = value?.trim().toLowerCase() || defaultLocale;
  for (const [locale, definition] of Object.entries(locales) as [Locale, LocaleDefinition][]) {
    if (requested === locale || definition.aliases?.includes(requested)) return locale;
  }
  throw new Error(`LOCALE must be one of: ${Object.keys(locales).join(', ')}.`);
}

export function getLocale(locale: Locale): LocaleDefinition {
  return locales[locale];
}

export function dateParsersFor(locale: Locale) {
  const localParser = getLocale(locale).dateParser;
  return localParser ? [localParser, englishDates] : [englishDates];
}

export function formatMessage(locale: Locale, pattern: string, values: Record<string, string | number>): string {
  const result = new IntlMessageFormat(pattern, locale, undefined, { ignoreTag: true }).format<string>(values);
  return typeof result === 'string' ? result : result.join('');
}
