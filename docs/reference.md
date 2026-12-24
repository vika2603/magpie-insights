# Insights for magpie: reference

English | [简体中文](reference.zh-CN.md)

The details behind the [README](../README.md): installing from source, every setting, how the service reads and counts magpie's records, privacy, security, troubleshooting, development and limits.

## Install

Requires magpie 0.1.2836 or later.

Install from npm (recommended); the package contains the built files:

```sh
magpie plugin add magpie-insights
```

Installing directly from the GitHub repository (`magpie plugin add github:vika2603/magpie-insights`) does not work because magpie loads a repository as committed, the built `dist/` directory is not committed, and magpie does not run install scripts.

To install from a local checkout (Node.js 26 or later and pnpm are needed only for building and testing):

```sh
git clone https://github.com/vika2603/magpie-insights
cd magpie-insights
pnpm install
pnpm run build
cd ..
magpie plugin add ./magpie-insights
```

After installing, turn the plugin on in magpie's Plugins page if it is not already on. The Insights page then appears under Plugins in the sidebar.

## What it shows

- Overview: what needs you now, right-now traffic, and a panel each for usage, accounts, keys, failures and sessions. A list of what happened tells of limits hit, models used for the first time, and requests another model answered than the one asked for, and marks what is new since the page was last open.
- Usage: requests, failures, interruptions, retries, cost, and tokens for the chosen time range, with trends and breakdowns, and the current month's spend projected to its end.
- Analysis: a pivot table where you pick the row dimension, the column dimension, and the metric, and can swap rows and columns with one click. Dimensions include gateway key, model, provider, account, agent, project folder, and time (day, hour, hour of day, weekday). Rows open to up to three further dimensions, each level with the same columns, change and trend, and the ten largest rows under each row opened; the rest go into one row. Without a column dimension, up to six more metrics stand beside the one picked. With a period to compare with, a line above the table says how far the metric moved and which slice of the requests made up most of it, or which two moved against each other. A slice is a value of one to three dimensions, found by searching their combinations. The button at the line's end lists up to five slices, each with its part of the change and its own figure before and now, and the rest. Clicking a slice adds it to the page's filters and explains the change within it; the page's Back button goes one step up. Percentiles have no such line, nor does a table showing all rows and columns.
- Requests & sessions: every session by day under its title, those that never went through the gateway included, with a search of titles and of what was said. A session opens beside the list: its conversation with the steps between messages folded, what each question cost, a strip of the questions by cost to go from one to another, and a search within it; where no text can be read, its requests one by one. Questions lists what was asked in any session of the range, the costliest first, with the requests, peak context, cache hits and duration of the work done for each; a question opens in its session beside the list. A request belongs to the last question asked before it, a subagent's to the question the subagent was started for. Also search and expandable details for individual requests, live traffic (requests in progress, the routing decision for each, and skipped accounts), and the prompt token breakdown (such as system, tools, skills, memory, files, and results).
- Accounts & limits: each account's state, active cooldown countdowns, every quota window, errors in the last hour, and a consumption forecast.
- Failures & retries: first what needs you now, whatever the range and filters: an account suspended, signed out, out of credit or failing on every try, or a gateway key that keeps blocking a model, each with what to do. Then the range's failures by cause, each saying whether it needs action, and the full log, including failed tries that another account finished.
- AI assistant: a chat that calls read-only tools to query the usage ledger, the live trace, magpie's runtime log, local agent session folders and content, and magpie's configuration. With an admin key set in Settings, or with magpie and its CLI on the same computer, the assistant can also propose configuration changes from an allow-list (such as key limits, allowed accounts and models, concurrency, account groups, routing groups, and short-lived keys). Each proposal appears as a card; nothing changes until you click Confirm, and you can confirm several cards at once. With an admin key, Insights applies changes through magpie's management API (`/v1/magpie/admin/`), on this computer or a remote magpie alike; without one, it runs the same changes as commands of the local `magpie` CLI. Changes that API has no call for (an agent's model, magpie's settings, subscription sign-ins, a provider's fallback, and a key's memory permission) always run the local `magpie` CLI, so they are offered only when magpie runs on the same computer and its CLI is found. For what it has no tool of its own for, the assistant reads the help of any `magpie` command, runs the commands that only read, and plans any other change as one command or one call of the management API: its card shows that command or call, what magpie has now and magpie's help on it, and is always marked high risk. A command that prints a key, runs code, waits for a terminal, never ends or reaches past magpie's settings is not run; the assistant gives it to you instead. A message can carry up to 4 images (PNG, JPEG, WebP or GIF), attached with the image button, by pasting or by dropping them; the page scales an image whose longer side exceeds 2000 pixels down to that size, keeping its shorter side at 768 pixels or more but no side over 8000 pixels, and sends each at up to 3 MB. Images go only to models whose entry in magpie's model list names image input; with another model selected, the composer says so and offers one that reads images, if one is configured. Conversations are saved and survive restarts; a damaged conversations file is set aside beside the new one, as `ai-threads*.damaged-*.json`, for 30 days. A message sent while a reply runs is read at the assistant's next step, or answered next when none follows. Stop keeps the text the reply has so far, and Continue goes on from there, as it does after a reply that failed. A reply can lay several charts out as a dashboard, in sections and in panels of the widths and heights the assistant chooses, which narrower windows and phones show in fewer columns; any panel opens full width with the button in its corner. The panels the assistant binds to a query of the local usage copy show its figures as they are when the reply is shown, and the dashboard's range control and filter chips read them again for another range or without a filter, until the page is reloaded (only where the page's requests reach the service). On any data view, the AI ball on the page's right edge (or Cmd+K) opens a floating AI window that gives the assistant a text snapshot of what the page currently shows; drag the ball up or down to move it.

Right-clicking a provider row or an agent row in magpie shows an "Open Insights" item that opens the Insights page filtered to that provider or agent.

Each view keeps its own time range and filters. A time range is a preset (tonight from 18:00, today, the last 24 hours, yesterday, 7 days, 30 days, or all), the last N hours, or a range of days whose ends may include a time. A filter takes one or more values of a dimension and either keeps only those or leaves them out.

You can copy tables as CSV. Because the page's sandbox does not allow file downloads, Insights copies table data to the clipboard; if the browser blocks clipboard access, the page shows a text box for manual copying. The usage trend, the failure trend and the AI assistant's trend and share charts can be copied or saved as PNG pictures with the buttons in their top right corner; magpie puts them on the clipboard or in Downloads.

The interface is available in English and Simplified Chinese and follows magpie's language setting. Traditional Chinese falls back to Simplified Chinese, and other magpie languages fall back to English.

## Configuration

You can change settings in two places: the Settings button at the top right of the Insights page (recommended), or the plugin's options JSON in magpie (Plugins › Installed › Insights › Options). Saving from the Settings dialog writes values to `~/.config/magpie/magpie-insights/config.json` with file mode `0600`; of a saved value and a plugin option, the one changed later applies. The Settings dialog can test the connection, and changes apply without a restart. Where the page reaches the service only by loading pages, as behind Cloudflare Access in magpie web, the Settings dialog instead saves into the plugin options through magpie's window, without the connection test; magpie then restarts its plugin host, which briefly restarts the other plugins too.

| Option             | Default | Meaning                                                                                                                                                          |
| ------------------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `key`              | empty   | magpie admin gateway key. Needed for gateway-key limits and account groups (admin endpoints); without it, the AI assistant's changes use the local magpie CLI.   |
| `url`              | empty   | Address of a magpie on another computer. Empty means the local magpie. Records and AI chats are kept per address; a new one stops the replies still running.     |
| `aiModel`          | empty   | Default model for the AI assistant. When empty, Insights picks the first available model from a built-in preference list, or else the first model magpie offers. |
| `showConversation` | `true`  | Whether Requests & sessions shows sessions' titles and conversations and searches them, and the AI assistant may read them; `false` leaves only their requests.  |
| `autoCompact`      | `true`  | Whether an AI chat whose history nears the room the model's window leaves for it is compacted into the model's summary of its earlier turns; `false` cuts them.  |
| `webTools`         | `false` | Whether the AI assistant may search the web (through magpie's own search tool) and read public web pages.                                                        |
| `port`             | `4311`  | Port of the plugin's local service (plugin options only). Change it if `4311` is taken.                                                                          |

To create an admin key for the local magpie (magpie prints the key once):

```sh
magpie gateway-key add "insights"
magpie gateway-key admin <id> local
magpie gateway-key models <id> none
```

`models none` prevents the key from calling models. For the local magpie, Insights calls usage endpoints without a key and sends `key` only to admin endpoints.

When reading a magpie on another computer (`url` is set), Insights sends `key` to every endpoint. That key must have admin scope `any` and must not be limited by models, accounts, or budget; a restricted key sees only its own requests.

## How it works

magpie runs plugin pages in a sandboxed iframe that cannot reach the network. Insights navigates its frame to the plugin's own local service on `127.0.0.1:<port>`, which the plugin runs as a child process of magpie's plugin host, under the Bun runtime that magpie downloads for the host. When the service stops with an error, stops answering, or has made no progress reading magpie for 2 minutes while the page is in use (the plugin checks it every 30 seconds and stops it after three checks in a row that get no answer within 5 seconds or a report that reading is stuck), the plugin starts it again after 5 seconds; each time it fails again within a minute of starting, the wait doubles, up to 5 minutes. When you open `magpie web` from another computer, magpie forwards the service under its own address. Behind a proxy that signs readers in with a cookie, such as Cloudflare Access, the page's own requests carry no cookie: each time the page loads, it checks once whether its requests reach the service, and if they do not, every action (switching views, changing filters, asking the AI assistant) loads the page again instead. magpie keeps the page loaded while you are on another of its pages, so coming back shows the view as you left it, scrolled where it was; a view last read more than 2 minutes earlier is read again then.

Because magpie's API splits usage by one dimension per query, the service keeps a local copy of magpie's per-request records: every day magpie has, up to the last 366 days. On first start, the service reads those days day by day while the page shows progress; usage older than 366 days is not included. Afterward, while the page is in use, the service reads magpie's records every 20 seconds from the minute its last successful read began, so the read after a pause, a sleep or an outage closes the whole gap. magpie records a call when it ends and reads agents' session files as they are written, so records can arrive late: each read also compares magpie's totals for the hour before that minute with the copy's, and where they differ, the service narrows the difference down to spans of at most 40 records or one minute and rereads only those. The service also reads before building a view when its last read is more than 3 seconds old, waiting at most 1.5 seconds for it, except while the startup read is still under way. A page that shows a data view other than live traffic asks the service every 15 seconds whether the records or magpie's answers that view shows have changed, and loads the view again in place when they have; while the startup read is under way, it loads the view again at each ask, so its progress stays current. A page that loads every action as a page does not ask. After 5 minutes without a request from the page it stops these reads until the next request. Every 10 minutes (hourly while the page is not in use) it compares today's totals hour by hour the same way, and yesterday's until 3 hours after magpie's day ended, when it rereads yesterday whole once. A magpie version from before November 2026 cannot give ranges that end at a minute; with it, each read starts an hour before the last successful read, and the 10-minute check rereads today, and yesterday until that point, whole. After each such check, and after a restart, it compares the totals of the older days with magpie's daily totals and rereads the days that changed, such as days that gained calls reported later or read late from an agent's session file; after a restart it rereads all of them, otherwise at most 8 at a time, newest first. Days start where magpie's own days start, in magpie's time zone and from its day start setting, as on magpie's Usage page. It stores the copy as one binary file per UTC day, column by column and brotli-compressed, and writes only what changed: a saved day that only gained or changed records gets a small file of those records, and the day's file is written again a day after the day ends, after 24 such files, or when records went away. The copy also keeps the project folder of each session that magpie's live trace named, as the trace holds only recent requests. The copy is in `~/Library/Caches/magpie-insights/` on macOS and `$XDG_CACHE_HOME/magpie-insights/` (default `~/.cache/magpie-insights/`) elsewhere, outside `~/.config/magpie`, which magpie may sync. Before writing to disk, the service masks key-like fragments in error messages. When the service stops, it writes the records read since its last save, taking at most 2 seconds. After a restart, the service loads the saved copy and rereads only from the day before it was saved, and also reads the days magpie has before the copy begins; deleting this copy makes the next start read every day again. The same directory holds the AI assistant's conversations, the images attached to them (in a directory beside the conversations file, removed with their conversation; past 256 MB in all, the images of the conversations used longest ago are removed first), and the page token.

All counts come from the local copy and follow magpie's rules. A request that magpie retried on another account or provider counts once: each failed try it handed on counts as a try, and its tokens and cost count, but it is neither a request nor a failure. Requests that magpie rejects before choosing a provider are counted separately and are not usage; magpie's own calls (provider tests, MCP tool calls, and search API calls) are not counted. A request counts as interrupted when magpie marks it canceled, and as failed when it ends with an error status or message and was not interrupted. Retried counts requests that needed more than one try, however they ended; of those, the ones that eventually succeeded equal magpie's retried count. Cost and tokens match magpie.

## Privacy

Insights reads `/v1/magpie/usage/requests`, `/v1/magpie/quotas`, `/v1/magpie/quotas/history`, `/v1/magpie/accounts`, `/v1/magpie/trace`, and `/v1/models` from magpie's gateway API, for the AI assistant also `/v1/magpie/concurrency`, `/v1/magpie/route` and `/v1/magpie/route-events/snapshot`, plus `/v1/magpie/admin/gateway-keys`, `/v1/magpie/admin/account-groups`, `/v1/magpie/admin/routing-groups` and `/v1/magpie/admin/providers` when an admin key is configured.

Requests & sessions lists the sessions in the usage records together with those the local CLI's `magpie sessions` lists, which also gives their titles and folders. The command runs only while that page is shown, a session is opened or words are searched (`magpie sessions search`). To show a session's conversation (option `showConversation`, on by default), Insights reads it with `magpie sessions show`. All three cover only the transcripts of the agents magpie may read (`magpie sessions read`). For what each question of a session cost, Insights reads the times of the questions from the session's own file, as `magpie sessions` names it; Claude Code's and Codex's files are supported. The list of questions reads the files of the sessions with requests in the range for the time and the first 200 characters of each question, when it is shown or the assistant asks for it, and keeps them in memory only. Where magpie has no transcript of a session and runs on the same computer with its gateway recordings on (`gatewayConversations` in `~/.config/magpie/settings.json`), it reads magpie's recordings under `~/.config/magpie/gateway-conversations/`. A request opened in the list shows what it carried from magpie's request archive (`~/.config/magpie/request-archive/`), where that is on. None of these is read for a remote magpie. With the option off, neither the page nor the AI assistant gets a title or a conversation. Each answer holds a page of at most about 600 KB, each part is cut to 8,000 characters until you ask for the rest (up to 60,000), and key-like fragments are masked.

Insights changes magpie's configuration only through allow-listed calls of magpie's management API and, without an admin key or for what that API has no call for, allow-listed subcommands of the local `magpie` CLI; apart from its own settings file `~/.config/magpie/magpie-insights/config.json`, the plugin does not edit files under `~/.config/magpie`. A provider's answer from the management API holds its keys; the assistant is given only the provider's id, name, state, routing, fallback and model ids.

The AI assistant runs only when you send it a message, confirm or cancel one of its cards, continue a reply that stopped or failed, or compact a chat. It sends its conversation to the selected model through magpie's `/v1/chat/completions` endpoint, routing to whichever provider serves that model. The conversation includes the tool results that the model requested: usage data, configuration, log lines, and, when the model reads them, local agent session content. Images attached to a message are sent with it, and again with the conversation's later messages while the selected model reads images; otherwise the model is told only that an image was left out. One request carries at most the newest 20 images and 20 MB of them, so older images drop out of what the model sees as a conversation grows, each replaced by a note that one was there.

Besides magpie (the local instance or the one at the configured `url`), the service contacts other servers only for the AI assistant, when the model asks: magpie's release notes at `usemagpie.ai` and magpie's commits through GitHub's API (`api.github.com`). Web search, through magpie's own search tool, and reading public web pages are off until the `webTools` option is on; while it is off, the model is not offered either tool. When it is on, the search words and addresses the model writes leave this computer. Before such a request is sent, a guard refuses one that holds something shaped like a key, the email of an account in magpie, or a passage of session text a tool read: a passage of 64 characters or more is always found, a shorter one may be. The guard does not stop other data the assistant read, such as project folders, key, account and provider names, usage figures, or session text that is shorter or reworded, and the assistant also reads untrusted text (session conversations, fetched pages) that could steer what it writes; turn the option on only when you accept that. The fetch tool connects only to public addresses.

## Service security

- The local service listens on `127.0.0.1` only and answers only requests whose `Host` is `127.0.0.1:<port>` or `localhost:<port>`.
- The service accepts cross-origin requests only from magpie's sandboxed page (origin `null`) or its own address, and refuses requests from other websites.
- Data and action endpoints require a random token handed only to the page the service renders. The service keeps it in its cache directory with file mode `0600`, so an open page keeps working when magpie restarts the service, and replaces it at start once it is 7 days old or when other users can read the file.
- AI-proposed configuration changes run only after the user confirms them.
- Requests that change configuration (confirming an AI-proposed change, testing or saving settings) are POST requests that carry the token in their body rather than in the address. They are plain text requests with no header of their own, so the browser sends no preflight, which an authenticating proxy such as Cloudflare Access would refuse. Where the page cannot make such requests and loads pages instead, a confirmation answers with a redirect to the page without it, so reloading or going back does not repeat it, and the settings go through magpie's window, sent only to the origin that magpie names in the page's address.

## Troubleshooting

| Symptom                                              | Cause                                                                                                                                                     | Fix                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The page says the Insights service is not responding | The plugin host did not start the service, the service stopped and waits to be restarted (5 seconds to 5 minutes), or the port is used by another program | The page keeps trying, at intervals that double up to a minute, and opens once the service answers. Run `lsof -nP -iTCP:4311 -sTCP:LISTEN` to see what holds the port; turn the plugin off and on again in magpie's Plugins page, or set another `port` in the plugin options |
| Gateway key limits ask for a key or fail to load     | No admin key, or the key lost admin rights                                                                                                                | Create an admin key as shown in Configuration and enter it in Settings                                                                                                                                                                                                        |
| The gateway key list shows only one key's data       | The key used for a remote magpie is limited by models, accounts, or budget                                                                                | Use an unrestricted key with admin scope `any`                                                                                                                                                                                                                                |
| The page shows "Failed to read usage from magpie"    | magpie's gateway is unreachable, or `url` is wrong                                                                                                        | Check that magpie runs and `url` is reachable; the service retries every 20 seconds while the page is in use                                                                                                                                                                  |
| A view or the AI lacks some data without saying why  | A read of magpie the service can do without failed, and the view shows what it has                                                                        | Start magpie with `MAGPIE_INSIGHTS_DEBUG=1` in its environment: the service then writes a line to magpie's log for each such failure, saying what it read and why it failed                                                                                                   |

## Development

Repository layout:

- `src/ui/`: the page (React and TypeScript).
- `src/server/`: the local service (entry `main.ts`).
- `src/plugin/`: the entry magpie's plugin host loads.
- `src/shared/`: constants, types, and translations shared by both.
- `page/`: the launch page magpie shows first.
- `tests/`: unit tests and a browser end-to-end suite.

Commands (Node.js 26 or later, pnpm):

- `pnpm install`
- `pnpm run dev`: rebuilds on change.
- `pnpm run build`: builds `dist/` with esbuild.
- `pnpm run check`: runs Biome (lint and format), the TypeScript typecheck, the build, and the unit tests. Two of them run the built service under Bun: `$BUN`, else the Bun magpie downloaded, else `bun` on `PATH`; without one they are skipped. One of the two, `tests/budget.test.mjs`, loads 1.1 million synthetic records over 365 days and checks the load time, each view's build time and size, the size of the filter option lists, the resident memory at ready and at its peak, and the JS heap against the budgets at the top of the file.
- `pnpm run test:e2e`: runs the end-to-end suite in a local headless Chrome (set `CHROME_PATH` if Chrome is not in a standard location).
- `pnpm run eval <model>`: asks a model of the local gateway about twenty questions, three times each, through the assistant's own prompt, tools and loop, and prints how often each answer was right beside the model's previous result. The magpie the questions are about is made up and no action card is confirmed, but the model requests are real and billed. Run it before and after changing the prompt or a tool's description; question ids after the model, separated by commas, ask only those.

magpie loads `dist/index.mjs`, which starts `dist/server.mjs`; run `pnpm run build` after changing `src/`. When you add a plugin folder by path, magpie restarts its plugin host whenever files in that folder change.

For interface text, the English text is the key passed to `t()` from `src/shared/i18n.ts`, and Chinese translations live in `src/shared/i18n-zh.ts`. `tests/i18n.test.mjs` fails when a string lacks a Chinese translation, when the dictionary has unused entries, or when Chinese appears in `src/` outside the dictionary.

On every push to `main` and every pull request, CI runs `pnpm run check` with Bun 1.4.5 and `pnpm run test:e2e` on Linux. A separate workflow runs `pnpm run test:e2e` on macOS, where magpie's desktop window draws the page, once a day and when started by hand; nothing waits on it, because GitHub's macOS runners can be unavailable for long stretches.

To create a release, push a tag `vX.Y.Z` equal to the version in `package.json`. CI runs the checks, attaches the packed tarball to a GitHub Release, and publishes to npm through trusted publishing, so no npm token is stored; npmjs.com must name this repository and `ci-release.yml` as the package's trusted publisher.

## Limits

- History older than 366 days is not shown.
- Export is copy-only (no file download in the plugin sandbox).
- Interface languages are English and Simplified Chinese.
- AI assistant configuration changes need an admin key or a local magpie CLI; without either, the assistant is read-only and suggests `magpie ...` commands instead. With a remote `url`, changes need the admin key, and those the management API has no call for are not offered.
- Images can be attached only where the page reaches its service directly. Where it loads pages instead (behind a sign-in proxy such as Cloudflare Access), the image button is off, and images already in a conversation show as placeholders.

## License

MIT. See [LICENSE](../LICENSE).
