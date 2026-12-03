# Insights for magpie

English | [简体中文](README.zh-CN.md)

Insights (`magpie-stats-plugin`, displayed as "洞察" in the Chinese interface) is a [page plugin](https://usemagpie.ai/docs/plugins) for magpie, a local gateway that pools model subscriptions and accounts and serves them to coding agents such as Claude Code and Codex. It adds an Insights page under Plugins in magpie's sidebar in both the desktop window and `magpie web`, and adds an "Open Insights" item to the right-click menu of provider rows and agent rows.

## Install

Requires magpie 0.1.2836 or later.

Install from npm (recommended); the package contains the built files:

```sh
magpie plugin add magpie-stats-plugin
```

Installing directly from the GitHub repository (`magpie plugin add github:vika2603/magpie-stats-plugin`) does not work because magpie loads a repository as committed, the built `dist/` directory is not committed, and magpie does not run install scripts.

To install from a local checkout (Node.js 22.18 or later is needed only for building and testing):

```sh
git clone https://github.com/vika2603/magpie-stats-plugin
cd magpie-stats-plugin
npm ci
npm run build
cd ..
magpie plugin add ./magpie-stats-plugin
```

After installing, turn the plugin on in magpie's Plugins page if it is not already on. The Insights page then appears under Plugins in the sidebar.

## What it shows

- Overview: requests, failures, interruptions, retries, cost, and tokens for the chosen time range, with trends and breakdowns.
- Analysis: a pivot table where you pick the row dimension, the column dimension, and the metric. Dimensions include gateway key, model, provider, account, agent, and time (day, hour, hour of day, weekday).
- Requests & sessions: the most expensive sessions with the project folder they ran in, search and expandable details for individual requests, live traffic (requests in progress, the routing decision for each, and skipped accounts), and the prompt token breakdown (such as system, tools, skills, memory, files, and results).
- Accounts & limits: each account's state, active cooldown countdowns, every quota window, errors in the last hour, and a consumption forecast.
- Failures & retries: failed attempts compared with requests that failed for the caller, local rejections, client cancellations, and retried requests.
- AI assistant: a chat that calls read-only tools to query the usage ledger, the live trace, magpie's runtime log, local agent session folders and content, and magpie's configuration. When magpie runs on the same computer and its CLI is found, the assistant can also propose configuration changes from an allow-list (such as key limits, allowed accounts and models, account groups, routing groups, and provider fallback). Each proposal appears as a card; nothing changes until you click Confirm, you can confirm several cards at once, and Insights applies changes by running the local `magpie` CLI. Conversations are saved and survive restarts. Opening the floating AI dock on any data view gives the assistant a text snapshot of what the page currently shows.

Right-clicking a provider row or an agent row in magpie shows an "Open Insights" item that opens the Insights page filtered to that provider or agent.

Each view keeps its own time range and filters. Time ranges use magpie's syntax: presets `today`, `7d`, `30d`, and `all`; last N hours `last:Nh`; and date ranges `a..b`, where endpoints may include a time (for example `2026-12-02T18:00..2026-12-03`).

You can copy tables as Markdown or CSV. Because the page's sandbox does not allow file downloads, Insights copies table data to the clipboard; if the browser blocks clipboard access, the page shows a text box for manual copying.

The interface is available in English and Simplified Chinese and follows magpie's language setting. Traditional Chinese falls back to Simplified Chinese, and other magpie languages fall back to English.

## Configuration

You can change settings in two places: the Settings button at the top right of the Insights page (recommended), or the plugin's options JSON in magpie (Plugins › Installed › Insights › Options). Saving from the Settings dialog writes values to `~/.config/magpie/magpie-stats-plugin/config.json` with file mode `0600`, and those values take precedence over the plugin options in magpie. The Settings dialog can test the connection, and changes apply without a restart.

| Option    | Default | Meaning                                                                                                                                                          |
| --------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `key`     | empty   | magpie admin gateway key. Needed for gateway-key limits and account groups (admin endpoints).                                                                    |
| `url`     | empty   | Address of a magpie on another computer. Empty means the local magpie.                                                                                           |
| `aiModel` | empty   | Default model for the AI assistant. When empty, Insights picks the first available model from a built-in preference list, or else the first model magpie offers. |
| `port`    | `4311`  | Port of the plugin's local service (plugin options only). Change it if `4311` is taken.                                                                          |

To create an admin key for the local magpie (magpie prints the key once):

```sh
magpie gateway-key add "insights"
magpie gateway-key admin <id> local
magpie gateway-key models <id> none
```

`models none` prevents the key from calling models. For the local magpie, Insights calls usage endpoints without a key and sends `key` only to admin endpoints.

When reading a magpie on another computer (`url` is set), Insights sends `key` to every endpoint. That key must have admin scope `any` and must not be limited by models, accounts, or budget; a restricted key sees only its own requests.

## How it works

magpie runs plugin pages in a sandboxed iframe that cannot reach the network. Insights navigates its frame to the plugin's own local service on `127.0.0.1:<port>`, which magpie's plugin host starts as a child process. When you open `magpie web` from another computer, magpie forwards the service under its own address.

Because magpie's API splits usage by one dimension per query, the service keeps a local copy of magpie's per-request records for the last 92 days. On first start, the service reads the 92 days day by day while the page shows progress; usage older than 92 days is not included. Afterward, the service reads the last hour every 20 seconds and rereads today and yesterday every 10 minutes. It stores the copy column-wise and gzip-compressed in `~/Library/Caches/magpie-stats-plugin/` on macOS and `$XDG_CACHE_HOME/magpie-stats-plugin/` (default `~/.cache/magpie-stats-plugin/`) elsewhere, outside `~/.config/magpie`, which magpie may sync. Before writing to disk, the service masks key-like fragments in error messages. Deleting this copy makes the next start reread all 92 days.

Request counts may differ slightly from magpie: each record in the local copy is one attempt, so a request that magpie retried on another account counts once per attempt. When the active filters are ones that magpie's request API supports (gateway key, model, provider, account, agent), Overview takes request, failure, interruption, and retry counts directly from magpie's request API. Cost and tokens match magpie.

## Privacy

Insights reads `/v1/magpie/usage/requests`, `/v1/magpie/quotas`, `/v1/magpie/quotas/history`, `/v1/magpie/accounts`, `/v1/magpie/trace`, and `/v1/models` from magpie's gateway API, plus `/v1/magpie/admin/gateway-keys` and `/v1/magpie/admin/account-groups` when an admin key is configured.

Insights reads and changes magpie's configuration only through allow-listed subcommands of the local `magpie` CLI; the plugin does not edit files under `~/.config/magpie`.

The AI assistant runs only when you send it a message. It sends its conversation to the selected model through magpie's `/v1/chat/completions` endpoint, routing to whichever provider serves that model. The conversation includes the tool results that the model requested: usage data, configuration, log lines, and, when the model reads them, local agent session content.

Besides magpie (the local instance or the one at the configured `url`), the plugin contacts no other server.

## Service security

- The local service listens on `127.0.0.1` only and answers only requests whose `Host` is `127.0.0.1:<port>` or `localhost:<port>`.
- The service accepts cross-origin requests only from magpie's sandboxed page (origin `null`) or its own address, and refuses requests from other websites.
- Data and action endpoints require a random token created at each start and handed only to the page the service renders.
- AI-proposed configuration changes run only after the user confirms them.

## Troubleshooting

| Symptom                                              | Cause                                                                             | Fix                                                                                                                                                                       |
| ---------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The page says the Insights service is not responding | The plugin host did not start the service, or the port is used by another program | Run `lsof -nP -iTCP:4311 -sTCP:LISTEN` to see what holds the port; turn the plugin off and on again in magpie's Plugins page, or set another `port` in the plugin options |
| Gateway key limits ask for a key or fail to load     | No admin key, or the key lost admin rights                                        | Create an admin key as shown in Configuration and enter it in Settings                                                                                                    |
| The gateway key list shows only one key's data       | The key used for a remote magpie is limited by models, accounts, or budget        | Use an unrestricted key with admin scope `any`                                                                                                                            |
| The page shows "Failed to read usage from magpie"    | magpie's gateway is unreachable, or `url` is wrong                                | Check that magpie runs and `url` is reachable; the service retries every 20 seconds                                                                                       |

## Development

Repository layout:

- `src/ui/`: the page (React and TypeScript).
- `src/server/`: the local service (entry `main.ts`).
- `src/plugin/`: the entry magpie's plugin host loads.
- `src/shared/`: constants, types, and translations shared by both.
- `page/`: the launch page magpie shows first.
- `tests/`: unit tests and a browser end-to-end suite.

Commands (Node.js 22.18 or later):

- `npm ci`
- `npm run dev`: rebuilds on change.
- `npm run build`: builds `dist/` with esbuild.
- `npm run check`: runs Biome (lint and format), the TypeScript typecheck, the build, and the unit tests.
- `npm run test:e2e`: runs the end-to-end suite in a local headless Chrome (set `CHROME_PATH` if Chrome is not in a standard location).

magpie loads `dist/index.mjs`, which starts `dist/server.mjs`; run `npm run build` after changing `src/`. When you add a plugin folder by path, magpie restarts its plugin host whenever files in that folder change.

For interface text, the Chinese text is the key passed to `t()` from `src/shared/i18n.ts`, and English translations live in `src/shared/i18n-en.ts`. `tests/i18n.test.mjs` fails when a string lacks an English translation or when the dictionary has unused entries.

To create a release, push a tag `vX.Y.Z` equal to the version in `package.json`. CI runs the checks, attaches the packed tarball to a GitHub Release, and publishes to npm when the `NPM_TOKEN` secret is set.

## Limits

- History older than 92 days is not shown.
- Export is copy-only (no file download in the plugin sandbox).
- Interface languages are English and Simplified Chinese.
- AI assistant configuration changes are available only when magpie runs on the same computer and its CLI is found; with a remote `url`, the assistant is read-only and suggests `magpie ...` commands instead.

## License

MIT. See [LICENSE](LICENSE).
