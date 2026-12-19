import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApplicationCommandType, Events } from 'discord.js';
import { Bot } from '../dist/bot.js';

test('registers create and replaces the old slash commands', async (t) => {
  const config = { applicationId: '100', guildId: '200', timeZone: 'UTC', locale: 'en', token: 'test-token' };
  const route = '/applications/100/guilds/200/commands';
  const legacy = { id: '300', name: 'game-session', type: ApplicationCommandType.ChatInput };
  const readyUp = { id: '400', name: 'ready-up', type: ApplicationCommandType.ChatInput };
  const start = { id: '500', name: 'start', type: ApplicationCommandType.ChatInput };
  const current = { id: '600', name: 'create', type: ApplicationCommandType.ChatInput };
  const contextMenu = { ...readyUp, id: '700', type: ApplicationCommandType.Message };

  for (const scenario of [
    { name: 'fresh install', entries: [contextMenu], expected: [['post', route, 'create']] },
    { name: 'German locale', locale: 'de', entries: [current], expected: [['post', route, 'create']] },
    {
      name: 'rename ready-up and retire start', entries: [start, contextMenu, readyUp],
      expected: [['patch', `${route}/400`, 'create'], ['delete', `${route}/500`]],
    },
    {
      name: 'retire all former commands when create already exists', entries: [legacy, current, start, readyUp],
      expected: [['post', route, 'create'], ['delete', `${route}/400`], ['delete', `${route}/500`], ['delete', `${route}/300`]],
    },
  ]) {
    await t.test(scenario.name, async () => {
      const requests = [];
      const events = [];
      const locale = scenario.locale ?? 'en';
      const description = locale === 'de' ? 'Starte die geführte Erstellung eines Spieltermins' : 'Start the guided setup for a game session';
      const client = {
        on(event) { events.push(event); },
        once() {},
        async login() {},
        rest: {
          setToken() { return this; },
          async get(path) {
            assert.equal(path, route);
            return scenario.entries;
          },
          async post(path, { body }) {
            assert.deepEqual(body.options, []);
            assert.equal(body.description, description);
            requests.push(['post', path, body.name]);
          },
          async patch(path, { body }) {
            assert.deepEqual(body.options, []);
            assert.equal(body.description, description);
            requests.push(['patch', path, body.name]);
          },
          async delete(path) { requests.push(['delete', path]); },
        },
      };
      await new Bot(client, { ...config, locale }, {}).start();
      assert.deepEqual(events, [Events.InteractionCreate, Events.MessageCreate]);
      assert.deepEqual(requests, scenario.expected);
    });
  }
});
