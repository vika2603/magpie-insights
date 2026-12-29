import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { ConfigStore } from "../../src/server/config.ts";
import { LastSeen } from "../../src/server/lastSeen.ts";
import { Ledger } from "../../src/server/ledger.ts";
import type { AccountRecord, Magpie, RawRequestRow } from "../../src/server/magpie.ts";
import { Review } from "../../src/server/review.ts";
import { createServer } from "../../src/server/server.ts";
import { DARK_TK, makeMockRows, makeStubMagpie } from "./fixtures.ts";
import { clearErrors, consoleErrors, evalIn, goto, pageErrors, setViewport, tmpDir, waitFor } from "./harness.ts";
import { shot } from "./helpers.ts";

const MIN = 60_000;

/** `n` requests over the last three days, each as `make` changes it. */
const requests = (n: number, make: (i: number) => Partial<RawRequestRow>): RawRequestRow[] =>
  Array.from({ length: n }, (_, i) => ({
    ...makeMockRows()[0],
    t: new Date(Date.now() - (3 + (i * 70 * 60) / n) * MIN).toISOString(),
    route_id: 1 + i,
    ...make(i),
  }));

const NO_ACCOUNT = { providerAccount: "", access: "api" };
const apiKey = (id: string, label: string, on = true): AccountRecord => ({
  provider: "openai",
  providerName: "OpenAI",
  kind: "key",
  id,
  pin: `openai/${id}`,
  label,
  on,
});
const signedIn = (user: string): AccountRecord => ({
  provider: "claude",
  providerName: "Claude Code",
  kind: "account",
  id: user,
  pin: `claude/${user}`,
  user,
  label: user,
  on: true,
});
const refused = async () => {
  throw new Error("connect ECONNREFUSED 127.0.0.1:3425");
};

interface Edge {
  name: string;
  rows: RawRequestRow[];
  magpie: Record<string, unknown>;
  /** What a view has to say in this state, and what it must not, by view. */
  says?: Record<string, { yes?: RegExp; no?: RegExp }>;
}

const none = {
  quotas: async () => ({ data: [] }),
  accounts: async () => ({ data: [] }),
  gatewayKeys: async () => ({ keys: [] }),
};
const ACCOUNTS = "view=accounts&period=7d";
const TODAY = "view=overview&period=today";
const USAGE = "view=usage&period=7d";
/** Of quotas, which accounts without one have no figures for. */
const QUOTA_FIGURES = /Runs out first|Next to recover|None before its reset/i;
const EDGES: Edge[] = [
  {
    name: "nothing yet",
    rows: [],
    magpie: none,
    says: {
      [TODAY]: { yes: /No requests yet.*No accounts yet/s, no: /are fine|in flight/ },
      [USAGE]: { yes: /Send one through magpie/, no: /longer range|no request records before/ },
      [ACCOUNTS]: { yes: /No accounts yet/, no: QUOTA_FIGURES },
    },
  },
  {
    name: "accounts not used yet",
    rows: [],
    magpie: {
      ...none,
      accounts: async () => ({
        data: [apiKey("fp-main", "Main key"), apiKey("fp-off", "Spare", false), signedIn("a@b.c")],
      }),
    },
    says: {
      [TODAY]: { yes: /All 2 accounts are fine.*2 on · 1 off/s },
      [ACCOUNTS]: { yes: /2\s*\/ 2.*Main key.*Disabled\/removed \(1\)/s, no: QUOTA_FIGURES },
    },
  },
  {
    name: "API keys only",
    rows: requests(60, (i) => ({
      ...NO_ACCOUNT,
      provider: "openai",
      providerName: "OpenAI",
      providerKeyId: i % 3 ? "fp-main" : "fp-spare",
      model: "gpt-6.2-sol",
      session: "",
    })),
    magpie: {
      ...none,
      accounts: async () => ({ data: [apiKey("fp-main", "Main key"), apiKey("fp-spare", "Spare", false)] }),
    },
    says: {
      [TODAY]: { yes: /The costliest, Today.*Main key/s },
      [ACCOUNTS]: { yes: /1\s*\/ 1.*No failures/s, no: QUOTA_FIGURES },
    },
  },
  {
    name: "accounts without a quota",
    rows: requests(60, (i) => ({
      provider: "claude",
      providerName: "Claude Code",
      providerAccount: i % 2 ? "a@b.c" : "d@e.f",
    })),
    magpie: { ...none, accounts: async () => ({ data: [signedIn("a@b.c"), signedIn("d@e.f")] }) },
  },
  {
    name: "local models without a price",
    rows: requests(60, () => ({
      ...NO_ACCOUNT,
      provider: "ollama",
      providerName: "Ollama",
      model: "qwen4:8b",
      agent: "",
      agentName: "",
      callerKeyId: "",
      callerKeyName: "",
      session: "",
      effort: "",
      cost: 0,
      priced: false,
      unpriced: true,
      cache_read: 0,
      cache_write: 0,
      reasoning: 0,
      ttft_ms: 0,
    })),
    magpie: none,
    says: {
      [TODAY]: { yes: /No cost on record/ },
      [USAGE]: { no: /No data|cached context/ },
      "view=analysis&period=7d": { yes: /No cost on record/ },
    },
  },
  {
    name: "only failures",
    rows: requests(40, (i) => ({
      status: i % 2 ? 401 : 503,
      err: i % 2 ? "invalid api key" : "upstream overloaded",
      in: 0,
      out: 0,
      cache_read: 0,
      cache_write: 0,
      reasoning: 0,
      cost: 0,
      ttft_ms: 0,
    })),
    magpie: none,
  },
  { name: "one request", rows: requests(1, () => ({})), magpie: none, says: { [USAGE]: { no: /No data/ } } },
  {
    name: "magpie down",
    rows: requests(20, () => ({})),
    magpie: {
      quotas: refused,
      accounts: refused,
      gatewayKeys: refused,
      trace: refused,
      quotasHistory: refused,
      models: refused,
    },
    says: {
      [TODAY]: {
        yes: /Can't reach magpie.*Can't tell whether anything needs you/s,
        no: /Nothing needs you|in flight/,
      },
      [ACCOUNTS]: { yes: /Can't read magpie's account data/, no: /accounts ready/i },
      "view=ai": { yes: /Can't read magpie's models/ },
    },
  },
];

