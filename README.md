# ReadyCheck

ReadyCheck schedules game sessions and community events on Discord. Each server has its own session channel, language, and time zone. Members can respond with **Going**, **Running late**, **Maybe**, or **Leave**.

## Install the hosted bot

1. [Add ReadyCheck to your server](https://discord.com/oauth2/authorize?client_id=1583772159757516892). You need **Manage Server** to add and configure it.
2. Run `/setup` and choose a text channel. Optionally select a language and an IANA time zone. New servers default to English and UTC. In private channels, grant the bot **View Channel**, **Send Messages**, and **Embed Links**.
3. Use `/create` to start scheduling. The bot shows the server and target channel in the setup and preview.

Run `/setup` again to change the server settings. Sessions already posted keep their original channel. Each member can have one active draft at a time across servers.

Set `auto-delete-minutes` in `/setup` to automatically remove session cards from Discord. The delay starts at the session end time, or at the start time if no end time is set. The default is `0` (disabled). Omitting the option keeps the current value. Changes also apply to existing cards whose message IDs are still tracked by the bot.

## Configure your own Discord application

1. Install Docker with Docker Compose and copy `.env.example` to `.env` in your deployment directory.
2. In the [Discord Developer Portal](https://discord.com/developers/applications), create an application. Copy its Application ID from **General Information** to `DISCORD_APPLICATION_ID`. Open **Bot**, generate a token, and set `DISCORD_TOKEN` in `.env`.
3. Use the application's **Installation** settings to install it on your server with the `bot` and `applications.commands` scopes. Grant the bot **View Channel**, **Send Messages**, and **Embed Links** in the session channel. The bot uses no privileged intents.
4. For game search and artwork, create a [SteamGridDB API key](https://www.steamgriddb.com/profile/preferences/api) and set `STEAMGRIDDB_API_KEY` in `.env`. Custom titles work with or without the key.

Keep `.env` local. It contains the bot token and API key and is excluded from Git and the Docker build context.

## Run a published image

Put `compose.self-host.yaml` alongside your `.env`. Compose defaults to `ghcr.io/regnerisch/discord-ready-check-bot:latest`. Set `READY_CHECK_VERSION` to a published tag such as `v0.2.1` to pin a specific version. Then run:

```sh
docker compose -f compose.self-host.yaml pull
docker compose -f compose.self-host.yaml up -d
docker compose -f compose.self-host.yaml logs -f bot
```

Use your own Discord application for each installation. The bot connects to Discord over an outbound connection, so the Compose file exposes no ports. To update, run `pull` and `up -d` again. If you pinned a version, change `READY_CHECK_VERSION` in `.env` first. Keep the named `bot-data` volume to retain sessions and responses.

To store SQLite in a directory on the host, replace `bot-data:/app/data` in the service's volume list with `./data:/app/data`. On startup, the image grants its `node` user access to the data directory and any existing SQLite files when needed, then runs the bot as `node`. Use a writable directory dedicated to ReadyCheck.

On the first upgrade from the single-server version, keep `DISCORD_GUILD_ID` and `DISCORD_CHANNEL_ID` in `.env` so the bot can assign existing sessions and import the server settings. After startup, manage the settings with `/setup`.

## Build from source

From the project directory, run `docker compose up -d --build`. Use `docker compose logs -f bot` to follow startup.

After the `Ready as` message, use `/setup` on your server and then `/create` to schedule a session.

If Discord reports **Missing Access** (`50001`), verify the text channel selected with `/setup`. Open that channel's **Edit Channel → Permissions**, add the ReadyCheck bot or its role, and allow **View Channel**, **Send Messages**, and **Embed Links**. Permission changes take effect without restarting the bot.

## Schedule a session

1. Run `/create` on the configured server. Continue in the bot's direct message. If Discord blocks direct messages, the setup opens in a private response in the channel where you ran the command.
2. Choose **Search games** to use a SteamGridDB game as the title, or **Enter custom title** for a session without a linked game. In DMs, reply to the bot with the game name or title. In the private server response, fill in the form. A single search result is selected automatically. If there are multiple results, choose a game from the menu. Use **More results** if there are more than 25. Without SteamGridDB, you can also type a title directly in the DM. Then reply with `0` for unlimited participants or a whole number of at least `2` for a limit. In the private server response, use **Set participant limit**.
3. Use **Set times** to enter a start and an optional end, or reply with just the start in the DM. Try `tomorrow 20:00`, `Friday at 8pm`, or `YYYY-MM-DD HH:mm`. For an end on the start date, you can enter just the time, such as `22:00`. To end after midnight, include the next day's date. The input uses the server's configured time zone. Discord displays posted times in each viewer's local time zone.
4. In the preview, use **Edit start time**, **Add end time**, or **Edit end time** to adjust the schedule. Clear the end field to remove it. Click **Publish session** to post. The organizer is added as **Going** and takes one spot. Drafts expire after 15 minutes or when the bot restarts.

In DMs, each step gets its own card. Completed cards show the accepted answer. Use **Back** to revise the previous step.

Custom-title sessions show a calendar illustration in the preview. To show it on published sessions, grant ReadyCheck **Attach Files** in the session channel.

Use `/setup` to switch the server's bot messages and date input between English and German. German mode also accepts English date phrases.

**Going** and **Running late** each reserve a spot. **Maybe** appears on the session without reserving a spot. **Leave** removes the member's response. Members can change their response until the start time.

The `bot-data` Docker volume stores sessions and responses. Recreating the container preserves that volume. `docker compose down -v` deletes it and its session data.

## Add a translation

1. Copy `locales/en.json` to a JSON file named after the new language code. Translate the values and keep the keys and ICU placeholder names such as `{game}` and `{count}`. The file can define plural forms for its language.
2. Import and register the translation in `src/i18n.ts`. The registry checks required keys against the English file. Add aliases and a Chrono date parser in the same entry when available. English date input and `YYYY-MM-DD HH:mm` are available in every locale.
3. Run `npm test`, rebuild with `docker compose up -d --build bot`, and choose the new language with `/setup`.

## Publish an image

Run `npm ci` and `npm test` locally before pushing a version tag from a commit containing the workflow. GitHub Actions publishes a multi-platform image for `linux/amd64` and `linux/arm64` to `ghcr.io/regnerisch/discord-ready-check-bot` with both the version tag and `latest`.

```sh
git tag v0.2.1
git push origin v0.2.1
```

After the first successful push, open the package on GitHub and set its visibility to **Public** to allow anonymous pulls. Share the version tag, `compose.self-host.yaml`, and `.env.example` with self-hosters.

## Local checks

With Node.js 24 installed, run `npm ci` and `npm test`. Run `docker compose config --quiet` to validate the Compose configuration.
