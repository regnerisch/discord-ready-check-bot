import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import {
  ApplicationCommandType, ApplicationIntegrationType, ChannelType, Collection, DiscordAPIError, Events, InteractionContextType,
  MessageFlags, PermissionFlagsBits,
} from 'discord.js';
import { Bot } from '../dist/bot.js';
import { Sessions } from '../dist/sessions.js';

const legacyGuild = { guildId: '200', channelId: '201', timeZone: 'UTC', locale: 'de' };
const config = { applicationId: '100', token: 'test-token' };

test('registers global server commands and removes superseded commands only from the legacy server', async () => {
  const requests = [];
  const events = [];
  const client = {
    on(event) { events.push(event); },
    once() {},
    async login() {},
    rest: {
      setToken() { return this; },
      async post(path, { body }) {
        assert.equal(path, '/applications/100/commands');
        assert.deepEqual(body.contexts, [InteractionContextType.Guild]);
        assert.deepEqual(body.integration_types, [ApplicationIntegrationType.GuildInstall]);
        assert.ok(body.description_localizations.de);
        requests.push(body);
      },
      async get(path) {
        assert.equal(path, '/applications/100/guilds/200/commands');
        return [
          { id: '301', name: 'create', type: ApplicationCommandType.ChatInput },
          { id: '302', name: 'ready-up', type: ApplicationCommandType.ChatInput },
          { id: '303', name: 'create', type: ApplicationCommandType.Message },
          { id: '304', name: 'other', type: ApplicationCommandType.ChatInput },
        ];
      },
      async delete(path) { requests.push(path); },
    },
  };

  await new Bot(client, { ...config, legacyGuild }, {}).start();
  assert.deepEqual(events, [Events.InteractionCreate, Events.MessageCreate]);
  const [create, setup, ...deletions] = requests;
  assert.equal(create.name, 'create');
  assert.deepEqual(create.options, []);
  assert.equal(setup.name, 'setup');
  assert.equal(setup.default_member_permissions, String(PermissionFlagsBits.ManageGuild));
  assert.deepEqual(setup.options.map(({ name }) => name), ['channel', 'language', 'timezone']);
  assert.deepEqual(setup.options[0].channel_types, [ChannelType.GuildText]);
  assert.deepEqual(deletions, ['/applications/100/guilds/200/commands/301', '/applications/100/guilds/200/commands/302']);
});

test('setup checks permissions and isolates the settings and publication channels of two servers', async (t) => {
  const sessions = new Sessions(':memory:');
  t.after(() => sessions.close());
  const sent = [];
  const channels = new Map([
    ['201', '200'], ['211', '210'], ['212', '210'],
  ]);
  const bot = new Bot({
    channels: {
      async fetch(channelId) {
        if (channelId === '213') {
          throw new DiscordAPIError({ code: 50001, message: 'Missing Access' }, 50001, 403, 'GET', 'https://discord.invalid', {});
        }
        return {
          type: ChannelType.GuildText,
          guildId: channels.get(channelId),
          guild: { members: { me: {} } },
          permissionsFor: () => ({ has: (flags) => channelId !== '212' && !(channelId === '201' && flags === PermissionFlagsBits.AttachFiles) }),
          async send(payload) {
            sent.push({ channelId, payload });
            return { id: `30${sent.length}`, url: 'https://discord.com/channels/test/message' };
          },
        };
      },
    },
  }, config, sessions);

  async function slash(guildId, commandName, { canManage = true, channelId, language = null, timezone = null } = {}) {
    let response;
    await bot.handle({
      guildId,
      commandName,
      locale: 'en-US',
      isButton: () => false,
      isStringSelectMenu: () => false,
      isModalSubmit: () => false,
      isChatInputCommand: () => true,
      memberPermissions: { has: () => canManage },
      options: { getString: (name) => ({ language, timezone })[name], getChannel: () => ({ id: channelId }) },
      async deferReply() {},
      async reply(message) { response = message.content; },
      async editReply(message) { response = typeof message === 'string' ? message : message.content; },
    });
    return response;
  }

  assert.match(await slash('200', 'create'), /run `\/setup`/);
  assert.match(await slash('200', 'setup', { canManage: false, channelId: '201' }), /need the Manage Server/);
  assert.equal(sessions.guildSettings('200'), undefined);
  assert.match(await slash('200', 'setup', { channelId: '211' }), /text channel on this server/);
  assert.match(await slash('200', 'setup', { channelId: '201', timezone: 'unknown' }), /IANA time zone/);

  assert.match(await slash('200', 'setup', { channelId: '201' }), /ReadyCheck is set up/);
  assert.match(await slash('210', 'setup', { channelId: '212' }), /can’t post/);
  assert.match(await slash('210', 'setup', { channelId: '213' }), /can’t post/);
  assert.equal(sessions.guildSettings('210'), undefined);
  assert.match(await slash('210', 'setup', { channelId: '211', language: 'de', timezone: 'Europe/Berlin' }), /ReadyCheck ist eingerichtet/);
  const first = sessions.guildSettings('200');
  const second = sessions.guildSettings('210');
  assert.deepEqual(first, { guildId: '200', channelId: '201', locale: 'en', timeZone: 'UTC' });
  assert.deepEqual(second, { guildId: '210', channelId: '211', locale: 'de', timeZone: 'Europe/Berlin' });

  const draft = { gameId: null, gameName: 'Co-op', heroUrl: null, organizerId: '500', startsAt: Date.now() + 120000, playerLimit: 2 };
  assert.match((await bot.publishSession(draft, first)).content, /Session posted/);
  assert.match((await bot.publishSession(draft, second)).content, /Termin veröffentlicht/);
  assert.deepEqual(sent.map(({ channelId }) => channelId), ['201', '211']);
  assert.deepEqual(sent[0].payload.files, []);
  const artwork = sent[1].payload.files[0];
  assert.equal(sessions.nextSessionClosure(), draft.startsAt);
  assert.equal(artwork.name, 'session-artwork.png');
  assert.equal((await readFile(artwork.attachment)).subarray(1, 4).toString(), 'PNG');
  assert.equal(sent[1].payload.components[0].toJSON().components[0].items[0].media.url, `attachment://${artwork.name}`);
  assert.equal(sessions.changeAttendance(1, second, '501', 'going', Date.now()), 'missing');
  assert.equal(sessions.changeAttendance(1, { ...first, channelId: '211' }, '501', 'going', Date.now()), 'missing');
  assert.equal(sessions.changeAttendance(1, first, '501', 'going', Date.now()).session.guildId, '200');

  let edited;
  await bot.changeAttendance({
    user: { id: '501' },
    deferUpdate() {},
    message: {
      id: '302',
      attachments: new Collection([['300', { id: '300', name: artwork.name }]]),
      flags: { has: (flag) => flag === MessageFlags.IsComponentsV2 },
      async edit(payload) { edited = payload; },
    },
  }, 2, second, 'going', 'de');
  assert.equal(edited.components[0].toJSON().components[0].items[0].media.url, `attachment://${artwork.name}`);
  assert.deepEqual(edited.attachments, [{ id: '300' }]);
  assert.equal(edited.files, undefined);

  const older = sessions.create({ ...draft, startsAt: Date.now() - 1000 }, first);
  let reply;
  await bot.changeAttendance({
    user: { id: '501' },
    deferUpdate() {},
    async followUp(payload) { reply = payload; },
    message: {
      id: '303',
      attachments: new Collection(),
      flags: { has: () => false },
      async edit(payload) { edited = payload; },
    },
  }, older.id, first, 'going', 'en');
  assert.equal(reply.flags, MessageFlags.Ephemeral);
  assert.match(reply.content, /Attendance is closed/);
  assert.match(edited.components[0].toJSON().components[0].content, /Session started · Attendance closed/);
  assert.equal(edited.content, null);
  assert.deepEqual(sessions.attendance(older.id), [{ userId: draft.organizerId, status: 'going' }]);
});

