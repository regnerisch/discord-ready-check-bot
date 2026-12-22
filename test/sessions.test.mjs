import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ComponentType, MessageFlags } from 'discord.js';
import { formatMessage, getLocale, resolveLocale } from '../dist/i18n.js';
import { sessionMessage } from '../dist/session-message.js';
import { parseSessionEnd, parseSessionStart } from '../dist/session-time.js';
import { Sessions } from '../dist/sessions.js';

const now = Date.UTC(2027, 0, 1);
const target = { guildId: '100000000000000005', channelId: '100000000000000006' };
const sessionDraft = {
  gameId: '25',
  gameName: 'Portal 2',
  heroUrl: null,
  organizerId: '100000000000000001',
  startsAt: Date.UTC(2027, 0, 2),
  playerLimit: 2,
};

test('locale configuration defaults to English and accepts registered regional aliases', () => {
  assert.equal(resolveLocale(), 'en');
  assert.equal(resolveLocale('en-US'), 'en');
  assert.equal(resolveLocale(' DE-de '), 'de');
  assert.throws(() => resolveLocale('fr'), /LOCALE must be one of: en, de/);
});

test('translation JSON keeps placeholders and plural rules in the locale files', () => {
  const copy = getLocale('de').messages;
  assert.equal(formatMessage('de', copy.card.open, { count: 1 }), '1 freier Platz');
  assert.equal(formatMessage('de', copy.card.open, { count: 3 }), '3 freie Plätze');
  assert.equal(formatMessage('de', copy.card.hostedBy, { id: '123' }), 'Organisiert von <@123>');
});

test('parses absolute and English start times in the configured time zone', () => {
  assert.equal(parseSessionStart('2027-01-02 19:30', 'UTC', now), Date.UTC(2027, 0, 2, 19, 30));
  assert.equal(parseSessionStart('tomorrow 20:00', 'UTC', now), Date.UTC(2027, 0, 2, 20));
  assert.equal(parseSessionStart('Friday at 8pm', 'UTC', Date.UTC(2027, 0, 1, 23)), Date.UTC(2027, 0, 8, 20));
  assert.equal(parseSessionStart('tomorrow 20:00', 'Europe/Berlin', Date.UTC(2027, 0, 1, 23, 30)), Date.UTC(2027, 0, 3, 19));
});

test('German date input is opt-in and still accepts English phrases', () => {
  assert.throws(() => parseSessionStart('morgen um 20 Uhr', 'UTC', now), /existing date and time/);
  assert.equal(parseSessionStart('morgen um 20 Uhr', 'UTC', now, 'de'), Date.UTC(2027, 0, 2, 20));
  assert.equal(parseSessionStart('tomorrow 20:00', 'UTC', now, 'de'), Date.UTC(2027, 0, 2, 20));
  assert.equal(parseSessionStart('morgen um 20 Uhr', 'Europe/Berlin', Date.UTC(2027, 0, 1, 23, 30), 'de'), Date.UTC(2027, 0, 3, 19));
  assert.throws(() => parseSessionStart('morgen', 'UTC', now, 'de'), /Gib ein gültiges Datum mit Uhrzeit/);
});

test('rejects invalid, incomplete, past, and ambiguous start times', () => {
  for (const input of ['2027-02-30 19:00', '20:00', 'tomorrow', 'tomorrow 20:00 to 22:00', 'tomorrow 20:00 CET']) {
    assert.throws(() => parseSessionStart(input, 'UTC', now), /existing date and time/);
  }
  assert.throws(() => parseSessionStart('2027-01-01 00:00', 'UTC', now), /in the future/);
  assert.throws(() => parseSessionStart('today 20:00', 'UTC', Date.UTC(2027, 0, 1, 23)), /in the future/);
  assert.throws(() => parseSessionStart('tomorrow 02:30', 'America/New_York', Date.UTC(2027, 2, 13, 18)), /existing date and time/);
  assert.throws(() => parseSessionStart('tomorrow 01:30', 'America/New_York', Date.UTC(2027, 10, 6, 18)), /ambiguous/);
});

test('accepts an optional end on the local start date or a later date', () => {
  const start = Date.UTC(2027, 0, 1, 23);
  const zone = 'Europe/Berlin';
  assert.equal(parseSessionEnd(' ', zone, now, start), null);
  assert.equal(parseSessionEnd('02:00', zone, now, start), Date.UTC(2027, 0, 2, 1));
  assert.equal(parseSessionEnd('2027-01-03 02:00', zone, now, start), Date.UTC(2027, 0, 3, 1));
  assert.throws(() => parseSessionEnd('00:00', zone, now, start), /after the start time/);
  const clockChange = Date.UTC(2027, 2, 28, 0);
  assert.throws(() => parseSessionEnd('02:30', zone, now, clockChange), /existing date and time/);
});

