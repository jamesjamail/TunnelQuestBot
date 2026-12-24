# TunnelQuestBot

A Discord bot that watches Project 1999 auction channels and notifies you when
items you care about are being sold.

Contributions welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) for setup, how to
add a command, and what to run before opening a PR. Licensed
[ISC](LICENSE).

## Local Development

You need Docker and Node 24 (`.nvmrc` pins it). You do **not** need EverQuest —
the dev loop generates fake auction lines.

```sh
npm install
cp .env.example .env      # then fill in the Discord section
npm run dev:deps          # Redis in Docker; SQLite is a local file
npm run dev               # migrates, then runs the bot on your host, reloading on save
```

`npm run dev` runs the bot on your machine while its dependencies stay in
containers. A save recompiles and restarts in about a second, rather than
rebuilding an image. It applies any pending database migrations first — the
container stack does that in its entrypoint, which the host loop never runs, so
without it `dev:deps` leaves an empty database and the bot fails on missing
tables.

It supplies `DATABASE_URL`, `REDIS_URL` and `FAKE_LOGS`, so `.env` only needs
Discord configuration. Host development uses `file:./data/tunnelquestbot.db`;
Compose uses `file:/data/tunnelquestbot.db` on the persistent `sqlite-data`
volume. Custom database paths are preserved. Exported shell variables take
precedence over `.env`, and `${...}` references are expanded before migrations
and child processes use them.

Stop the dependencies with `npm run dev:deps:down`.

### Getting the Discord configuration

You need your own bot application — never develop against the production token.

1. Create an app at https://discord.com/developers/applications, add a bot, and
   copy the token into `TOKEN` and the Application ID into `CLIENT_ID`.
2. Invite it to a server you control, with the **Manage Channels** permission.
3. Run `npm run setup -- <guild-id>`.

`setup` creates the nine channels the bot needs and writes their ids into
`.env`. To get the guild id, enable Developer Mode (Settings → Advanced), then
right-click the **server** — not a channel — and pick "Copy Server ID".

```sh
npm run setup -- 123456789012345678 --dry-run   # show the plan, change nothing
npm run setup -- 123456789012345678             # create, after confirming
npm run setup -- 123456789012345678 --force     # re-resolve ids already in .env
```

It shows what it will create and asks before touching your server, adopts
channels that already exist by name rather than duplicating them, and leaves
ids already present in `.env` alone. Re-running after a partial failure is
safe. It uses the REST API only — no gateway connection, no slash-command
registration — so it cannot disturb a bot that is already live.

The list of servers comes from the `Server` enum in `schema.prisma`, so adding
one there is all that is needed for `setup` to provision its channels.

If anything is missing or malformed, `npm run doctor` reports every problem at
once and tells you what it expected. The bot performs the same check at startup
and refuses to boot on a bad `.env`.

### Running the whole stack in containers

Closer to production, and the way to run against real EverQuest logs. Slower to
iterate on, because every change needs a rebuild.

```sh
npm run compose -- up --build
```

That bakes the latest release tag into the image as `<tag>-dev` (for example
`1.5.0-dev`) and stamps the UTC build time. A checkout with no release tags gets
`dev`. Plain `docker compose build` cannot see git tags, so it leaves the
version as `dev` and leaves the build date empty.

Set `LOG_SOURCE_PATH` and the `SERVERS_*_LOG_FILE` names in `.env` first, or set
`FAKE_LOGS=true` to run the container stack without a game client.
`LOG_SOURCE_PATH` defaults to `./logs`; point it at your EverQuest log directory
when reading client logs.

Servers are independent. Configure both stream channel IDs and a log path for
each server the bot should monitor, and leave every setting for an unused server
blank. A partially configured server is rejected at startup with the missing
keys listed.

## Headless P99 log collectors