test('refreshes overdue and upcoming posts after startup and retries failed edits', async (t) => {
  const now = Date.UTC(2027, 0, 1);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const sessions = new Sessions(':memory:');
  t.after(() => sessions.close());
  sessions.saveGuildSettings(legacyGuild);
  const draft = { gameId: null, gameName: 'Co-op', heroUrl: null, organizerId: '500', startsAt: now - 1000, playerLimit: 2 };
  const overdue = sessions.create(draft, legacyGuild);
  const upcoming = sessions.create({ ...draft, startsAt: now + 1000 }, legacyGuild);
  sessions.trackSessionPost(overdue.id, '300', true);
  sessions.trackSessionPost(upcoming.id, '301', false);

  const edits = [];
  let failUpcoming = true;
  const client = {
    on() {},
    once(event, ready) {
      assert.equal(event, Events.ClientReady);
      this.ready = ready;
    },
    async login() { this.ready({ user: { tag: 'ReadyCheck' } }); },
    rest: { setToken() { return this; }, async post() {} },
    channels: {
      async fetch() {
        return {
          type: ChannelType.GuildText,
          guildId: legacyGuild.guildId,
          messages: {
            async edit(id, message) {
              if (id === '301' && failUpcoming) {
                failUpcoming = false;
                throw new Error('Temporary edit failure');
              }
              edits.push({ id, message });
            },
          },
        };
      },
    },
  };
  await new Bot(client, config, sessions).start();

  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(edits.map(({ id }) => id), ['300']);
  assert.equal(sessions.nextSessionClosure(), upcoming.startsAt);
  const { message } = edits[0];
  const { accent_color, components } = message.components[0].toJSON();
  assert.equal(accent_color, 0x80848e);
  assert.equal(components[0].items[0].media.url, 'attachment://session-artwork.png');
  assert.equal(message.attachments, undefined);
  assert.match(components[1].content, /Termin gestartet · Anmeldung geschlossen/);
  assert.ok(components.every(({ content }) => !content?.includes('freier Platz')));
  assert.ok(components.at(-1).components.every(({ disabled }) => disabled));

  t.mock.timers.tick(999);
  await setImmediate();
  assert.equal(failUpcoming, false);
  assert.equal(sessions.nextSessionClosure(), upcoming.startsAt);

  t.mock.timers.tick(30_000);
  await setImmediate();
  assert.deepEqual(edits.map(({ id }) => id), ['300', '301']);
  assert.equal(sessions.nextSessionClosure(), null);
});
