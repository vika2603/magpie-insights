# Writing a magpie command

What `--help` leaves out or gets wrong. Checked against magpie 0.1.5959. Read the help of a form first: run_magpie ["provider", "rpm", "--help"].

## Forms the help does not list

- `gateway-key aliases <id> [none | <name>=<provider>/<model> …]`, where a target may be `group/<id>`
- `gateway-key tier <id> [follow|standard|fast|ultrafast]`
- `gateway-key routing <id> [follow|smart|order|drain|pace-drain|rotate|usage|pace|weight|free|fast|cheap|expiring|free-cheap|fit]`
- `gateway-key redact <id> [follow|on|off]`
- `group template` also takes plan, fast and even
- `settings set groupSink|groupFirstToken|groupPatience <value>`: the defaults every routing group follows

With the id alone, the first four print the value now.

No command turns a gateway key on or off, renames one, pauses or removes one key of a provider, sets a provider's stickiness, or switches or orders routing groups. These are calls of the management API: read_guide management-api.

## How names are matched

| Thing                          | Taken as                                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| Gateway key                    | its id only, exact: `gateway-key list`                                                                        |
| Account group                  | id or name, `@` optional                                                                                      |
| Provider                       | id, then name                                                                                                 |
| Account in `provider` commands | name, alias or id; for a provider with keys, the key's id or name                                             |
| Account in `accounts` commands | alias, then full name, then email                                                                             |
| Routing group                  | id, `group/<id>`, then name                                                                                   |
| Model                          | `provider/model`                                                                                              |
| Agent, profile                 | exact id or name                                                                                              |
| Usage window                   | its full name, "5 hours", "7 days", "Weekly"; never `5h`, which matches nothing and is saved without an error |

## Several values

- As separate words, never with commas: gateway-key aliases and mcp, provider account-models and auto-include, group auto skip.
- As one value with commas: `group set` models=, fast=, classifier=, weight=<member>=<n>,…; `provider set` models=; the agents of library commands; list values of `settings set`.
- Every form replaces the whole list. Only `group set <id> models+=…` and `models-=…` edit in place.

## Clearing a value

| Setting                               | Word                                                                                                                                                                                                      |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| gateway-key mcp                       | `all` lifts the restriction, `none` allows nothing                                                                                                                                                        |
| gateway-key aliases                   | `none`                                                                                                                                                                                                    |
| gateway-key tier, routing, redact     | `follow`                                                                                                                                                                                                  |
| provider budget, queue, refresh-every | `off`                                                                                                                                                                                                     |
| provider at-once                      | `default`                                                                                                                                                                                                 |
| provider account-models               | `all`                                                                                                                                                                                                     |
| provider set, a value                 | `key=` with nothing after it, for models=, context=, patience=, routing=                                                                                                                                  |
| provider set, a choice                | `default` for codex, image-files, flex, upstream-providers, prompt, additional-tools, errors, stream, user-agent, compaction; `no` for search and free; `yes` for fallback-for-others; `0` for max-images |
| group set                             | `key=` with nothing after it, except `listed=yes`, `review=none`, `stays=auto` and `effort=agent`; models= cannot be empty                                                                                |
| model wire, id, api                   | the word `reset`; model tier: `usual`                                                                                                                                                                     |
| settings                              | `settings reset <key>`                                                                                                                                                                                    |

## Units

- A bare number is minutes in a provider's quota-rest and rest-cap, and seconds in first-token, a queue's wait and patience (at most 4 minutes).
- `provider budget` takes US dollars, or `140cny`. A price rate is a multiplier, such as 0.8.

## Mistakes to avoid

| Wrong                                                                      | Right                                                                                                          |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `provider set <id> routing=cheap` (also expiring, free-cheap, fit, manual) | those are a group's; a provider takes smart, order, rotate, usage, pace, weight, free, fast, drain, pace-drain |
| `provider set <id> stays=…`                                                | `stays=` is a group's; a provider's is the call provider/affinity                                              |
| `save <name>` for a name in use                                            | it writes over that profile; look at `profiles` first                                                          |
| `gateway-key kinds <id> on`                                                | `all` or `chat`                                                                                                |
| `magpie <agent> <word>` to look                                            | it sets the agent's model to that word; `agents` shows every agent                                             |
