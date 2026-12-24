// A stand-in for the magpie CLI and gateway in tests of the provider and model tools: a shell script that answers
// fixed commands with output shaped as magpie 0.1.5550 prints it (names, accounts and keys made up), records every
// call, and fails on any other command; and a Magpie whose HTTP reads are answered from a map.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Magpie } from "../src/server/magpie.ts";

/** A raw provider key, which no tool result or card may hold. */
export const RAW_KEY = "sk-live-0123456789abcdefghijKLMN";

/**
 * A magpie CLI that answers `answers[args joined by spaces]`: a string is printed on stdout, `{ err }` on stderr with
 * exit status 1. `calls()` lists the commands run, in order. With `helpFrom`, an installed magpie, it answers --help as
 * that one does.
 */
export function fakeMagpieCli(t, answers, helpFrom = "") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-catalog-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "calls.log");
  const cases = Object.entries(answers).map(([cmd, out], i) => {
    const file = path.join(dir, `${i}.txt`);
    const err = typeof out === "object";
    fs.writeFileSync(file, `${err ? out.err : out}\n`);
    const pattern = `'${cmd.replace(/'/g, "'\\''")}'`;
    return `  ${pattern}) cat "${file}"${err ? " >&2; exit 1" : ""} ;;`;
  });
  const bin = path.join(dir, "magpie");
  fs.writeFileSync(
    bin,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> "${log}"`,
      'case "$*" in',
      ...cases,
      ...(helpFrom ? [`  *--help) exec "${helpFrom}" "$@" ;;`] : []),
      '  *) echo "magpie: no fixture for: $*" >&2; exit 1 ;;',
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
  return { bin, calls };
}

/** A local Magpie whose GETs are answered by `routes[path]` (a value is sent as JSON with 200); 404 otherwise. */
export function stubMagpie(routes = {}, { key = "", url = "" } = {}) {
  const seen = [];
  const get = async (u, headers) => {
    const p = new URL(u).pathname;
    seen.push({ path: p, auth: headers.Authorization || "" });
    if (!(p in routes)) return { status: 404, text: JSON.stringify({ error: "not here" }) };
    return { status: 200, text: JSON.stringify(routes[p]) };
  };
  const post = async () => ({ status: 500, text: JSON.stringify({ error: "no changes in tests" }) });
  const magpie = new Magpie({ url, key, get, post });
  return { magpie, seen };
}

export const PROVIDERS_TEXT = [
  "  Relay         relay-2   relay.example.net          ○ switched off                        59 of 59 models · fetched Dec 1     magpie provider on relay-2  ← Claude Code",
  "  Relay         relay-1   relay.example.com          ● sk-…KLMN                            3 of 5 models · fetched just now  ← Harness",
  "  ChatGPT       codex     chatgpt.com                ● signed in as dev@example.com        2 of 2 models · fetched 55m ago",
].join("\n");

/** `magpie provider show relay-1`, with lines that hold credentials, which no result may pass on. */
export const RELAY_SHOW = [
  "  Relay  relay-1",
  `  chat       https://user:hunter2@relay.example.com/v1?token=${RAW_KEY}`,
  "  responses  https://relay.example.com/v1",
  `  key        ${RAW_KEY}`,
  `  header     X-Api-Key=${RAW_KEY}`,
  "  proxy      http://bob:pa55word@proxy.example.com:8080",
  "  refresh    every 10m  the gateway fetches its list by itself",
  "  models     3 exposed of 5 from relay.example.com · fetched just now",
  "  not shown  relay-1/old-a, relay-1/old-b · best in family: an older one of its family · magpie provider models relay-1 +<model> exposes one",
  "             relay-1/claude/claude-opus-5-5  Claude Opus 5.5",
  "             relay-1/gpt-6-sol  GPT-6-Sol",
  "             … 1 more",
  "  used by    Harness",
].join("\n");

export const CODEX_SHOW = [
  "  ChatGPT  codex",
  "  responses  https://chatgpt.com/backend-api/codex",
  "  billing    plan",
  "  account    dev@example.com  prolite  from codex's own sign-in",
  "  models     2 exposed of 2 from chatgpt.com · fetched 55m ago",
  "             codex/gpt-6-sol  GPT-6-Sol",
  "             codex/gpt-6-terra  GPT-6-Terra",
].join("\n");

