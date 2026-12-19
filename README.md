# Ready Check

Ready Check schedules game sessions on one Discord server. It posts sessions in a dedicated text channel where members can respond with **Going**, **Running late**, **Maybe**, or **Leave**.

## Configuration

1. Install Docker with Docker Compose and copy `.env.example` to `.env` in your deployment directory.
2. In the [Discord Developer Portal](https://discord.com/developers/applications), create an application. Copy its Application ID from **General Information** to `DISCORD_APPLICATION_ID`. Open **Bot**, generate a token, and set `DISCORD_TOKEN` in `.env`.
3. Use the application's **Installation** settings to install it on your server with the `bot` and `applications.commands` scopes. Grant the bot **View Channel**, **Send Messages**, and **Embed Links** in the session channel. The bot uses no privileged intents.
4. In Discord settings, enable **Advanced → Developer Mode**. Right-click the server and the session text channel to copy their IDs. Set `DISCORD_GUILD_ID` and `DISCORD_CHANNEL_ID` in `.env`.
5. For game search and artwork, create a [SteamGridDB API key](https://www.steamgriddb.com/profile/preferences/api) and set `STEAMGRIDDB_API_KEY` in `.env`. Leave it empty to use manually entered game names.

Keep `.env` local. It contains the bot token and API key and is excluded from Git and the Docker build context.

## Run a published image

Put `compose.self-host.yaml` alongside your `.env`. Compose defaults to `ghcr.io/regnerisch/discord-ready-check-bot:latest`. Set `READY_CHECK_VERSION` to a published tag such as `v0.1.0` to pin a specific version. Then run:

```sh
docker compose -f compose.self-host.yaml pull
docker compose -f compose.self-host.yaml up -d
docker compose -f compose.self-host.yaml logs -f bot
```

Use your own Discord application for each installation. The bot connects to Discord over an outbound connection, so the Compose file exposes no ports. To update, run `pull` and `up -d` again. If you pinned a version, change `READY_CHECK_VERSION` in `.env` first. Keep the named `bot-data` volume to retain sessions and responses.

## Build from source

From the project directory, run `docker compose up -d --build`. Use `docker compose logs -f bot` to follow startup.

After the `Ready as` message, `/create` opens the session setup on the configured server.

If Discord reports **Missing Access** (`50001`), verify that `DISCORD_CHANNEL_ID` points to the intended text channel. Open that channel's **Edit Channel → Permissions**, add the Ready Check bot or its role, and allow **View Channel**, **Send Messages**, and **Embed Links**. Permission changes take effect without restarting the bot.

## Schedule a session

1. Run `/create` on the configured server. Continue in the bot's direct message. If Discord blocks direct messages, the setup opens in a private response in the channel where you ran the command.
2. In the DM, type the game's title. With SteamGridDB, a unique exact match is selected automatically and other matches appear in a menu. With manual entry, the name you type becomes the session title. Reply with `0` for unlimited players or a whole number of at least `2` for a limit. In the private server response, use **Search games** or **Enter game name**, then **Set player limit**.
3. Enter the start when prompted in the DM, or use **Set time** in the private server response. Try `tomorrow 20:00`, `Friday at 8pm`, or `YYYY-MM-DD HH:mm`. The bot interprets input in UTC by default. Set `TIME_ZONE` to an IANA name such as `America/New_York` to change the input time zone. Discord displays posted times in each viewer's local time zone.
4. Review the preview and click **Publish session**. The organizer is added as **Going** and takes one spot. Drafts expire after 15 minutes or when the bot restarts.

In DMs, each step gets its own card. Completed cards show the accepted answer. Use **Back** to revise the previous step.

`LOCALE=en` is the default. Set `LOCALE=de` in `.env` for German setup prompts, command descriptions, session cards, and feedback. German mode accepts English and German date phrases such as `morgen um 20 Uhr` and `Freitag um 20 Uhr`. `TIME_ZONE` determines the time zone independently. Rerun `up -d` with the Compose file used for your installation to apply changes.

**Going** and **Running late** each reserve a spot. **Maybe** appears on the session without reserving a spot. **Leave** removes the member's response. Members can change their response until the start time.

The `bot-data` Docker volume stores sessions and responses. Recreating the container preserves that volume. `docker compose down -v` deletes it and its session data.

## Add a translation

1. Copy `locales/en.json` to a JSON file named after the new language code. Translate the values and keep the keys and ICU placeholder names such as `{game}` and `{count}`. The file can define plural forms for its language.
2. Import and register the translation in `src/i18n.ts`. The registry checks required keys against the English file. Add aliases and a Chrono date parser in the same entry when available. English date input and `YYYY-MM-DD HH:mm` are available in every locale.
3. Run `npm test`, set `LOCALE` to the new code, and rebuild with `docker compose up -d --build bot`.

## Publish an image

Push a version tag from a commit containing the workflow. GitHub Actions runs the tests and publishes a multi-platform image for `linux/amd64` and `linux/arm64` to `ghcr.io/regnerisch/discord-ready-check-bot` with both the version tag and `latest`.

```sh
git tag v0.1.0
git push origin v0.1.0
```

After the first successful push, open the package on GitHub and set its visibility to **Public** to allow anonymous pulls. Share the version tag, `compose.self-host.yaml`, and `.env.example` with self-hosters.

## Local checks

With Node.js 24 installed, run `npm ci` and `npm test`. Run `docker compose config --quiet` to validate the Compose configuration.