The optional `p99-loggers` Compose profile runs one
[`p99-logger-client`](https://github.com/rm-you/p99-logger-client) container
per enabled server (Green, Blue, and Red). Each character logs in without the
EverQuest client and appends auction and OOC messages to a private JSONL file.
TunnelQuestBot reads auction messages and player-link requests from those JSONL
files alongside the original EverQuest text-log format.

Copy the templates for the servers you will run and replace only the login
account, password, and existing character. Public server names and all
connection and output settings are already filled in:

```sh
cp p99-logger/green.example.json p99-logger/green.json
cp p99-logger/blue.example.json p99-logger/blue.json
cp p99-logger/red.example.json p99-logger/red.json
chmod 600 p99-logger/green.json p99-logger/blue.json p99-logger/red.json
```

The credential files are ignored by Git and excluded from Docker build
contexts. Both accounts and characters must already exist. The pinned logger
image includes the current P99 asset checksum inventory, so users do not need
an EverQuest installation or separate asset configuration. In `.env`, set
`FAKE_LOGS=false` and uncomment the `SERVERS_*_LOG_FILE_PATH` values only for
the collectors in use. Set `P99_UID` and `P99_GID` to the owner of the private
configuration files; on Linux these are normally the output of
`id -u` and `id -g`. Leave a server's stream channel IDs blank to disable it.
Use `P99_*_LOGGER_IMAGE` only when a server needs a different collector image
than `P99_LOGGER_IMAGE`.

Leave `LOG_SOURCE_PATH=./logs` for headless collection; Compose creates this
unused directory automatically. Log-file initialization runs before the bot in
every configuration. Keep the `p99-loggers` profile enabled to run the collectors
and receive new messages.

Start the bot and collectors with:

```sh
docker compose --profile p99-loggers pull p99-green-logger p99-blue-logger p99-red-logger
npm run compose -- --profile p99-loggers up -d --build
docker compose --profile p99-loggers ps
docker compose logs -f p99-green-logger p99-blue-logger p99-red-logger tunnelquestbot
```

The credential files, JSONL logs, and health state are kept out of the bot
image. The collectors run without capabilities, with read-only root
filesystems, and use a named volume shared read-only with the bot.

Discord presence shows what the bot can actually watch, such as
`Watching: Green, Blue`, `Watching: Blue (Green offline)`, or `Offline`. Every
15 seconds the bot checks:

- each server's collector (`/p99-logger/<server>/health.json`), when its log
  is in the collector volume
- that new log lines are being read
- that both stream channels exist, are writable, and accept posts
- Redis, the database, and the watch refresh, any of which makes the whole bot
  `Offline`

A change must last 45 seconds before it counts. A disconnected collector gets
195 seconds, enough to wait, log back in, and enter the zone, and servers get
three minutes to connect after a bot restart. Quiet auction logs are not an outage. Each outage
pings `@everyone` once in the error log channel and names the failed piece;
recovery is posted without a ping. The bot needs the Mention Everyone
permission in that channel. The bot cannot report its own crash or a Discord
outage while either is happening.
### Log retention

Every Compose service uses Docker's rotating `local` log driver. By default,
Docker keeps five 10 MB stdout/stderr files per container; override
`DOCKER_LOG_MAX_SIZE` or `DOCKER_LOG_MAX_FILES` in `.env` if needed. This
includes all TunnelQuestBot application output.

The `p99-log-retention` sidecar checks the Green and Blue JSONL files every
five minutes. When an active file exceeds 100 MB, `logrotate` copies and
truncates it in place, compresses the copy, and retains five archives. Keeping
the active path and inode stable lets both the collector and TunnelQuestBot
continue using it without a restart. Configure this with
`P99_JSONL_MAX_SIZE`, `P99_JSONL_ROTATE_COUNT`, and
`P99_JSONL_ROTATE_INTERVAL_SECONDS`. The size must be a positive whole number
followed by `k`, `K`, `M`, or `G` (for example, `100M`); bare byte counts and
zero sizes are rejected. The interval must be a positive whole number of seconds.
If a rotation pass fails, the sidecar reports it and retries after that interval
without restarting or discarding its rotation state.

Archives live beside the active file in the private `p99-logger-data` volume
as files such as `chat.jsonl.1.gz`. As with any `copytruncate` rotation, a line
written during the brief copy/truncate window can be absent from the archive
or the bot's tail. The window is short and rotation is infrequent, but this is
not a lossless archival mechanism.

## Running In Production

### SQLite storage and PostgreSQL upgrades

The default stack uses SQLite and Redis. PostgreSQL is only needed while
importing an existing installation. **Existing PostgreSQL deployments must
follow [the one-time migration guide](docs/sqlite-migration.md) before their
first update to this version**. Startup refuses old PostgreSQL settings without
the migration override, preventing an accidental empty-database cutover.

SQLite runs with foreign keys enabled, WAL journaling and a five-second busy
wait. Run one bot instance with its database on a local persistent filesystem.
Back up the database volume, not the container. See the migration guide for
backup and rollback steps, preserved constraints and concurrency tradeoffs.

### Updating to a new version

Two commands, from the repo directory:

```sh
git pull
npm run compose -- up -d --build
```

After the one-time PostgreSQL import (if needed), that is the whole update. Database migrations are applied automatically when the
bot container starts, so there is never a separate migration step to remember.
Applying migrations twice is harmless, so re-running the command is always safe.

Compose waits for Redis to report healthy before it starts the bot,
so a cold start on a brand new machine works the same way as a restart.

### When something goes wrong

Check the logs:

```sh
docker compose logs -f tunnelquestbot
```

Lines prefixed with `[entrypoint]` come from the startup sequence:

* `database schema is up to date` — migrations finished and the bot is starting.
* `ERROR: migrations could not be applied.` — the bot deliberately does **not**
  start, because running against a schema that disagrees with the code would
  corrupt data. This needs a developer; the Prisma output just above the error
  explains what it found.

To confirm the running version, use the bot's `/version` command. A release
image reports its tag and the UTC time that image was built. `npm run compose`
reports the latest release tag with `-dev` appended and the local image build
time. `npm run dev` reports that same `-dev` version with no build date, because
it is not running an image. A checkout with no release tags gets `dev`.
`package.json` is not that version.

## Testing

```sh
npm test              # unit tests
npm run test:watch    # unit tests, watching
npm run test:coverage # unit tests + coverage thresholds (what CI runs)
npm run test:integration   # needs Docker running
npm run test:all      # both suites
npm run check         # lint + typecheck + unit tests, i.e. everything CI gates on
```

**`test:integration` requires Docker.** It uses temporary SQLite files and Redis via
testcontainers. The import tests also start a disposable PostgreSQL source.
Migrations and test data are reset between tests. Without Docker
running it fails on a container-start timeout rather than anything informative,
so start Docker first. The unit suite has no such requirement.

Most tests are unit tests over logic pulled out of the Discord handlers.
`src/test/mocks/` holds the discord.js, Prisma and Redis fakes, `src/test/env.ts`
the environment both suites share, and `src/test/factories.ts` the object
builders.

## Editor setup

VS Code will offer the Biome extension via `.vscode/extensions.json`, and
`.vscode/settings.json` turns on format-on-save with it. `.editorconfig` covers
editors that read it. Nothing here is required — CI checks the same rules.

`.debug/` holds shared JetBrains run configurations for the containerised
workflow: **Run App** brings up `docker-compose.yml --build`, and **Remote Node
Debug** attaches to the inspector on port 9229. They live outside the gitignored
`.idea/` on purpose so they can be checked in.

## Discord Template

This repo is based on the following template for discordjs:

https://github.com/MericcaN41/discordjs-v14-template-ts

This was done with that hope that any breaking changes from discordjs can be cross referenced and implemented.

## Linting, Formatting & TypeScript

[Biome](https://biomejs.dev) handles both linting and formatting, configured in
`biome.json`. Install the Biome editor extension and you get format-on-save
matching CI; VS Code will offer it automatically via `.vscode/extensions.json`.

```sh
npm run lint       # check (fails on warnings)
npm run lint:fix   # check and apply fixes
npm run typecheck  # tsc --noEmit
```

A pre-commit hook formats and lints staged files. It can be skipped with
`--no-verify`, but CI runs the same checks, so that only defers the failure.

If a rule is wrong for a specific line, suppress it with a
`// biome-ignore lint/<group>/<rule>: <reason>` comment (single line — a wrapped
comment silently stops working) rather than turning it off repo-wide. If a rule
is wrong everywhere, change `biome.json`.

Note that a malformed `biome.json` does **not** fail the run: Biome falls back to
its defaults and reports success. `test/config.test.ts` guards against this.

For TypeScript config, change it if you have reason to. The goal is to aid
development by enforcing type safety — if you are confident in your approach and
TypeScript is being difficult, `as [TYPE]` is preferable to code that is hard to
read.

## Extensibility

Special care was taken to handle dynamic server name in the Server Enum in prisma schema.  This bot was developed for Project 1999, which uses Blue, Green, and Red for server names.  Other EverQuest server may use different names, in which case this enum can be modified without compile errors.  ENVs that reference a particular server are structured to be read dynamically based on the Server enum.

## Repo Organization

`/` - Directory root containing config files and directories created thru automated processes such as `/node_modules` and `/build`.

`/src/lib/` - the core of the repo that's specific to this project's purpose

`/src/lib/commands/` - contains files related to commands, like command options and autocomplete, as well as a `/slashCommands` folder for the actual commands themselves.

`/src/lib/content/` - contains files related to messages, like text copy, buttons, and Discord Messages.

`/src/lib/gameData` - contains files related to data from EverQuest.

`/src/lib/parser/` - contains files related to reading EverQuest log files, parsing the auction message, tracking watched items, and faking logs.

`/src/prisma/dbExecutors` - contains all functions that interact with the databae, separated by table.

## Auction Parser Functionality

TODO: update the overview below to reflect new aho corasick parser

The most complex aspect of the repo lies in parsing the auction contents from log files.  Here is a biref explanation of the functionality:

* a new line is read from the log file
* we check if the log line is from an auction channel
* if it is, we keep track of the timestamp, player, and begin parsing the player's message for auction data (we assume the auction message does not exist in our cache yet)
* we pre-process the auction message, removing common aconyms like "PST" and "OBO", and replacing "WTT" with "WTS", and cast the entire message to uppercase.
* we begin iterating over each word in the auction processed auction message
* we check if the first word is declaring the type of auction, like "WTB"/"Buying" or "WTS"/"Selling".
* if it is an auction type, update the auction type and continue on to the next word
* if it's not an auction type, use the search trie to test the string against known items.  The search trie will compare the word and the words that follow against all in-game items to return the longest match found
* if a match is found, we then attempt to parse any price that might follow, add the data to the corresponding results, and continue on to the next word
* if a match is not found, we add the word to the unknown item string and continue on.
* once the auction message has been completed parsed, we hash the message and use it as a key to store the parsed data to save time for future look ups.


## Handling Substrings

In earlier versions of this bot, a bug existed where users watching `Black Sapphire` would get false positive hits on items like `Black Sapphire Necklace`.  However, sometimes it makes sense to trigger a watch notification even if the watched "item" is part of a longer word.  For example, a user watching "Banded" expects to trigger watch notifications on "Banded Boots" as well as "Various Banded Armor Pieces".

To alleviate this issue, we check if each watched item is a known item from the game or not, and store them separately in state.  When checking auction data for matches, we handle matches differently for each case.  Known items only trigger watch notification if that exact item is listed (no substrings).  For example, "Black Sapphire" does not trigger on "Black Sapphire Necklace.  Unknown items trigger if any item auction contains the watched item (substrings).  This all happens behinds the scenes from a user perspective.

### Container validation and publishing

PR checks build the bot once and run that image against a disposable Compose
stack with fake credentials. Smoke testing applies migrations, runs the real
fake-log writer once, checks all three log files, and validates runtime assets
without logging in to Discord or P99.

Publishing a GitHub Release whose tag is semver (`v1.5.0` or `v1.5.0-rc.1`)
runs the same checks, builds the image with that version, smoke-tests the
digest, then tags `dev/tunnelquestbot:<version>` and
`dev/tunnelquestbot:<commit>`. It does not move `:latest`. A failed candidate
is left untagged. The image is not rebuilt for publishing.

Promote Image Dev->Prod takes that version and points
`prod/tunnelquestbot:<version>` and `prod/tunnelquestbot:latest` at the same
digest. Production pulls `prod:latest`, so a release is not deployed until
that workflow is run. Promoting an older version moves `latest` back to it.

Pushes to `main` and pull requests still build and smoke-test the image. They
do not push it.

To smoke-test an image already present locally, run
`sh scripts/ci-smoke.sh IMAGE`. This uses temporary configuration and volumes;
it does not require or overwrite your `.env`.
