import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChannelType, ComponentType, MessageFlags } from 'discord.js';
import { SessionWizard } from '../dist/session-wizard.js';
import { Sessions } from '../dist/sessions.js';

const user = { id: '100000000000000001' };
const target = { guildId: '100000000000000002', channelId: '100000000000000003', guildName: 'Test server', timeZone: 'UTC', locale: 'en' };

function component(message, suffix) {
  return message.components.map((entry) => entry.toJSON()).filter(({ type }) => type === ComponentType.ActionRow)
    .flatMap((row) => row.components).find((entry) => entry.custom_id.endsWith(suffix));
}

function content(message) {
  const prompt = message.components.map((entry) => entry.toJSON()).reverse()
    .find(({ type }) => type === ComponentType.TextDisplay || type === ComponentType.Container);
  return prompt.type === ComponentType.Container ? prompt.components[0].content : prompt.content;
}

function prompt(id, edits) {
  return {
    id,
    url: `https://discord.com/channels/@me/2/${id}`,
    async edit(payload) { edits?.set(id, payload); },
  };
}

function action(wizard, origin, suffix, type, input, messageId = 'setup', nextId = 'next', edits) {
  const customId = typeof origin === 'string' ? origin : component(origin, suffix).custom_id;
  let response;
  return wizard.handle({
    user: { ...user, async send(message) { response = message; return prompt(nextId, edits); } },
    customId,
    message: { id: messageId },
    isButton: () => type === 'button',
    isStringSelectMenu: () => type === 'select',
    isModalSubmit: () => type === 'modal',
    values: type === 'select' ? [input] : [],
    fields: { fields: new Map(Object.entries(input ?? {})), getTextInputValue: (name) => input[name] },
    deferUpdate() {},
    update(message) { response = message; },
    showModal(modal) { response = modal.toJSON(); },
    editReply(message) { response = message; },
    reply(message) { response = message; },
  }).then(() => response);
}

async function typed(wizard, text, nextId, channelType = ChannelType.DM, edits) {
  let response;
  await wizard.handleMessage({
    author: user,
    channel: { type: channelType },
    content: text,
    async reply(payload) {
      response = payload;
      return prompt(nextId, edits);
    },
  });
  return response;
}

