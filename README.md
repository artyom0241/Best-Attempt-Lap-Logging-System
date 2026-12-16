# Best-Attempt-Lap-Logging-System

[Русская версия](README.ru.md)

A Node.js 24+ and SQLite backend with a Telegram leaderboard for RallySimFans RBR. The server stores one personal best per plugin installation ID, RSF car, and RSF stage. The displayed name comes from the RBR profile, and the car class comes from the RallySimFans catalog. A faster attempt replaces the time and replay files in one transaction. A tied time keeps the existing replay.

## Getting started

1. Create a Telegram bot with BotFather.
2. Copy `.env.example` to `.env` and set `TELEGRAM_BOT_TOKEN`. To enable moderation, set `TELEGRAM_ADMIN_IDS` to a comma-separated list of administrator Telegram IDs.
3. Run `node --env-file-if-exists=.env src/main.js` from this directory. The server uses built-in Node.js modules.
4. Players install [Fastest Attempt Plugin](https://github.com/artyom0241/Fastest-Attempt-Plugin) and set `Endpoint` in `Plugins/Fastest-Attempt-Plugin.ini` to the full upload URL. They use `/rank` in Telegram to open the leaderboard.

The API listens on `127.0.0.1:3000` and the bot receives Telegram updates through long polling. For a leaderboard shared across PCs, run an HTTPS reverse proxy in front of the API and use its public upload URL, such as `https://rally.example.com/api/hotlap`, in each plugin configuration.

### RallySimFans catalog

At startup, the server imports the bundled [catalog](catalog) snapshot. It includes `cars.json`, `cargroups.json`, and `stages_data.json`, so the repository contains everything required to load the catalog on a standalone server.

To use the catalog from an RBR installation instead, set `RSF_DIR` to the game directory. The server reads `rsfdata/cache` inside that directory. To restore the bundled catalog, clear or remove `RSF_DIR`. To update the bundled snapshot, replace all three files in `catalog` and restart the server.

SQLite stores times and replay files in `data/hotlaps.sqlite` by default. Use `HOTLAP_DB` to choose a different database path.

## Telegram

- `/rank` opens the leaderboard. Choose a stage, then optionally filter by car class or model. While selecting a filter, send part of a name to search.
- Administrators can delete a single result or clear all results for a driver from the controls next to a leaderboard entry. The bot asks for confirmation. A deleted result stops counting as the driver's personal best.

## Plugin API

Both requests use the `X-RBR-Driver-ID`, `X-RSF-Car-ID`, and `X-RSF-Track-ID` headers. The installation ID is a 32-character lowercase hexadecimal value that groups records from the same installation.

| Request | Input | Response |
| --- | --- | --- |
| `POST /api/hotlap/check` | `X-RSF-Time-Ms` header | `200` allows the upload. `409` means the saved time is faster or equal. |
| `POST /api/hotlap` | Multipart fields `driver_name`, `time_ms`, `replay`, and optional `replay_ini` | `201` confirms the save. `409` means the saved time is faster or equal. The maximum `.rpl` size is 20 MiB. |

The DLL checks the game mode. The upload API accepts attempts without sign-in, groups results by installation ID, and validates the car and stage against the catalog. Records from the earlier Telegram-linked version remain in SQLite under their original names. New records use the installation ID and are stored separately from those legacy records. Upgrade the plugin and backend together when moving from the older Telegram-linked version.

## Tests

Run `node --test` to check the bundled catalog, personal-best uploads, and Telegram leaderboard filters and moderation. The Telegram tests use simulated updates.
