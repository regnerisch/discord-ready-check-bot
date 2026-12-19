import { DateTime } from 'luxon';
import { dateParsersFor, defaultLocale, formatMessage, getLocale } from './i18n.js';
import type { Locale } from './i18n.js';

const inputFormat = 'yyyy-MM-dd HH:mm';
const calendarFormat = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;

function naturalDateTime(input: string, zone: string, now: number, locale: Locale): string | undefined {
  // Give Chrono the configured local calendar without letting it resolve daylight saving time.
  const localReference = DateTime.fromMillis(now, { zone }).setZone('UTC', { keepLocalTime: true }).toJSDate();
  for (const parser of dateParsersFor(locale)) {
    const results = parser.parse(input, { instant: localReference, timezone: 0 }, { forwardDate: true });
    if (results.length !== 1) continue;

    const { text, start, end } = results[0];
    if (text !== input || end || start.isCertain('timezoneOffset') || !start.isCertain('hour')
      || !(start.isCertain('day') || start.isCertain('weekday')) || start.get('second') !== 0 || start.get('millisecond') !== 0) {
      continue;
    }

    return DateTime.fromObject({
      year: start.get('year')!, month: start.get('month')!, day: start.get('day')!,
      hour: start.get('hour')!, minute: start.get('minute')!,
    }, { zone: 'UTC', locale: 'en-US' }).toFormat(inputFormat);
  }
}

export function parseSessionStart(value: string, zone: string, now: number, locale: Locale = defaultLocale): number {
  const copy = getLocale(locale).messages.date;
  const input = value.trim();
  const wallTime = calendarFormat.test(input) ? input : naturalDateTime(input, zone, now, locale);
  const time = wallTime ? DateTime.fromFormat(wallTime, inputFormat, { zone, locale: 'en-US' }) : undefined;
  if (!time?.isValid || time.toFormat(inputFormat) !== wallTime) {
    throw new Error(formatMessage(locale, copy.invalid, { zone }));
  }
  if (time.getPossibleOffsets().length > 1) {
    throw new Error(formatMessage(locale, copy.ambiguous, { zone }));
  }
  const startsAt = time.toMillis();
  if (startsAt <= now) throw new Error(copy.past);
  return startsAt;
}
