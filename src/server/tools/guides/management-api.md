# Calls of magpie's management API

change_magpie takes one call as `call` and `body`; `calls` beside this text lists each with its fields. Checked against magpie 0.1.5959. A call needs the admin key in Insights' settings, and also reaches a magpie on another computer. Use a tool made for the change first, then a command, then a call.

## How to read `calls`

- After `:` or `=` comes what the field holds: text, number, flag (true or false), list (of texts), map (an object), or one of the words given. A list of words that ends in `|` also takes "", which goes back to the default.
- Every field is needed, except those after `?`: of these, send only the ones to change.
- A list or a map replaces the whole value. To add one entry, send the present ones with it.

## gateway-keys/

`key` is the key's id, exact, never its name.

- off-key keeps the key but refuses its requests; on-key takes them again. remove-key cannot be taken back.
- mcp-key: `<server>` or `<server>/<tool>`; [] allows all, ["-"] none.
- aliases-key: a map of the name clients ask for to `<provider>/<model>` or `group/<id>`; the key must be allowed the target; {} takes every alias off.
- kinds-key: whether the key's model list names image, video, embedding and rerank models too.
- tier-key, routing-key, redact-key: "" follows the request, the provider or group, and magpie's setting.
- move-key: `index` counts from 0.

## routing-groups/

- switch: on false keeps the group but serves nothing through it.
- arrange: `order` is every group's id; one left out goes last.
- update changes only the fields sent:
  - off: members switched off, not all of them. accounts: the accounts it uses; keys: the gateway keys that may use it; [] lifts either.
  - firstToken: seconds a member has for its first token before the next one is asked; 0 is the default for every group, -1 waits. patience: once every member failed for a passing reason, how many seconds more they are asked again, up to 240; 0 is the default, -1 off.
  - sink: an account or key rate limited while it has quota left goes behind the others; noSink: none does, whatever the default says.
  - effortMaps: for a member, the level asked for to the level sent: {"codex/gpt-6-sol":{"max":"xhigh"}}.
  - affinity: how long a conversation stays with the member and account that answered it; "" is automatic. redact: "follow" goes back to magpie's setting.
  - effort "auto" picks the level by the message and needs a classifier. intentSure is 0 to 1.
- show brings back a group magpie found and the user removed; refind gives a changed one back to magpie.

## provider/

`id` is the provider's id. `account` is an account's name or alias, or a key's id.

- affinity, sink: as for groups. usefirst: its keys or accounts go before other providers' where a group's smart routing weighs them together.
- agentaccount: the account one agent's requests go to; account "" lets it use every one.
- arrange: `accountOrder` lists every key id, or every account; the first must be on.
- accountmodels: [] serves every model. accountname: "" takes the alias off.
- budget: `spend` is {"usd": 20} or {"cny": 140}.
- keyownbalance: the balance to count down from. keybalancerefill: {"every": "month", "day": 1}.
- name, efforts, images: `model` without the provider's prefix; modelName "" and efforts [] go back to the default.

## keys/

One API key of a provider, not a gateway key. `id` is the provider, `ref` the key's id.

- use puts the key first. off with hours 0 lasts until it is turned on. The last key in use cannot be turned off or removed.
- weight counts only while the provider's routing is weight. protocol "" uses the key for every kind of request.
- A new key of a provider is added by the command `provider keys <id> add -`: the user types it on the card.

## login/

`agent` is the channel, such as codex or claude; `user` the account's full name, not its alias.

- off pauses an account; hours 0 lasts until it is turned on. The only account in use cannot be paused.
- forget-many signs accounts out of magpie: they have to sign in again.