export const RELAY2_SHOW = [
  "  Relay  relay-2",
  "  chat       https://relay.example.net/v1",
  "  models     1 exposed of 1 from relay.example.net · fetched Dec 1",
  "             relay-2/claude/claude-opus-5-5  Claude Opus 5.5",
].join("\n");

export const GROUPS_TEXT = [
  "  Opus anywhere      group/opus     smart                  relay-1/claude/claude-opus-5-5 · relay-2/claude/claude-opus-5-5 (not served: Relay is off)  ← Claude Code",
  "  GPT                group/gpt      order                  codex/gpt-6-sol",
  "",
  "  found groups are off · magpie group auto on brings them back",
].join("\n");

/** Per-provider settings of codex, a subscription, as their read forms print them. */
export const CODEX_SETTINGS = {
  "provider account-cap codex": "dev@example.com · no cap: used to 100%",
  "provider pool codex": [
    "1. on  dev@example.com · no cap: used to 100%",
    "stop at caps · off: at the caps, a request goes on to the fallbacks (none set, so it is answered 429)",
    "check usage near the cap · off: routing goes by the last reading, read again each minute",
  ].join("\n"),
  "provider account-weight codex": "dev@example.com · weight 1",
  "provider account-concurrency codex": "dev@example.com · no limit at once",
  "provider rpm codex": "ChatGPT · each account or key: no limit on requests a minute",
  "provider sessions codex": "ChatGPT · each account or key: no limit on conversations at once",
  "provider first-token codex": "ChatGPT · each streamed reply: no first-token wait of its own",
  "provider quota-rest codex":
    "ChatGPT · a key out of its allowance, with no word of when it is back, sits out 15 minutes (magpie's own)",
  "provider rest-cap codex":
    "ChatGPT · a key or account that keeps failing sits out at most 10 minutes, 30 when rate limited (magpie's own)",
  "provider spend-cap codex": {
    err: "magpie: ChatGPT is a subscription: a spend cap is for an API key (an account's cap is a share of its usage windows, magpie provider account-cap)",
  },
};

/** Per-provider settings of relay-1, a provider of API keys; a key's line starts with the key as magpie masks it. */
export const RELAY_SETTINGS = {
  "provider spend-cap relay-1": `${RAW_KEY} 70a958ae69 · no spend cap`,
  "provider spend-cap relay-1 70a958ae69": `${RAW_KEY} 70a958ae69 · no spend cap`,
  "provider rpm relay-1": "Relay · each account or key: at most 30 requests a minute",
  "provider account-concurrency relay-1": `${RAW_KEY} 70a958ae69 · at most 4 at once (its own)`,
  "provider account-cap relay-1": {
    err: "magpie: Relay has keys with no usage windows magpie reads, not subscription accounts with windows to cap",
  },
};

/** /v1/models as the gateway answers it (fields as magpie 0.1.5550 lists them; prices per token). */
export const V1_MODELS = {
  data: [
    {
      id: "group/opus",
      display_name: "Opus anywhere",
      context_length: 600000,
      max_output_tokens: 128000,
      modalities: { input: ["text", "image"], output: ["text"] },
      pricing: {
        prompt: "0.000004",
        completion: "0.00002",
        input_cache_read: "0.0000002",
        input_cache_write: "0.000005",
      },
      reasoning_levels: ["low", "medium", "high"],
    },
    {
      id: "relay-1/claude/claude-opus-5-5",
      display_name: "Claude Opus 5.5",
      context_length: 600000,
      max_output_tokens: 128000,
      modalities: { input: ["text", "image"], output: ["text"] },
      pricing: {
        prompt: "0.000004",
        completion: "0.00002",
        input_cache_read: "0.0000002",
        input_cache_write: "0.000005",
      },
    },
    { id: "relay-1/gpt-6-sol", display_name: "GPT-6-Sol", context_length: 272000 },
    { id: "relay-1/deepseek-v4", display_name: "DeepSeek V4", context_length: 128000 },
  ],
};
