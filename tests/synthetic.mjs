// A saved copy of synthetic records for the budget test and measurements, written day by day so that
// millions of records never sit in memory at once. Its shape follows a heavy real copy (sessions,
// subagents and models per day, active hours, shares of gateway rows, failures, cache writes and
// timings); every value is made up.
import fs from "node:fs";
import { SegmentStore } from "../src/server/ledger/store.ts";
import { RowTable } from "../src/server/ledger.ts";

const DAY = 86400000;

/** A seeded generator, so every run writes the same records. */
export function random(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const AGENTS = Array.from({ length: 11 }, (_, i) => [`agent-${i}`, `Agent ${i}`]);
const PROVIDERS = Array.from({ length: 13 }, (_, i) => [`provider-${i}`, `Provider ${i}`]);
const ERRORS = Array.from({ length: 108 }, (_, i) => `upstream error ${i}: request failed`);
const ERROR_TYPES = Array.from({ length: 12 }, (_, i) => `error_type_${i}`);
const ENDPOINTS = Array.from({ length: 33 }, (_, i) => `/v1/endpoint-${i % 6} → /upstream/${i}`);
const STOPS = ["end_turn", "tool_use", "max_tokens", "stop", "length", "content_filter", "pause", "refusal"];
const EFFORTS = ["low", "medium", "high", "xhigh", "minimal", "max", "auto"];
const PURPOSES = Array.from({ length: 12 }, (_, i) => `purpose-${i}`);
const TIERS = ["default", "priority", "flex", "scale"];

/** Statuses of gateway rows by the share of rows below each bound; session-file rows have none. */
const STATUSES = [
  [0.972, 200],
  [0.989, 499],
  [0.994, 502],
  [0.996, 400],
  [0.997, 404],
  [0.998, 429],
  [0.999, 403],
  [1, 500],
];

/**
 * Writes `rows` synthetic records over the `days` days up to `now` into a saved copy at `dir` of
 * `source`, dated by `clock`, and returns the number written.
 */
export async function writeSyntheticStore(dir, { rows, days, now, source = "local", clock, seed = 20261204 }) {
  const rnd = random(seed);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  // Skewed toward the first entries, as a few sessions and models take most rows.
  const skewed = (list) => list[Math.floor(rnd() ** 2.2 * list.length)];
  const errorOf = (failed, canceled) => {
    if (canceled) return "the agent canceled the request";
    return failed ? skewed(ERRORS) : "";
  };
  const errorTypeOf = (failed, canceled) => {
    if (failed) return skewed(ERROR_TYPES);
    return canceled ? "agent_canceled" : "";
  };
  const accessOf = (gateway, keyed) => {
    if (!gateway) return "";
    return keyed ? "api" : "subscription";
  };
  const sourceOf = () => {
    if (rnd() < 0.9) return "log";
    return pick(["reported", "probe", "mcp", "search"]);
  };
  const store = new SegmentStore(dir, source, () => {});
  fs.mkdirSync(dir, { recursive: true });
  const lastDay = Math.floor(now / DAY);
  const firstDay = lastDay - days + 1;
  // Volumes by weekday and noise, scaled to `rows` in all.
  const weights = Array.from({ length: days }, (_, k) => {
    const weekend = (firstDay + k + 4) % 7 >= 5;
    return (weekend ? 0.45 : 1) * (0.4 + rnd() * 1.2);
  });
  const scale = rows / weights.reduce((a, b) => a + b, 0);
  let written = 0;
  let sessionSeq = 0;
  let subSeq = 0;
  let route = 1;
  for (let k = 0; k < days; k++) {
    const day = firstDay + k;
    const n = k === days - 1 ? rows - written : Math.round(weights[k] * scale);
    if (n <= 0) continue;
    // What the day's rows draw on: models rotate through 114 over the year. A row's agent, provider,
    // account, keys, model, effort, endpoint, source and stop reason come as one of a few setups,
    // as real rows do: a session or subagent keeps its setup.
    const base = Math.floor((k / days) * 100);
    const models = Array.from({ length: 8 }, (_, j) => `model-${base + ((j * 3 + Math.floor(rnd() * 4)) % 14)}`);
    const agents = [skewed(AGENTS), pick(AGENTS)];
    const setups = Array.from({ length: 4 + Math.floor(rnd() * 4) }, (_, j) => {
      // About 40% of rows go through the gateway, as in the real copy.
      const gateway = j === 0 || j === 4;
      const keyed = gateway && rnd() < 0.3;
      const model = models[j % models.length];
      const provider = PROVIDERS[(k + (j % 2)) % PROVIDERS.length];
      const [agent, agentName] = agents[j % 2];
      return {
        gateway,
        keyed,
        agent,
        agentName,
        provider: provider[0],
        providerName: provider[1],
        account: gateway && !keyed && rnd() < 0.25 ? `account-${k % 6}@example.com` : "",
        upKey: keyed ? `fp-${(k + Math.floor(rnd() * 2)) % 8}` : "",
        upKeyName: keyed && rnd() < 0.5 ? `Upstream key ${k % 3}` : "",
        access: accessOf(gateway, keyed),
        key: gateway ? "gateway-key-0" : "",
        keyName: gateway ? "Gateway key" : "",
        model,
        req: rnd() < 0.1 ? `${model}-latest` : model,
        effort: rnd() < 0.9 ? pick(EFFORTS) : "",
        ep: gateway ? pick(ENDPOINTS) : "",
        purpose: rnd() < 0.05 ? pick(PURPOSES) : "",
        tier: rnd() < 0.03 ? pick(TIERS) : "",
        source: gateway ? "" : sourceOf(),
        stop: rnd() < 0.3 ? pick(STOPS) : "",
      };
    });
    const hours = Array.from({ length: 15 }, () => Math.floor(rnd() * 24));
    const sessions = Array.from({ length: Math.max(3, Math.round(n / 270)) }, () => ({
      id: `session-${(sessionSeq++).toString(36).padStart(6, "0")}-${Math.floor(rnd() * 1e9).toString(36)}`,
      setups: Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => skewed(setups)),
      subs: Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => `sub-${(subSeq++).toString(36)}`),
      hour: pick(hours),
      span: 1 + Math.floor(rnd() * 3),
    }));
    const recs = [];
    for (let j = 0; j < n; j++) {
      const s = skewed(sessions);
      const sub = rnd() < 0.5 ? Math.floor(rnd() * s.subs.length) : -1;
      const p = s.setups[rnd() < 0.9 ? (sub + 1) % s.setups.length : Math.floor(rnd() * s.setups.length)];
      const hour = (s.hour + Math.floor(rnd() * s.span)) % 24;
      const t = day * DAY + hour * 3600000 + Math.floor(rnd() * 3600000);
      const gateway = p.gateway;
      const roll = rnd();
      const status = gateway ? STATUSES.find(([share]) => roll < share)[1] : 0;
      const canceled = status === 499;
      const failed = status >= 400 && !canceled;
      const input = Math.floor(10 ** (2 + rnd() * 3));
      const output = Math.floor(10 ** (1 + rnd() * 3));
      const priced = rnd() > 0.03;
      const cw = rnd() < 0.3 ? Math.floor(10 ** (2 + rnd() * 3.3)) : 0;
      const cr = Math.floor(10 ** (3 + rnd() * 3));
      recs.push({
        routeId: gateway ? route++ : 0,
        t,
        us: gateway ? Math.floor(rnd() * 1000) : 0,
        agent: p.agent,
        agentName: p.agentName,
        provider: p.provider,
        providerName: p.providerName,
        account: p.account,
        upKey: p.upKey,
        upKeyName: p.upKeyName,
        access: p.access,
        key: p.key,
        keyName: p.keyName,
        model: p.model,
        req: p.req,
        effort: p.effort,
        ep: p.ep,
        session: s.id,
        subagent: sub < 0 ? "" : s.subs[sub],
        purpose: p.purpose,
        tier: p.tier,
        source: p.source,
        stop: p.stop,
        in: input,
        out: output,
        cr,
        cw,
        reasoning: rnd() < 0.7 ? Math.floor(output * rnd()) : 0,
        upBytes: gateway ? Math.floor(10 ** (4 + rnd() * 2)) : 0,
        upSys: gateway && rnd() < 0.8 ? Math.floor(10 ** (3 + rnd())) : 0,
        upTools: gateway && rnd() < 0.8 ? Math.floor(10 ** (3 + rnd())) : 0,
        cost: priced ? (input * 3 + output * 15 + cr * 0.3 + cw * 3.75) / 1e6 : 0,
        priced,
        status,
        err: errorOf(failed, canceled),
        errType: errorTypeOf(failed, canceled),
        rejected: false,
        handedOn: false,
        tries: gateway && rnd() < 0.003 ? 2 : 0,
        ms: Math.floor(10 ** (3 + rnd() * 2)),
        ttft: gateway || rnd() < 0.2 ? Math.floor(10 ** (2.5 + rnd() * 1.5)) : 0,
        queued: 0,
        canceled,
        served: status === 200 && j % 40 === 0 ? "another-model" : "",
      });
    }
    recs.sort((a, b) => a.t - b.t);
    const tb = new RowTable();
    tb.clock = clock;
    tb.append(recs);
    written += n;
    await store.write(
      tb,
      [day],
      () => null,
      { savedAt: now, oldest: "", missing: [], clock, rows: written },
      () => false,
    );
  }
  const first = new Date(firstDay * DAY + (clock.offset ?? 0) * 60000).toISOString().slice(0, 10);
  const index = JSON.parse(fs.readFileSync(`${dir}/index.json`, "utf8"));
  fs.writeFileSync(`${dir}/index.json`, JSON.stringify({ ...index, oldest: first }));
  return written;
}