test('only one contender gets the final spot and changing or releasing it is consistent', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'ready-check-'));
  const path = join(directory, 'sessions.sqlite');
  const first = new Sessions(path);
  const second = new Sessions(path);
  t.after(() => {
    first.close();
    second.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const session = first.create(sessionDraft, target);
  const { id } = session;
  assert.deepEqual(first.attendance(id), [{ userId: session.organizerId, status: 'going' }]);
  assert.deepEqual(first.changeAttendance(id, target, 'two', 'maybe', now), { session });
  const contenders = await Promise.all([
    Promise.resolve().then(() => first.changeAttendance(id, target, 'two', 'going', now)),
    Promise.resolve().then(() => second.changeAttendance(id, target, 'three', 'late', now)),
  ]);
  assert.equal(contenders.filter((result) => result === 'full').length, 1);
  const winner = contenders[0] === 'full' ? 'three' : 'two';
  const loser = winner === 'two' ? 'three' : 'two';
  assert.deepEqual(second.changeAttendance(id, target, winner, 'late', now), { session });
  assert.deepEqual(first.changeAttendance(id, target, winner, 'leave', now), { session });
  assert.deepEqual(second.changeAttendance(id, target, loser, 'going', now), { session });
  assert.deepEqual(first.attendance(id).filter(({ status }) => status !== 'maybe'), [
    { userId: session.organizerId, status: 'going' },
    { userId: loser, status: 'going' },
  ]);
  assert.deepEqual(first.changeAttendance(id, target, session.organizerId, 'leave', now), { session });
  assert.deepEqual(first.changeAttendance(id, target, winner, 'going', now), { session });
});

test('preserves end times, unlimited sessions, attendance, and button IDs across a restart', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'ready-check-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'sessions.sqlite');
  const first = new Sessions(path);
  const heroUrl = 'https://cdn2.steamgriddb.com/hero/portal.png';
  const endsAt = sessionDraft.startsAt + 3600000;
  const session = first.create({ ...sessionDraft, heroUrl, playerLimit: null, endsAt }, target);
  for (const userId of ['100000000000000002', '100000000000000003', '100000000000000004']) {
    assert.deepEqual(first.changeAttendance(session.id, target, userId, 'going', now), { session });
  }
  first.trackSessionPost(session.id, '100000000000000007', false);
  first.close();

  const reopened = new Sessions(path);
  t.after(() => reopened.close());
  const storedSession = reopened.get(session.id, target);
  assert.deepEqual(storedSession, session);
  assert.deepEqual(reopened.dueSessionPostActions(now), []);
  assert.deepEqual(reopened.dueSessionPostActions(session.startsAt), [
    { ...session, messageId: '100000000000000007', showFallback: false, action: 'close' },
  ]);
  const payload = sessionMessage(storedSession, reopened.attendance(session.id), 'en', false, now);
  const { components } = payload.components[0].toJSON();
  assert.equal(payload.flags, MessageFlags.IsComponentsV2);
  assert.equal(components[0].items[0].media.url, heroUrl);
  assert.match(components[1].content, /^# Portal 2\nHosted by /);
  const text = components.filter((item) => item.type === ComponentType.TextDisplay).map(({ content }) => content);
  assert.ok(text.some((content) => content.includes('**4 confirmed** · Unlimited spots')));
  assert.ok(text.some((content) => content.includes(`**Starts** <t:${session.startsAt / 1000}:F> · <t:${session.startsAt / 1000}:R>`)));
  assert.ok(text.some((content) => content.includes(`**Ends** <t:${endsAt / 1000}:F>`)));
  assert.ok(text.some((content) => content.startsWith('**✅ Going (4)**')));
  assert.ok(components.at(-1).components.every(({ disabled }) => !disabled));
  assert.deepEqual(components.at(-1).components.map(({ custom_id }) => custom_id), [
    `session:${session.id}:going`, `session:${session.id}:late`, `session:${session.id}:maybe`, `session:${session.id}:leave`,
  ]);
  assert.deepEqual(reopened.changeAttendance(session.id, target, '100000000000000003', 'late', now), { session });
  assert.equal(reopened.changeAttendance(session.id, target, '100000000000000003', 'leave', session.startsAt), 'closed');
});

test('older sessions keep their end time and attendance when migrated to a configured server', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'ready-check-'));
  const path = join(directory, 'sessions.sqlite');
  const first = new Sessions(path);
  const session = first.create(sessionDraft, target);
  first.changeAttendance(session.id, target, '100000000000000002', 'going', now);
  first.close();

  const legacy = new DatabaseSync(path);
  legacy.exec(`
    ALTER TABLE sessions DROP COLUMN heroUrl;
    ALTER TABLE sessions DROP COLUMN guildId;
    ALTER TABLE sessions DROP COLUMN channelId;
  `);
  const legacyEnd = session.startsAt + 3600000;
  legacy.prepare('UPDATE sessions SET endsAt = ? WHERE id = ?').run(legacyEnd, session.id);
  legacy.prepare('DELETE FROM attendance WHERE sessionId = ? AND userId = ?').run(session.id, session.organizerId);
  legacy.close();

  assert.throws(() => new Sessions(path), /migrate the existing single-server database/);
  const legacyGuild = { ...target, locale: 'de', timeZone: 'Europe/Berlin' };
  const migrated = new Sessions(path, legacyGuild);
  assert.deepEqual(migrated.guildSettings(target.guildId), { ...legacyGuild, autoDeleteMinutes: 0 });
  t.after(() => {
    migrated.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const stored = migrated.get(session.id, target);
  assert.deepEqual(stored, { ...session, endsAt: legacyEnd });
  const attendees = migrated.attendance(session.id);
  assert.deepEqual(attendees, [{ userId: '100000000000000002', status: 'going' }]);
  const card = sessionMessage(stored, attendees, 'en', false, now).components[0].toJSON();
  assert.equal(card.components[0].type, ComponentType.TextDisplay);
  assert.ok(card.components.some(({ content }) => content?.includes('**1 / 2 confirmed** · 1 spot open')));
  assert.ok(card.components.some(({ content }) => content?.includes(`**Ends** <t:${legacyEnd / 1000}:F>`)));

  const readOnly = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(readOnly.prepare('SELECT endsAt FROM sessions WHERE id = ?').get(session.id).endsAt, legacyEnd);
  } finally {
    readOnly.close();
  }
});