const VIEWS = [
  "view=overview&period=today",
  "view=overview&period=7d",
  "view=overview&period=all",
  "view=usage&period=today",
  "view=usage&period=7d",
  "view=usage&period=all",
  "view=analysis&period=7d",
  "view=analysis&period=7d&rows=hourOfDay&cols=weekday&metric=calls",
  "view=analysis&period=7d&rows=provider&levels=account,model&cols=none",
  "view=analysis&period=7d&metric=hitRate",
  "view=requests&period=7d",
  "view=requests&period=7d&mode=records",
  "view=requests&period=7d&mode=questions",
  "view=requests&mode=live",
  "view=accounts&period=7d",
  "view=anomalies&period=7d",
  "view=checks",
  "view=ai",
];

/** A free port, which the service has to know before it listens: it answers no other host. */
async function freePort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

/** Text no reader should see: a value the page or the service failed to word. */
const LEAKED = String.raw`/\b(?:NaN|undefined|null|Infinity)\b|\[object |Invalid Date|\{[a-zA-Z]+\}|[-−]0(?![.\d:])%?/`;

export function registerEdgesTests(): void {
  for (const edge of EDGES)
    test(`${edge.name}: every view says so without an error, a value left unworded, or anything past the page's side, wide and on a phone`, async () => {
      clearErrors();
      const dir = fs.mkdtempSync(path.join(tmpDir, "edge-"));
      const first = edge.rows.map((r) => String(r.t)).sort()[0];
      const series = first ? [{ time: first.slice(0, 10) }] : [];
      const magpie = Object.assign(makeStubMagpie(edge.rows), edge.magpie) as unknown as Magpie;
      const ledger = new Ledger({
        dir,
        source: "edge",
        page: async () => ({ rows: edge.rows, series }),
        accounts: () => magpie.accounts(),
      });
      await ledger.initial();
      const port = await freePort();
      const srv = createServer({
        magpie,
        ledger,
        port,
        source: "edge",
        aiModel: "",
        configStore: new ConfigStore({ file: path.join(dir, "config.json"), defaults: {} }),
        aiFile: path.join(dir, "ai-threads.json"),
        lastSeen: new LastSeen(path.join(dir, "last-seen.json")),
        review: new Review({ file: "", magpie, ledger: () => ledger, settings: () => ({ on: false, model: "" }) }),
        apiToken: "b".repeat(32),
        sessions: { bin: "" },
      } as unknown as Parameters<typeof createServer>[0]);
      await new Promise<void>((r) => (srv as http.Server).listen(port, "127.0.0.1", r));
      const wrong: string[] = [];
      try {
        for (const [width, height, lang, theme] of [
          [1316, 900, "zh", "light"],
          [390, 844, "en", `dark&tk=${encodeURIComponent(DARK_TK)}`],
        ] as const) {
          await setViewport(width, height, width < 500);
          for (const [k, view] of VIEWS.entries()) {
            await goto(`http://127.0.0.1:${port}/?${view}&lang=${lang}&theme=${theme}`);
            await waitFor(() =>
              evalIn<boolean>(
                `Boolean(document.querySelector("header.bar")) && !document.querySelector(".sk-body") && Boolean(document.querySelector(".view-stage"))`,
              ),
            ).catch(() => assert.fail(`${width} ${view}: never shown`));
            const { leaked, over, text } = await evalIn<{ leaked: string[]; over: number; text: string }>(`(() => {
              const text = document.body.innerText;
              return {
                leaked: text.split("\\n").filter((x) => ${LEAKED}.test(x)),
                over: document.documentElement.scrollWidth - innerWidth,
                text,
              };
            })()`);
            if (leaked.length) wrong.push(`${width} ${view}: ${JSON.stringify(leaked)}`);
            if (over > 1) wrong.push(`${width} ${view}: ${over}px sideways`);
            const { yes, no } = (lang === "en" && edge.says?.[view]) || {};
            if (yes && !yes.test(text)) wrong.push(`${view}: does not say ${yes}`);
            if (no?.test(text)) wrong.push(`${view}: says ${no}`);
            await shot(`edge-${edge.name.replaceAll(" ", "-")}-${width}-${String(k).padStart(2, "0")}`);
          }
        }
        assert.deepEqual(wrong, []);
        assert.deepEqual([pageErrors, consoleErrors], [[], []]);
      } finally {
        (srv as http.Server).closeAllConnections();
        await new Promise<void>((r) => (srv as http.Server).close(() => r()));
        await ledger.stop?.();
      }
    });
}
