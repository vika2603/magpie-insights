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

## Commands that wait or ask

- `accounts add <agent>` opens the vendor's sign-in page in the browser of magpie's own computer and waits up to 5 minutes for the user to finish there: say so in `reason`.
- A question gets no answer, so give the option that answers it: `uninstall --yes`, `agents uninstall <agent> --yes`, `accounts import … --yes`.
- `-` stands for a key the user types on the card: `provider add <preset> -`, `provider add <name> url=… key=-`, `provider key <id> -`, `provider keys <id> add -`, `gateway-key add|rotate <name> --key -`, `search add <api> -`.
- `backup <file>` and `restore <file>` ask the user for the passphrase on the card. The file is on magpie's own computer; a name without a folder is in the home folder.
- Turning sync on: `webdav on <address> user=… password= passphrase=`, with nothing after those two, has the card ask for both. s3 and azure have `secret=` and github `token=` in place of `password=`; drive, in newer versions, takes `passphrase=` alone and opens Google's sign-in page. Leave one out where magpie already has it.
- Another command whose help says it asks for a key, a password or a passphrase: name them in `asks`, as for `plugin login <provider> <method>` with a method that takes an API key. Give the method, as a question of which one gets no answer.
- `daemon restart`, `update`, `restore`, `lan on` and adding or removing a plugin can restart magpie, which ends the reply: do the rest first.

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