test('adds an optional end time to a database that had no end column', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'ready-check-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'sessions.sqlite');
  const first = new Sessions(path);
  const session = first.create(sessionDraft, target);
  first.close();

  const previous = new DatabaseSync(path);
  previous.exec('ALTER TABLE sessions DROP COLUMN endsAt');
  previous.close();

  const migrated = new Sessions(path);
  t.after(() => migrated.close());
  assert.equal(migrated.get(session.id, target).endsAt, null);
  assert.throws(() => migrated.create({ ...sessionDraft, endsAt: session.startsAt }, target), /CHECK constraint failed/);
});

test('migrates pending closures and keeps closed cards available for deletion across restarts', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'ready-check-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'sessions.sqlite');
  const settings = { ...target, locale: 'en', timeZone: 'UTC' };
  const first = new Sessions(path);
  first.saveGuildSettings(settings);
  const session = first.create(sessionDraft, target);
  first.trackSessionPost(session.id, '300', false);
  first.close();

  const previous = new DatabaseSync(path);
  previous.exec(`
    ALTER TABLE guild_settings DROP COLUMN autoDeleteMinutes;
    ALTER TABLE session_posts DROP COLUMN closed;
    ALTER TABLE session_posts RENAME TO pending_session_closures;
  `);
  previous.close();

  const migrated = new Sessions(path);
  assert.deepEqual(migrated.guildSettings(target.guildId), { ...settings, autoDeleteMinutes: 0 });
  assert.equal(migrated.nextSessionPostAction(), session.startsAt);
  migrated.finishSessionClosure(session.id);
  assert.equal(migrated.nextSessionPostAction(), null);
  migrated.saveGuildSettings({ ...settings, autoDeleteMinutes: 2 });
  migrated.close();

  const withReminderSettings = new DatabaseSync(path);
  withReminderSettings.exec(`
    ALTER TABLE guild_settings ADD COLUMN reminderMinutes INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE session_posts ADD COLUMN reminderCursor TEXT DEFAULT '';
    UPDATE guild_settings SET reminderMinutes = 15;
  `);
  withReminderSettings.close();

  const reopened = new Sessions(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.guildSettings(target.guildId), { ...settings, autoDeleteMinutes: 2 });
  const deleteAt = session.startsAt + 120_000;
  assert.equal(reopened.nextSessionPostAction(), deleteAt);
  assert.deepEqual(reopened.dueSessionPostActions(deleteAt - 1), []);
  assert.deepEqual(reopened.dueSessionPostActions(deleteAt), [
    { ...session, messageId: '300', showFallback: false, action: 'delete' },
  ]);
  reopened.saveGuildSettings({ ...settings, autoDeleteMinutes: 0 });
  assert.equal(reopened.nextSessionPostAction(), null);

  const upcoming = reopened.create(sessionDraft, target);
  reopened.trackSessionPost(upcoming.id, '301', false);
  assert.equal(reopened.nextSessionPostAction(), upcoming.startsAt);
});

test('German session cards translate the roster and buttons without changing their IDs', () => {
  const session = { ...sessionDraft, id: 42, heroUrl: 'https://cdn2.steamgriddb.com/hero/portal.png' };
  const people = [{ userId: session.organizerId, status: 'going' }];
  const card = sessionMessage(session, people, 'de', false, now).components[0].toJSON();
  assert.equal(card.components[0].items[0].description, 'Spielgrafik zu Portal 2');
  assert.match(card.components[1].content, /Organisiert von/);
  assert.ok(card.components.some(({ content }) => content?.includes('**1 / 2 zugesagt** · 1 freier Platz')));
  assert.ok(card.components.some(({ content }) => content?.startsWith('**✅ Zugesagt (1)**')));
  assert.deepEqual(card.components.at(-1).components.map(({ label, custom_id }) => [label, custom_id]), [
    ['Zusagen', 'session:42:going'], ['Komme später', 'session:42:late'],
    ['Vielleicht', 'session:42:maybe'], ['Abmelden', 'session:42:leave'],
  ]);
});