test('plain DM answers advance the setup and publish only after confirmation', async () => {
  const attempts = [];
  const edits = new Map();
  const searches = [];
  const heroUrl = 'https://cdn2.steamgriddb.com/hero/portal.png';
  const wizard = new SessionWizard(async (draft) => {
    attempts.push(draft);
    return attempts.length === 1
      ? { published: false, content: 'Channel access denied.' }
      : { published: true, content: 'Session posted.' };
  }, {
    async search(term) {
      searches.push(term);
      return [{ id: 20, name: 'Portal' }, { id: 25, name: 'Portal 2' }];
    },
    async hero(id) {
      assert.equal(id, 25);
      return heroUrl;
    },
  });

  let dm;
  await wizard.start({
    user: { ...user, async send(message) { dm = message; return prompt('setup', edits); } },
    deferReply(options) { assert.equal(options.flags, MessageFlags.Ephemeral); },
    editReply(reply) { assert.match(reply.content, /Continue in/); },
  }, target);

  assert.match(content(dm), /Search for a game or enter a custom title/);
  assert.equal(await typed(wizard, 'Portal', 'public', ChannelType.GuildText), undefined);
  assert.match((await typed(wizard, 'Portal', 'unprompted', ChannelType.DM, edits)).content, /Use \*\*Search games\*\*/);
  const search = await action(wizard, dm, ':search', 'button', null, 'setup', 'search', edits);
  assert.match(content(search), /Type its name here/);
  assert.equal(component(search, ':search'), undefined);
  assert.deepEqual(searches, []);
  const found = await typed(wizard, 'Portal', 'results', ChannelType.DM, edits);
  assert.deepEqual(searches, ['Portal']);
  assert.match(content(found), /Choose a game from the search results/);
  assert.match(content(edits.get('search')), /\*\*Current:\*\* Portal/);
  assert.equal(edits.get('setup').components.length, 1);
  assert.deepEqual(component(found, ':game').options.map(({ label, value }) => ({ label, value })), [
    { label: 'Portal', value: '20' },
    { label: 'Portal 2', value: '25' },
  ]);

  const stale = await action(wizard, dm, ':cancel', 'button');
  assert.match(stale.content, /latest message/);
  const chooseLimit = await action(wizard, found, ':game', 'select', '25', 'results', 'limit', edits);
  assert.match(content(chooseLimit), /participant limit/);
  assert.equal(component(chooseLimit, ':limit'), undefined);
  assert.match(content(edits.get('results')), /\*\*Current:\*\* Portal 2/);
  const back = await action(wizard, chooseLimit, ':back', 'button', null, 'limit', 'game-again', edits);
  assert.match(content(back), /\*\*Current:\*\* Portal 2/);
  assert.ok(component(back, ':game'));
  assert.ok(component(back, ':back'));
  await action(wizard, back, ':game', 'select', '25', 'game-again');
  for (const invalidLimit of ['1', '-2', '2.5', 'unlimited', '9007199254740992']) {
    const invalid = await typed(wizard, invalidLimit, `invalid-limit-${invalidLimit}`);
    assert.match(content(invalid), /Enter 0 for unlimited participants/);
    assert.match(content(invalid), /Enter the participant limit/);
  }
  const unlimitedTime = await typed(wizard, '0', 'unlimited-time');
  assert.match(content(unlimitedTime), /Enter the start date and time/);
  const unlimitedBack = await action(wizard, unlimitedTime, ':back', 'button', null, 'unlimited-time', 'limit-again');
  assert.match(content(unlimitedBack), /\*\*Current:\*\* 0/);
  const chooseTime = await typed(wizard, '2', 'time');
  assert.match(content(chooseTime), /start/);
  assert.match(content(chooseTime), /Time zone: \*\*UTC\*\*/);
  const invalid = await typed(wizard, 'invalid', 'invalid-time');
  assert.match(content(invalid), /existing date and time/);

  const startsAt = Math.ceil((Date.now() + 86400000) / 60000) * 60000;
  const start = new Date(startsAt).toISOString().slice(0, 16).replace('T', ' ');
  const review = await typed(wizard, start, 'review');
  const card = review.components[0].toJSON();
  assert.equal(card.type, ComponentType.Container);
  assert.equal(card.components[0].items[0].media.url, heroUrl);
  assert.match(card.components[1].content, /^# Portal 2\n/);
  assert.ok(card.components.some(({ content }) => content?.includes('**✅ Going (1)**')));
  assert.equal(attempts.length, 0);
  const retry = await action(wizard, review, ':publish', 'button', null, 'review');
  assert.match(content(retry), /Channel access denied/);
  const posted = await action(wizard, retry, ':publish', 'button', null, 'review');
  assert.equal(content(posted), 'Session posted.');
  assert.equal(posted.components.length, 1);
  assert.deepEqual(attempts[1], {
    gameId: '25', gameName: 'Portal 2', heroUrl, playerLimit: 2, organizerId: user.id, startsAt, endsAt: null,
  });
  const replay = await action(wizard, review, ':publish', 'button', null, 'review');
  assert.match(replay.content, /no longer active/);
  assert.equal(attempts.length, 2);
});

test('the number of SteamGridDB results determines whether a choice is needed', async () => {
  const edits = new Map();
  const artworkRequests = [];
  const wizard = new SessionWizard(async () => assert.fail('No session should be published'), {
    async search(query) {
      if (query === 'Portal sequel') return [{ id: 25, name: 'Portal 2' }];
      if (query === 'PORTAL 2') return [{ id: 1, name: 'Portal 2 Demo' }, { id: 25, name: 'Portal 2' }];
      if (query === 'No match') return [];
      return [{ id: 50, name: 'Doom', release_date: 755481600 }, { id: 51, name: 'DOOM', release_date: 1463112000 }];
    },
    async hero(id) {
      artworkRequests.push(id);
      return null;
    },
  });
  let initial;
  await wizard.start({
    user: { ...user, async send(message) { initial = message; return prompt('setup', edits); } },
    deferReply() {},
    editReply() {},
  }, target);

  await action(wizard, initial, ':search', 'button');
  const missing = await typed(wizard, 'No match', 'missing', ChannelType.DM, edits);
  assert.match(content(missing), /No games found/);
  assert.equal(component(missing, ':game'), undefined);

  const multiple = await typed(wizard, 'PORTAL 2', 'multiple', ChannelType.DM, edits);
  assert.deepEqual(component(multiple, ':game').options.map(({ label }) => label), ['Portal 2 Demo', 'Portal 2']);
  assert.deepEqual(artworkRequests, []);

  const single = await typed(wizard, 'Portal sequel', 'single', ChannelType.DM, edits);
  assert.match(content(single), /Session: \*\*Portal 2\*\*/);
  assert.equal(component(single, ':game'), undefined);
  assert.match(content(edits.get('multiple')), /\*\*Current:\*\* Portal 2/);
  assert.deepEqual(artworkRequests, [25]);

  const back = await action(wizard, single, ':back', 'button', null, 'single', 'search-again', edits);
  assert.match(content(back), /Choose a game from the search results/);
  const ambiguous = await typed(wizard, 'Doom', 'ambiguous');
  assert.match(content(ambiguous), /Choose a game from the search results/);
  assert.deepEqual(component(ambiguous, ':game').options.map(({ value, description }) => ({ value, description })), [
    { value: '50', description: 'Released in 1993' },
    { value: '51', description: 'Released in 2016' },
  ]);
  assert.deepEqual(artworkRequests, [25]);
});

test('search results beyond the Discord dropdown limit remain selectable', async () => {
  const games = Array.from({ length: 27 }, (_, index) => ({ id: index + 1, name: `Game ${index + 1}` }));
  const wizard = new SessionWizard(async () => assert.fail('No session should be published'), {
    async search() { return games; },
    async hero(id) { assert.equal(id, 27); return null; },
  });
  let initial;
  await wizard.start({ user: { ...user, async send(message) { initial = message; return prompt('setup'); } }, deferReply() {}, editReply() {} }, target);

  await action(wizard, initial, ':search', 'button');
  const firstPage = await typed(wizard, 'Game', 'results');
  assert.equal(component(firstPage, ':game').options.length, 25);
  const lastPage = await action(wizard, firstPage, ':next-games', 'button', null, 'results');
  assert.deepEqual(component(lastPage, ':game').options.map(({ label }) => label), ['Game 26', 'Game 27']);
  const back = await action(wizard, lastPage, ':previous-games', 'button', null, 'results');
  assert.equal(component(back, ':game').options[0].label, 'Game 1');
  const next = await action(wizard, back, ':next-games', 'button', null, 'results');
  const selected = await action(wizard, next, ':game', 'select', '27', 'results');
  assert.match(content(selected), /Session: \*\*Game 27\*\*/);
});

test('a custom title can be published without a game lookup and previews the fallback artwork', async (t) => {
  for (const [dm, gamesEnabled] of [[true, false], [true, true], [false, true], [false, false]]) {
    await t.test(`${dm ? 'DM' : 'private form'}, SteamGridDB ${gamesEnabled ? 'enabled' : 'disabled'}`, async (scenario) => {
      const sessions = new Sessions(':memory:');
      scenario.after(() => sessions.close());
      let published;
      const wizard = new SessionWizard(async (draft) => {
        published = sessions.create(draft, target);
        return { published: true, content: 'Session posted.' };
      }, gamesEnabled ? {
        async search() { assert.fail('A custom title should not trigger a search'); },
        async hero() { assert.fail('A custom title should not request game artwork'); },
      } : undefined);

      let initial;
      await wizard.start({
        user: {
          ...user,
          async send(message) {
            if (!dm) throw new Error('Cannot send messages to this user');
            initial = message;
            return prompt('setup');
          },
        },
        deferReply() {},
        editReply(message) {
          if (!dm) initial = message;
          return { id: 'setup' };
        },
      }, target);
      assert.equal(!!component(initial, ':search'), gamesEnabled);
      assert.equal(component(initial, ':custom-title').label, 'Enter custom title');

      const gameName = 'Friday Co-op';
      let limit;
      if (dm) {
        if (gamesEnabled) {
          const title = await action(wizard, initial, ':custom-title', 'button', null, 'setup', 'title');
          assert.match(content(title), /Reply with the title/);
          const source = await action(wizard, title, ':back', 'button', null, 'title', 'source');
          assert.ok(component(source, ':search'));
          await action(wizard, source, ':custom-title', 'button', null, 'source', 'title-again');
        }
        limit = await typed(wizard, gameName, 'limit');
      } else {
        const nameForm = await action(wizard, initial, ':custom-title', 'button');
        const empty = await action(wizard, nameForm.custom_id, null, 'modal', { title: '  ' });
        assert.match(content(empty), /Enter a session title\./);
        limit = await action(wizard, nameForm.custom_id, null, 'modal', { title: gameName });
      }
      assert.match(content(limit), /Session: \*\*Friday Co-op\*\*/);
      let review;
      if (dm) {
        const time = await typed(wizard, '2', 'time');
        const timeForm = await action(wizard, time, ':time', 'button', null, 'time');
        review = await action(wizard, timeForm.custom_id, null, 'modal', { start: 'tomorrow 20:00', end: '22:00' }, 'time', 'review');
      } else {
        const limitForm = await action(wizard, limit, ':limit', 'button');
        const time = await action(wizard, limitForm.custom_id, null, 'modal', { players: '2' });
        const timeForm = await action(wizard, time, ':time', 'button');
        review = await action(wizard, timeForm.custom_id, null, 'modal', { start: 'tomorrow 20:00', end: '22:00' });
      }

      const card = review.components[0].toJSON();
      assert.equal(card.components[0].items[0].media.url, 'attachment://session-artwork.png');
      assert.equal(review.files[0].name, 'session-artwork.png');
      assert.match(card.components[1].content, /^# Friday Co-op\n/);
      await action(wizard, review, ':publish', 'button', null, dm ? 'review' : 'setup');
      const stored = sessions.get(published.id, target);
      assert.equal(stored.gameName, gameName);
      assert.equal(stored.gameId, null);
      assert.equal(stored.heroUrl, null);
      assert.equal(stored.endsAt, stored.startsAt + 2 * 3600000);
    });
  }
});

test('switching servers keeps DM answers and the published session tied to the most recent draft', async () => {
  const published = [];
  const wizard = new SessionWizard(async (draft, destination) => {
    published.push({ draft, destination });
    return { content: 'Spieltermin veröffentlicht.', published: true };
  });
  const other = { ...target, guildId: '100000000000000004', channelId: '100000000000000005', guildName: 'Second server', locale: 'de', timeZone: 'Europe/Berlin' };
  async function start(settings, messageId) {
    let payload;
    await wizard.start({
      user: { ...user, async send(message) { payload = message; return prompt(messageId); } },
      deferReply() {},
      editReply() {},
    }, settings);
    return payload;
  }

  const first = await start(target, 'first');
  const second = await start(other, 'second');
  assert.match(content(first), /Test server/);
  assert.match(content(second), /Second server/);
  assert.match((await action(wizard, first, ':cancel', 'button', null, 'first')).content, /no longer active/);
  let response;
  await wizard.handleMessage({
    author: user, channel: { type: ChannelType.DM }, content: 'Wrong server', reference: { messageId: 'first' },
    async reply(message) { response = message.content; },
  });
  assert.match(response, /neuesten Nachricht/);

  await typed(wizard, 'Co-op', 'limit');
  await typed(wizard, '2', 'time');
  const review = await typed(wizard, '2090-01-02 20:00', 'review');
  assert.match(content(review), /Second server/);
  const addEnd = await action(wizard, review, ':edit-end', 'button', null, 'review');
  const updated = await action(wizard, addEnd.custom_id, null, 'modal', { end: '22:00' }, 'review', 'with-end');
  await action(wizard, updated, ':publish', 'button', null, 'with-end');
  assert.equal(published.length, 1);
  assert.equal(published[0].destination.guildId, other.guildId);
  assert.equal(published[0].destination.channelId, other.channelId);
  assert.equal(published[0].draft.startsAt, Date.UTC(2090, 0, 2, 19));
  assert.equal(published[0].draft.endsAt, Date.UTC(2090, 0, 2, 21));
});

test('German mode uses German menus, forms, validation, and preview when DMs are blocked', async () => {
  const wizard = new SessionWizard(async () => assert.fail('No session should be published'), {
    async search() { return [{ id: 25, name: 'Portal 2' }]; },
    async hero() { return null; },
  });
  let reply;
  await wizard.start({
    user: { ...user, async send() { throw new Error('Cannot send messages to this user'); } },
    deferReply(options) { assert.equal(options.flags, MessageFlags.Ephemeral); },
    editReply(message) { reply = message; return { id: 'setup' }; },
  }, { ...target, locale: 'de' });
  assert.equal(await typed(wizard, 'Portal', 'public', ChannelType.DM), undefined);
  assert.match(content(reply), /Suche ein Spiel oder gib einen freien Titel ein/);
  assert.equal(component(reply, ':search').label, 'Spiel suchen');
  const search = await action(wizard, reply, ':search', 'button');
  assert.equal(search.components[0].component.custom_id, 'query');
  assert.equal(search.components[0].label, 'Spielname');
  const limit = await action(wizard, search.custom_id, null, 'modal', { query: 'Portal 2' });
  assert.match(content(limit), /Termin: \*\*Portal 2\*\*/);
  const limitModal = await action(wizard, limit, ':limit', 'button');
  const invalid = await action(wizard, limitModal.custom_id, null, 'modal', { players: '1' });
  assert.match(content(invalid), /Gib 0 für unbegrenzt/);
  const time = await action(wizard, limitModal.custom_id, null, 'modal', { players: '0' });
  assert.match(content(time), /morgen um 20 Uhr.*\nZeitzone: \*\*UTC\*\*/);
  const timeModal = await action(wizard, time, ':time', 'button');
  assert.deepEqual(timeModal.components.map(({ component }) => [component.custom_id, component.required]), [
    ['start', true], ['end', false],
  ]);
  assert.match(timeModal.components[0].component.placeholder, /morgen um 20 Uhr/);
  const start = '2090-01-02 20:00';
  const review = await action(wizard, timeModal.custom_id, null, 'modal', { start });
  assert.equal(component(review, ':time'), undefined);
  assert.equal(component(review, ':edit-start').label, 'Startzeit ändern');
  assert.equal(component(review, ':edit-end').label, 'Endzeit hinzufügen');
  const addEnd = await action(wizard, review, ':edit-end', 'button');
  assert.deepEqual(addEnd.components.map(({ component }) => [component.custom_id, component.value]), [['end', undefined]]);
  const invalidEnd = await action(wizard, addEnd.custom_id, null, 'modal', { end: '19:00' });
  assert.match(content(invalidEnd), /Die Endzeit muss nach der Startzeit liegen/);
  const withEnd = await action(wizard, addEnd.custom_id, null, 'modal', { end: '22:00' });
  const card = withEnd.components[0].toJSON();
  assert.equal(card.components[0].type, ComponentType.TextDisplay);
  assert.deepEqual(withEnd.files, []);
  assert.ok(card.components.some(({ content }) => content?.includes('**1 zugesagt** · Unbegrenzt viele Plätze')));
  assert.ok(card.components.some(({ content }) => content?.includes(`**Ende** <t:${Date.UTC(2090, 0, 2, 22) / 1000}:F>`)));
  assert.equal(component(withEnd, ':publish').label, 'Termin veröffentlichen');
  assert.equal(component(withEnd, ':edit-end').label, 'Endzeit ändern');
  const editStart = await action(wizard, withEnd, ':edit-start', 'button');
  assert.deepEqual(editStart.components.map(({ component }) => [component.custom_id, component.value]), [['start', start]]);
  const invalidStart = await action(wizard, editStart.custom_id, null, 'modal', { start: '2090-01-02 23:00' });
  assert.match(content(invalidStart), /Die Endzeit muss nach der Startzeit liegen/);
  const movedStart = await action(wizard, editStart.custom_id, null, 'modal', { start: '2090-01-02 21:00' });
  const editEnd = await action(wizard, movedStart, ':edit-end', 'button');
  assert.deepEqual(editEnd.components.map(({ component }) => [component.custom_id, component.value]), [['end', '2090-01-02 22:00']]);
  const withoutEnd = await action(wizard, editEnd.custom_id, null, 'modal', { end: '' });
  assert.ok(withoutEnd.components[0].toJSON().components.every(({ content }) => !content?.includes('**Ende**')));
  assert.ok(withoutEnd.components[0].toJSON().components.some(({ content }) =>
    content?.includes(`**Beginn** <t:${Date.UTC(2090, 0, 2, 21) / 1000}:F>`)));
  assert.equal(component(withoutEnd, ':edit-end').label, 'Endzeit hinzufügen');
  const cancelled = await action(wizard, withoutEnd, ':cancel', 'button');
  assert.equal(content(cancelled), 'Die Terminerstellung wurde abgebrochen.');
  assert.equal(cancelled.components.length, 1);
});
