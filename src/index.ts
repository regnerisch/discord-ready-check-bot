import { Client, Events, GatewayIntentBits, Partials } from 'discord.js';
import { Bot, logError } from './bot.js';
import { readConfig } from './config.js';
import { Sessions } from './sessions.js';
import { SteamGridDb } from './steam-grid-db.js';

async function main(): Promise<void> {
  let config: ReturnType<typeof readConfig>;
  try {
    config = readConfig();
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Invalid configuration.');
    process.exitCode = 1;
    return;
  }

  let sessions: Sessions;
  try {
    sessions = new Sessions(config.databasePath, config.legacyGuild);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Could not open the session database.');
    process.exitCode = 1;
    return;
  }
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.DirectMessages],
    partials: [Partials.Channel],
  });
  client.on(Events.Error, (error) => logError('Discord client error.', error));
  const games = config.steamGridDbKey ? new SteamGridDb(config.steamGridDbKey) : undefined;
  if (!games) console.log('STEAMGRIDDB_API_KEY is unset. Game names will be entered manually.');

  try {
    await new Bot(client, config, sessions, games).start();
  } catch (error) {
    await client.destroy();
    sessions.close();
    throw error;
  }
}

main().catch((error: unknown) => {
  logError('Bot startup failed.', error);
  process.exitCode = 1;
});
