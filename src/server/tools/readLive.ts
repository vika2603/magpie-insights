// Read tools on magpie's state now: requests running and queued per account and key (get_concurrency), where a
// model's, a routing group's, a key's or a session's requests go and why (explain_routing), and magpie's logs over
// their whole kept history (search_magpie_log).

import fs from "node:fs";
import { listedForAi } from "../../shared/accountNames.ts";
import { HOUR, NONE_KEY } from "../../shared/constants.ts";
import { msg, t } from "../../shared/i18n.ts";
import type { RowTable } from "../ledger.ts";
import type { AccountLookup } from "../lookup.ts";
import { currentNames, loadLookup, resolveKey, traceAccount } from "../lookup.ts";
import type { ConcurrencySlot, TraceRoute } from "../magpie.ts";
import { DIMENSIONS, filterRows, isFailed, isProbe, isRejected, select } from "../stats.ts";
import { debugFallback, localStamp, maskDeep, maskKeys, safeErrorMessage } from "../util.ts";
import { fetchTrace, traceNames } from "../views/common.ts";
import { accounts } from "../views/index.ts";
import { findAgent } from "./agents.ts";
import { canRunCli, runMagpieCli } from "./cli.ts";
import type { CliGroupMember } from "./configCli.ts";
import { cliGatewayKeys, parseAgents, parseGroupShown } from "./configCli.ts";
import { readProviders, stateNotes } from "./providers.ts";
import { defineReadTool, viewContext } from "./read.ts";
import { disabledBy, parseDisabled } from "./readCatalog.ts";
import type { ReadToolSpec, ToolError } from "./types.ts";
import { toolSchema } from "./types.ts";

const MAX_ACTIVE = 25;
const MAX_SLOTS = 30;

/**
 * A lane of /v1/magpie/concurrency by the name the other tools give it. magpie names a lane by its provider alone, by
 * `provider#<upstream key id>` or by `provider@<account>`; a provider's own lane has no account.
 */
function slotAccount(lookup: AccountLookup, ref: string): { account: string; provider: string } {
  const at = ref.search(/[#@]/);
  if (at <= 0) return { account: "", provider: ref };
  const provider = ref.slice(0, at);
  const id = ref.slice(at + 1);
  const key = `${provider}/${id}`.toLowerCase();
  const info = lookup.byPin.get(key) || lookup.byUser.get(key);
  return { account: info?.human || info?.name || id, provider };
}

const slotOf = (v: ConcurrencySlot | undefined) => ({
  busy: v?.busy || 0,
  waiting: v?.waiting || 0,
  // magpie sends 0 for an account or key it caps at nothing.
  limit: v?.limit || null,
});

interface ConcurrencyResult {
  requests: number;
  waiting: number;
  active: unknown[];
  accounts: unknown[];
  keys: unknown[];
  [field: string]: unknown;
}

const getConcurrency = defineReadTool({
  name: "get_concurrency",
  kind: "read",
  label: msg("Read requests in flight and queues"),
  schema: toolSchema(
    "get_concurrency",
    `Read magpie's /v1/magpie/concurrency now: every request in flight with its phase and how long it has run, and per upstream account (or a provider as a whole, with no account) and per gateway key how many requests run (busy), how many wait for a slot (waiting) and the cap (limit; null when none is set). Phases: slot (waiting in a key's or account's queue for a concurrency slot), rpm (waiting for room in the minute's request limit), upstream (a try is out at the vendor, sent or streaming), redact (being masked); none when magpie does not say. Use it for "is it queued", "is an account or key at its limit now" and slowness that is not the upstream's. Requests carry their routeId, which find_requests takes once they end.`,
    { type: "object", properties: {} },
  ),
  async execute(_args, { magpie, ledger }): Promise<ConcurrencyResult | ToolError> {
    const [cc, tr, lookup] = await Promise.all([
      magpie.concurrency().catch((e: unknown) => ({ error: safeErrorMessage(e) })),
      fetchTrace(magpie, ledger),
      loadLookup(magpie),
    ]);
    if ("error" in cc)
      return { error: t("Unable to read {path}: {error}", { path: "/v1/magpie/concurrency", error: cc.error }) };
    const names = traceNames(ledger);
    const routes = new Map((tr?.routes || []).flatMap((r) => (r.id ? [[r.id, r] as const] : [])));
    const keyNames = new Map<string, string>();
    for (const r of routes.values()) if (r.callerKey) keyNames.set(r.callerKey, names.keyName(r));
    const active = (cc.active || [])
      .slice()
      .sort((a, b) => (b.ms || 0) - (a.ms || 0))
      .map((a) => {
        const r = a.route ? routes.get(a.route) : undefined;
        const tried = r?.tries?.[r.tries.length - 1]?.id || r?.order?.[0]?.who || r?.order?.[0]?.id || "";
        return {
          routeId: a.route || undefined,
          phase: a.phase || undefined,
          elapsedMs: a.ms || 0,
          started: a.started || undefined,
          agent: r ? names.agent(r) : a.agent || undefined,
          key: r ? names.keyName(r) : undefined,
          model: a.model || undefined,
          provider: a.provider || undefined,
          account: tried ? traceAccount(lookup, a.provider || "", tried).account : undefined,
          session: a.session || undefined,
          folder: r?.folder || undefined,
        };
      });
    const accountRows = Object.entries(cc.data || {})
      .map(([ref, v]) => {
        const { account, provider } = slotAccount(lookup, ref);
        return { ...(account ? { account } : {}), provider, ...slotOf(v) };
      })
      .sort((a, b) => b.busy + b.waiting - (a.busy + a.waiting));
    const keyRows = await Promise.all(
      Object.entries(cc.keys || {}).map(async ([id, v]) => ({
        key: keyNames.get(id) || (await resolveKey(id, magpie, ledger)).name,
        keyId: id,
        ...slotOf(v),
      })),
    );
    keyRows.sort((a, b) => b.busy + b.waiting - (a.busy + a.waiting));
    const notes: string[] = [];
    const cut = (what: string, n: number, max: number) => {
      if (n > max) notes.push(`${n - max} more ${what} are left out; the busiest are listed first.`);
    };
    cut("requests in flight", active.length, MAX_ACTIVE);
    cut("accounts", accountRows.length, MAX_SLOTS);
    cut("keys", keyRows.length, MAX_SLOTS);
    if (!keyRows.length)
      notes.push("No gateway key has a request running now, or none has a concurrency cap magpie counts.");
    return maskDeep({
      requests: cc.requests ?? active.length,
      waiting: cc.waiting ?? 0,
      toolCalls: cc.tools || undefined,
      active: active.slice(0, MAX_ACTIVE),
      accounts: accountRows.slice(0, MAX_SLOTS),
      keys: keyRows.slice(0, MAX_SLOTS),
      ...(notes.length ? { notes } : {}),
    });
  },
  summarize: (res) => t("{n} in flight · {waiting} waiting", { n: res.requests, waiting: res.waiting }),
});

/* ------------------------------ Routing ------------------------------ */

/** Provider of a member or model id: its first part, "nomi-1" of "nomi-1/claude/claude-opus-5-5". */
const providerOf = (id: string): string => (id.includes("/") ? id.slice(0, id.indexOf("/")) : "");

/** Whether one of a key's model entries (provider/model, provider/*, re:<regexp>) names `id`. */
function entryMatches(entry: string, id: string): boolean {
  if (entry === id) return true;
  if (entry.endsWith("/*")) return id.startsWith(entry.slice(0, -1));
  if (entry.startsWith("re:")) {
    try {
      return new RegExp(entry.slice(3)).test(id);
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * What a key's model scope says of `ids` (the model or group asked for and the group's members): null when the scope
 * is not known as a list.
 */
function modelScope(
  models: string[] | null | undefined,
  ids: readonly string[],
): { allowed: boolean; names: string[] } {
  if (!models?.length) return { allowed: true, names: [] };
  if (models.length === 1 && models[0] === "-") return { allowed: false, names: [] };
  const names = ids.filter((id) => models.some((e) => entryMatches(e, id)));
  return { allowed: names.length > 0, names };
}

const MAX_MEMBERS = 12;
const MAX_ACCOUNTS = 12;
const MAX_DECISIONS = 6;
const MAX_LIVE = 8;

interface RoutingResult {
  target: string;
  findings: string[];
  [field: string]: unknown;
}

/** What a tool asks the records for: a whole id (a group, a model with its provider), or a name any provider has. */
interface Asked {
  id: string;
  whole: boolean;
}

/** Rows of the last `hours` that asked for or were served `asked`, with the filters. */
function askedRows(tb: RowTable, now: number, hours: number, asked: Asked, filters: Record<string, string>) {
  const rows = select(tb, { start: now - hours * HOUR, end: now + 1 }, filters);
  const id = asked.id.toLowerCase();
  return filterRows(rows, (t, i) => {
    if (isProbe(t, i)) return false;
    const ids = [t.req.at(i), `${t.provider.at(i)}/${t.model.at(i)}`].map((x) => x.toLowerCase());
    return ids.some((x) => x === id || (!asked.whole && x.endsWith(`/${id}`)));
  });
}

const explainRouting = defineReadTool({
  name: "explain_routing",
  kind: "read",
  label: msg("Explain routing"),
  schema: toolSchema(
    "explain_routing",
    "Explain where requests for a model or routing group go and why, why a gateway key cannot use a model, or where a session's requests go now. Combines: the session's current route (/v1/magpie/route); the routing group's routing and members, each member's provider and whether it is served now (a member marked notServed still belongs to the group: its provider is off or does not offer the model); each provider's on/off state; the candidate accounts with their state, cooldown, quota used and limit-hit forecast; magpie's latest routing decisions for it (the account picked, those skipped and what held them); retries and fallbacks running now; the key's scope, switch and spent limits; magpie's own rejections of the key for it in the last 7 days, with their messages; and where its requests went over the last 24 hours, by account. findings sums up what stands out. magpie orders the candidates for each request: those that can answer (not paused, not held at their usage cap, set to serve the model), in the order of the provider's or group's routing; rate-limited ones last when Sink is on; then the provider's fallback models; resting accounts behind everything, still tried when they are the only one; and an account that already answered the conversation first, as Stays says. Per-provider account settings (pool order, weights, account caps, rpm) are not read here.",
    {
      type: "object",
      properties: {
        model: {
          type: "string",
          description:
            "The model as agents ask for it: provider/model, a model name, or group/<id> for a routing group",
        },
        group: { type: "string", description: "A routing group's id, the same as model=group/<id>" },
        key: { type: "string", description: "A gateway key ID or name: whether and why it can use the model" },
        agent: { type: "string", description: "An agent, such as claude or codex: its model setting and its requests" },
        session: { type: "string", description: "A session ID: the route its requests take now" },
      },
    },
  ),
  async execute(args, toolCtx): Promise<RoutingResult | ToolError> {
    const { magpie, ledger, bin } = toolCtx;
    const cli = canRunCli(toolCtx);
    const session = String(args.session ?? "").trim();
    const groupArg = String(args.group ?? "")
      .trim()
      .replace(/^group\//, "");
    const keyArg = String(args.key ?? "").trim();
    const agentArg = String(args.agent ?? "").trim();
    let target = groupArg ? `group/${groupArg}` : String(args.model ?? "").trim();
    if (!target && !session && !keyArg && !agentArg)
      return { error: t("Name a model, routing group, gateway key, agent or session") };
    const out: Record<string, unknown> = {};
    const findings: string[] = [];
    const notes: string[] = [];

    if (session) {
      const r = await magpie.sessionRoute(session).catch((e: unknown) => ({ error: safeErrorMessage(e) }));
      if ("error" in r) notes.push(`The session's route could not be read: ${r.error}`);
      else if (!r.route)
        findings.push(`magpie holds no current route for session ${session}: it has not sent a request lately.`);
      else {
        const rt = r.route;
        out.sessionRoute = {
          routeId: rt.id || undefined,
          time: rt.time,
          asked: rt.asked,
          askedEffort: rt.asked_effort || undefined,
          group: rt.group || undefined,
          model: rt.model,
          effort: rt.effort || undefined,
          tries: (rt.tries || []).map((x) => ({ model: x.model, effort: x.effort || undefined, done: x.done })),
          done: rt.done,
        };
        if (!target && rt.asked) target = rt.asked;
        if ((rt.tries || []).length > 1)
          findings.push(
            `The session's latest request took ${(rt.tries || []).length} tries: ${(rt.tries || []).map((x) => x.model).join(" → ")}.`,
          );
      }
    }

    const isGroup = target.startsWith("group/");
    const groupId = isGroup ? target.slice("group/".length) : "";
    const ctx = await viewContext({ period: "today" }, toolCtx);
    const cliOut = async (cmd: string[]): Promise<string | null> => {
      if (!cli) return null;
      const r = await runMagpieCli(cmd, { bin });
      return r.ok ? r.stdout : null;
    };
    const [tr, ac, lookup, names, groupText, listed, offered, disabledText, agentsText, events] = await Promise.all([
      fetchTrace(magpie, ledger),
      accounts(ctx),
      loadLookup(magpie),
      currentNames(magpie),
      // `group <x>` runs <x> as a verb when it is one (template, share, import …); `group show` only shows.
      isGroup ? cliOut(["group", "show", groupId]) : Promise.resolve(null),
      target ? readProviders(toolCtx) : Promise.resolve(null),
      target ? magpie.models().catch(debugFallback("read the gateway's model list", null)) : Promise.resolve(null),
      target ? cliOut(["model", "disabled"]) : Promise.resolve(null),
      agentArg ? cliOut(["ls"]) : Promise.resolve(null),
      target ? magpie.routeEvents().catch(debugFallback("read magpie's route events", null)) : Promise.resolve(null),
    ]);

    // The group: its routing and members, from the CLI (with why a member is not served), else the management API,
    // else the trace's latest route for it.
    let members: (CliGroupMember & { detail?: string })[] = [];
    let groupInfo: Record<string, unknown> | null = null;
    const shown = groupText ? parseGroupShown(groupText) : null;
    if (shown) {
      members = shown.members;
      groupInfo = {
        id: shown.id,
        name: shown.name,
        ...(shown.found ? { foundByMagpie: true } : {}),
        ...(shown.removed ? { removed: true } : {}),
        ...shown.fields,
      };
    } else if (isGroup && magpie.hasAdmin) {
      const res = await magpie
        .adminRead<{
          groups?: {
            id: string;
            name: string;
            members?: string[];
            routing?: string;
            affinity?: string;
            ready?: boolean;
          }[];
        }>("routing-groups")
        .catch(debugFallback("read magpie's routing groups", null));
      const g = res?.groups?.find((x) => x.id === groupId);
      if (g) {
        members = (g.members || []).map((m) => ({ model: m }));
        groupInfo = { id: g.id, name: g.name, routing: g.routing, stays: g.affinity, ready: g.ready };
      }
    }
    const traced = (tr?.routes || []).filter((r) => r.model === target || (isGroup && r.group?.id === groupId));
    if (isGroup && !groupInfo) {
      const g = traced[traced.length - 1]?.group;
      if (g) {
        members = (g.members || []).map((m) => ({ model: m }));
        groupInfo = { id: g.id, name: g.name, routing: g.routing || undefined, from: "magpie's trace" };
      } else
        notes.push(
          cli || magpie.hasAdmin
            ? `magpie has no routing group ${groupId}, or it could not be read.`
            : "The routing group could not be read: that needs the local magpie CLI or the plugin's admin key.",
        );
    }
    // Providers the target's requests can go to, and their state.
    const memberIds = members.map((m) => m.model);
    const providerIds = new Set((isGroup ? memberIds : [target]).map(providerOf).filter(Boolean));
    const asked = { id: target, whole: isGroup || (listed?.providers ?? []).some((p) => p.id === providerOf(target)) };
    const recent = target
      ? askedRows(ledger.rowsFor([{ start: Date.now() - 24 * HOUR, end: Date.now() + 1 }]), Date.now(), 24, asked, {})
      : null;
    if (recent) for (let k = 0; k < recent.idx.length; k++) providerIds.add(recent.tb.provider.at(recent.idx[k]));
    providerIds.delete("");
    const providers = (listed?.providers ?? []).filter((p) => providerIds.has(p.id));
    if (providers.length) out.providers = providers.map(({ models: _, ...p }) => p);
    if (listed?.error && providerIds.size) notes.push(`The providers' states could not be read: ${listed.error}`);
    for (const p of providers) if (!p.on) findings.push(`Provider ${p.id} gets no request: ${p.state}.`);
    notes.push(...stateNotes(providers));

    const disabledList = parseDisabled(disabledText ?? "");
    const disablerOf = (id: string) => disabledList.find((entry) => disabledBy(entry, id));
    // Why a member is not served: magpie calls any provider not in use "off", and says nothing of a disabled model.
    for (const m of members) {
      if (!m.notServed) continue;
      const p = providers.find((x) => !x.on && x.id === providerOf(m.model));
      const entry = disablerOf(m.model);
      if (p) m.notServed = `${p.name}: ${p.state}`;
      else if (entry) m.notServed = `disabled in magpie (matches "${entry}")`;
    }
    if (groupInfo) out.group = { ...groupInfo, members: members.slice(0, MAX_MEMBERS) };
    const notServed = members.filter((m) => m.notServed);
    if (notServed.length)
      findings.push(
        `${notServed.length === members.length ? `None of ${target}'s members is` : `${notServed.length} of ${members.length} members are not`} among the models magpie lists as served now: ${notServed.map((m) => `${m.model} (${m.notServed})`).join("; ")}.`,
      );

    const disabler = isGroup ? undefined : disablerOf(target);
    const unlisted = target.includes("/") && offered !== null && !offered.includes(target);
    if (disabler)
      findings.push(
        `${target} is disabled in magpie (matches "${disabler}"): the gateway refuses every request for it.`,
      );
    else if (unlisted && !isGroup && providers.some((p) => p.on && p.id === providerOf(target)))
      findings.push(
        `${target} is not in the gateway's general model list: at most some agents are offered it (inspect_models what=visibility with agent says whether one is). magpie still passes a request that names it on to the provider, which may refuse it.`,
      );

    // Candidate accounts of those providers.
    const candidates = ac.accounts.filter((a) => providerIds.has(a.provider));
    if (candidates.length) {
      out.accounts = candidates.slice(0, MAX_ACCOUNTS).map((a) => ({
        account: listedForAi(names, { id: a.id, account: a.account, alias: a.alias }),
        provider: a.provider,
        state: a.state || undefined,
        cooldownUntil: a.cooldownUntil || undefined,
        window: a.quota?.name || undefined,
        usedPct: a.quota && !a.quota.textOnly ? a.quota.used : undefined,
        resetsAt: a.quota?.resetsAt || undefined,
        limitHitAt: a.quota?.etaAt || undefined,
        recentErrors1h: a.recentErrors || undefined,
      }));
      if (candidates.length > MAX_ACCOUNTS)
        notes.push(`${candidates.length - MAX_ACCOUNTS} more candidate accounts are left out.`);
      const usable = candidates.filter((a) => a.state !== "disabled" && a.state !== "removed" && !a.cooldownUntil);
      if (!usable.length)
        findings.push(
          "Every candidate account is cooling down, switched off or removed: requests wait, fail or go to a fallback.",
        );
      for (const a of candidates)
        if (a.cooldownUntil) findings.push(`${a.alias || a.account} cools down until ${a.cooldownUntil}.`);
    }

    // magpie's latest decisions for it.
    const tn = traceNames(ledger);
    const accountOf = (provider: string | undefined, ref: string | undefined): string =>
      ref ? traceAccount(lookup, provider || "", ref).account : "";
    const byKey = (r: TraceRoute) => !keyArg || r.callerKey === keyArg || r.callerKeyName === keyArg;
    const byAgent = (r: TraceRoute) => !agentArg || (r.agent || "").toLowerCase().includes(agentArg.toLowerCase());
    // The key's own decisions when it has any; else every decision for the target shows how it is routed.
    const routes = (target ? traced : tr?.routes || []).filter(byAgent);
    const own = keyArg ? routes.filter(byKey) : routes;
    const decisions = (own.length || !target ? own : routes).slice(-MAX_DECISIONS).reverse();
    if (decisions.length)
      out.recentDecisions = decisions.map((r) => {
        const top = r.order?.[0];
        return {
          routeId: r.id,
          time: r.time,
          key: tn.keyName(r),
          agent: tn.agent(r),
          model: r.model,
          done: r.done,
          status: r.status || undefined,
          provider: r.provider || undefined,
          picked: top
            ? { account: accountOf(top.provider || r.provider, top.who || top.id), usedPct: top.used ?? undefined }
            : null,
          skipped: (r.left || []).slice(0, 4).map((l) => ({
            account: accountOf(l.provider || r.provider, l.who || l.id),
            usedPct: l.used ?? undefined,
            heldBy: l.heldBy || undefined,
          })),
          tries: (r.tries || []).length,
        };
      });
    else if (target) notes.push("magpie's trace holds no recent decision for it; it keeps only the latest requests.");

    // Tries running now that retried or fell back.
    const live = (events?.routes || []).filter(
      (e) =>
        (!target || e.model === target || memberIds.includes(`${e.provider}/${e.model}`)) &&
        ((e.attempt || 1) > 1 || e.fallback),
    );
    if (live.length)
      out.retryingNow = live.slice(0, MAX_LIVE).map((e) => ({
        time: e.time,
        agent: e.agent,
        provider: e.provider,
        model: e.model,
        attempt: e.attempt,
        fallback: e.fallback || undefined,
        phase: e.phase,
      }));

    // Where its requests went over the last day, by account.
    if (recent?.idx.length) {
      let answered = 0;
      let answeredAt = 0;
      const by = new Map<
        string,
        { account: string; provider: string; requests: number; failed: number; rejected: number; lastError: string }
      >();
      for (let k = 0; k < recent.idx.length; k++) {
        const i = recent.idx[k];
        const t0 = recent.tb;
        const id = DIMENSIONS.account.id(t0, i);
        let g = by.get(id);
        if (!g) {
          g = {
            account: DIMENSIONS.account.name(t0, i),
            provider: t0.provider.at(i),
            requests: 0,
            failed: 0,
            rejected: 0,
            lastError: "",
          };
          by.set(id, g);
        }
        const n = t0.weight(i);
        if (isRejected(t0, i)) g.rejected += n;
        else if (!t0.handedOn[i]) g.requests += n;
        if (isFailed(t0, i) && !isRejected(t0, i) && !t0.handedOn[i]) g.failed += n;
        if (!isFailed(t0, i) && !isRejected(t0, i) && !t0.handedOn[i]) {
          answered += n;
          answeredAt = t0.t[i];
        }
        const err = t0.errType.at(i) || t0.err.at(i);
        if (err) g.lastError = maskKeys(err).slice(0, 160);
      }
      out.last24h = [...by.values()]
        .sort((a, b) => b.requests + b.rejected - (a.requests + a.rejected))
        .slice(0, 10)
        .map((g) => ({ ...g, account: g.account || "(none)", lastError: g.lastError || undefined }));
      // What magpie lists as served can lag behind what it serves.
      if (answered && (unlisted || (members.length && notServed.length === members.length)))
        findings.unshift(
          `${answered} requests for ${target} were answered in the last 24 hours, the latest at ${localStamp(answeredAt, recent.tb.clock)}.`,
        );
    }

    // The key: its scope and switch, and magpie's own rejections of it.
    if (keyArg) {
      const key = await resolveKey(keyArg, magpie, ledger);
      const keyIds = [target, ...memberIds].filter(Boolean);
      const admin = ac.keys?.find((k) => k.id === key.id);
      if (admin) {
        const scope = modelScope(admin.models, keyIds);
        const spent = admin.limits.filter((l) => l.spent);
        out.key = {
          id: admin.id,
          name: admin.name,
          off: admin.off || undefined,
          models: admin.models?.length ? admin.models : "all",
          accounts: admin.accounts.length ? admin.accounts : "all",
          maxConcurrency: admin.maxConcurrency ?? undefined,
          spentLimits: spent.length ? spent.map((l) => ({ period: l.period, resets: l.reset })) : undefined,
          ...(target
            ? { modelScopeAllows: scope.allowed, matchedBy: scope.names.length ? scope.names : undefined }
            : {}),
        };
        if (admin.off) findings.push(`Gateway key ${admin.name} is switched off: magpie refuses all its requests.`);
        if (spent.length)
          findings.push(
            `Gateway key ${admin.name} has spent its ${spent.map((l) => l.period).join(", ")} limit: magpie refuses its requests until the reset.`,
          );
        if (target && !scope.allowed)
          findings.push(
            `Gateway key ${admin.name}'s model list does not name ${target}${memberIds.length ? " or any of its members" : ""}: magpie refuses it for this key.`,
          );
        if (admin.accounts.length)
          findings.push(`Gateway key ${admin.name} may use only these accounts: ${admin.accounts.join(", ")}.`);
      } else if (cli) {
        const listed = await cliGatewayKeys(bin);
        const row = listed.keys?.find((k) => k.id === key.id || k.name === keyArg);
        if (row) {
          out.key = row;
          if (row.state && row.state !== "enabled") findings.push(`Gateway key ${row.name} is ${row.state}.`);
          if (row.models === "none") findings.push(`Gateway key ${row.name} may use no model.`);
          if (row.access === "read-only") findings.push(`Gateway key ${row.name} is read-only: it uses no model.`);
          notes.push(
            "The key's scope comes from the magpie CLI's list, a summary; the plugin's admin key gives its full model and account lists.",
          );
        } else notes.push(`No gateway key ${keyArg} is listed.`);
      } else
        notes.push("The key's settings could not be read: that needs the plugin's admin key or the local magpie CLI.");
      // magpie's rejections of the key's requests for it: the reason magpie gave.
      const week = Date.now() - 7 * 24 * HOUR;
      const tb = ledger.rowsFor([{ start: week, end: Date.now() + 1 }]);
      const keyRows = target
        ? askedRows(tb, Date.now(), 7 * 24, asked, { callerKey: key.id || NONE_KEY })
        : select(tb, { start: week, end: Date.now() + 1 }, { callerKey: key.id || NONE_KEY });
      const rejected = filterRows(keyRows, (t0, i) => isRejected(t0, i) && !isProbe(t0, i));
      if (rejected.idx.length) {
        const last = rejected.idx[rejected.idx.length - 1];
        let n = 0;
        for (let k = 0; k < rejected.idx.length; k++) n += rejected.tb.weight(rejected.idx[k]);
        out.rejectionsLast7d = {
          count: n,
          last: localStamp(rejected.tb.t[last], rejected.tb.clock),
          status: rejected.tb.status[last],
          message: maskKeys(rejected.tb.err.at(last)).slice(0, 600) || undefined,
        };
        findings.push(
          `magpie refused ${n} of this key's requests${target ? ` for ${target}` : ""} in the last 7 days; the latest message says why.`,
        );
      }
    }

    if (agentArg) {
      const agents = parseAgents(agentsText ?? "");
      const agent = findAgent(agents, agentArg);
      if (agent) out.agent = agent;
      else
        notes.push(
          agents.length
            ? `magpie finds no agent ${agentArg} on this computer; it lists ${agents.map((a) => a.id).join(", ")}.`
            : "Agents' settings need the local magpie CLI.",
        );
    }
    if (notServed.length) notes.push("A member marked notServed still belongs to the group; it is not removed.");
    return maskDeep({
      target: target || undefined,
      ...out,
      findings,
      ...(notes.length ? { notes } : {}),
    }) as RoutingResult;
  },
  summarize: (res) =>
    res.target
      ? t("Routing of {target} · {n} {n:finding|findings}", { target: res.target, n: res.findings.length })
      : t("{n} {n:finding|findings}", { n: res.findings.length }),
});

/* ------------------------------ Log ------------------------------ */

/** A log `magpie log` lists: the app's (and the one before it), or that of `magpie serve` as a service or left running. */
export interface LogFile {
  path: string;
  source: "app" | "service";
  what: string;
}

/**
 * `magpie log`'s list: each log's path on a line of its own, what it is on the indented line after it. The app's log
 * is listed even before it exists, said "nothing yet", and is left out then.
 */
export function parseLogList(text: string): LogFile[] {
  const lines = text.split("\n");
  return lines.flatMap((line, k) => {
    const path = line.trim();
    if (!path || /^\s/.test(line) || !/^(?:\/|[A-Za-z]:\\)/.test(path)) return [];
    const what = (lines[k + 1] || "").trim();
    if (/nothing yet/.test(what)) return [];
    return [{ path, what, source: /^magpie serve\b/.test(what) ? ("service" as const) : ("app" as const) }];
  });
}

/** Bytes read back from the end of each log at most. */
const LOG_SCAN_BYTES = 32 << 20;
const LOG_LINE_CHARS = 400;
const LOG_LIMIT = 300;
/** Characters of JSON the matched lines of one answer take at most; the rest of a tool result is the other fields. */
const LOG_LINES_CHARS = 10000;

/** Go's log stamp, in this computer's local time: "2026/12/05 11:21:01 ". */
const LOG_STAMP = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2}) /;

const stampOf = (line: string): number | null => {
  const m = LOG_STAMP.exec(line);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : null;
};

interface LogLine {
  t: number;
  text: string;
  source: LogFile["source"];
}

/** A log's last LOG_SCAN_BYTES as lines, each with its time; a line without a stamp (a stack trace) has the one before's. */
async function readLog(file: LogFile): Promise<{ lines: LogLine[]; partial: boolean }> {
  const fh = await fs.promises.open(file.path, "r");
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - LOG_SCAN_BYTES);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    let text = buf.toString("utf8");
    if (start > 0) text = text.slice(text.indexOf("\n") + 1);
    let at = 0;
    const lines: LogLine[] = [];
    for (const raw of text.split("\n")) {
      if (!raw.trim()) continue;
      at = stampOf(raw) ?? at;
      if (at) lines.push({ t: at, text: raw, source: file.source });
    }
    return { lines, partial: start > 0 };
  } finally {
    await fh.close();
  }
}

const TIME_UNITS: Record<string, number> = { m: 60000, h: HOUR, d: 24 * HOUR };

/**
 * A `since` or `until`: <n>m, <n>h or <n>d before now, a date (its midnight), or a date and time, read in this
 * computer's local time unless it carries its offset (as the other tools write times). Throws when it is none of them.
 */
export function logTimeArg(v: unknown, now = Date.now()): number | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  const ago = /^(\d{1,5})\s*([mhd])$/.exec(s);
  if (ago) return now - Number(ago[1]) * TIME_UNITS[ago[2]];
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/.exec(s);
  const ms = m ? Date.parse(m[3] ? `${m[1]}T${m[2] || "00:00"}${m[3]}` : `${m[1]}T${m[2] || "00:00"}`) : Number.NaN;
  if (!Number.isFinite(ms))
    throw new Error(
      t("Unreadable time: {time}. Give <n>m, <n>h or <n>d ago, or a date and time such as 2026-12-05 14:30", {
        time: s,
      }),
    );
  return ms;
}

/** The local time zone's offset at `t`, as the other tools write it: "+08:00". */
function zoneOf(t: number): string {
  const off = -new Date(t).getTimezoneOffset();
  const a = Math.abs(off);
  return `${off < 0 ? "-" : "+"}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
}

const stampText = (t: number): string => {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} ${zoneOf(t)}`;
};

interface LogSearchResult {
  matched: number;
  lines: string[];
  [field: string]: unknown;
}

const searchMagpieLog = defineReadTool({
  name: "search_magpie_log",
  kind: "read",
  label: msg("Search magpie's log"),
  schema: toolSchema(
    "search_magpie_log",
    "Search the local magpie's logs over their whole kept history, not only the latest lines: the app's log and the one before it (rotated at 5 MiB), and the log of magpie serve when it runs as a service. Lines name gateway failures with their status and duration, provider model-list fetches, sign-in and quota events, restarts and plugin errors; they name no key, and any key-like text is masked. Give a filter and a time range around what you look for (such as a failed request's time from find_requests, a few minutes either side). Returns the newest matching lines in time order, each beginning with this computer's local time; when more match than fit, nextUntil is where to continue (until=nextUntil).",
    {
      type: "object",
      properties: {
        filter: {
          type: "string",
          description:
            'Text a line must hold, case-insensitive, such as a provider id, a model, a status ("failed: 429") or "gateway:"; several separated by | match any of them',
        },
        since: {
          type: "string",
          description:
            "Start of the range: <n>m, <n>h or <n>d ago (90m, 6h, 3d), or a date and time such as 2026-12-05 14:30 (local time) or with its offset as other tools give times",
        },
        until: { type: "string", description: "End of the range, in the same forms; default now" },
        source: {
          type: "string",
          enum: ["all", "app", "service"],
          description: "app: the desktop app's logs; service: magpie serve's; all (default): both",
        },
        limit: {
          type: "integer",
          description: `Matching lines returned, newest first, default 100, at most ${LOG_LIMIT}`,
        },
      },
    },
  ),
  async execute(args, { magpie, bin, ledger }): Promise<LogSearchResult | ToolError> {
    if (magpie.remote || !bin) return { error: t("Reading logs is only supported for a local magpie") };
    const now = Date.now();
    const since = logTimeArg(args.since, now);
    const until = logTimeArg(args.until, now) ?? now + 1;
    const source = String(args.source || "all");
    if (!["all", "app", "service"].includes(source))
      return { error: t("Unknown source: {source}. Use all, app or service", { source }) };
    const limit = Math.min(LOG_LIMIT, Math.max(1, Math.floor(Number(args.limit) || 100)));
    const words = String(args.filter ?? "")
      .split("|")
      .map((w) => w.trim().toLowerCase())
      .filter(Boolean);
    const listed = await runMagpieCli(["log"], { bin });
    if (!listed.ok) return { error: listed.stderr || t("Failed to read logs") };
    const files = parseLogList(listed.stdout).filter((f) => source === "all" || f.source === source);
    const notes: string[] = [];
    const read = await Promise.all(
      files.map(async (f) => {
        try {
          return { file: f, ...(await readLog(f)) };
        } catch (e) {
          notes.push(`${f.path} could not be read: ${safeErrorMessage(e)}`);
          return null;
        }
      }),
    );
    const logs = read.filter((x) => x !== null);
    // Every log's lines in time order; a rotated log's lines all come before its successor's.
    const all = logs.flatMap((x) => x.lines).sort((a, b) => a.t - b.t);
    const hits: LogLine[] = [];
    let matched = 0;
    for (let k = all.length - 1; k >= 0; k--) {
      const line = all[k];
      if (line.t >= until) continue;
      if (since !== null && line.t < since) break;
      const lower = line.text.toLowerCase();
      if (words.length && !words.some((w) => lower.includes(w))) continue;
      matched++;
      if (hits.length < limit) hits.push(line);
    }
    // The newest matches that fit, given oldest first as a log reads.
    const tagged = logs.some((x) => x.file.source === "service") && logs.some((x) => x.file.source === "app");
    const shown: string[] = [];
    let room = LOG_LINES_CHARS;
    for (const h of hits) {
      let text = maskKeys(h.text);
      if (text.length > LOG_LINE_CHARS) text = `${text.slice(0, LOG_LINE_CHARS)}…`;
      if (tagged) text = `[${h.source}] ${text}`;
      room -= JSON.stringify(text).length + 1;
      if (room < 0) break;
      shown.push(text);
    }
    const oldestShown = hits[shown.length - 1];
    if (matched > shown.length && oldestShown) {
      notes.push(
        `${matched - shown.length} earlier matching lines are left out; ask again with until=nextUntil for them (the lines of the oldest second shown come again), or narrow the filter or range.`,
      );
    }
    for (const x of logs)
      if (x.partial)
        notes.push(`Only the last ${LOG_SCAN_BYTES >> 20} MiB of ${x.file.path} were searched; older lines were not.`);
    if (!files.length) notes.push(`magpie lists no ${source === "all" ? "" : `${source} `}log on this computer.`);
    const first = all[0]?.t;
    if (since !== null && first !== undefined && since < first)
      notes.push(
        `The logs begin at ${stampText(first)}: nothing before then is kept, so a line not found before it may still have been written.`,
      );
    if (!matched && words.length)
      notes.push(
        "No line matches. Try a shorter filter (a provider id or a status alone) or a wider range before concluding nothing was logged.",
      );
    return {
      logs: logs.map((x) => ({
        path: x.file.path,
        source: x.file.source,
        from: x.lines.length ? localStamp(x.lines[0].t, ledger.clock) : null,
        to: x.lines.length ? localStamp(x.lines[x.lines.length - 1].t, ledger.clock) : null,
      })),
      range: {
        since: since === null ? null : localStamp(since, ledger.clock),
        until: localStamp(Math.min(until, now), ledger.clock),
      },
      timeZone: `Each line begins with this computer's local time, UTC${zoneOf(now)}.`,
      matched,
      lines: shown.reverse(),
      nextUntil: matched > shown.length && oldestShown ? localStamp(oldestShown.t + 1000, ledger.clock) : null,
      ...(notes.length ? { notes } : {}),
    };
  },
  summarize: (res) => t("{n} of {total} matching log {total:line|lines}", { n: res.lines.length, total: res.matched }),
  // The newest lines are last; a shortened answer keeps them.
  fit: { tail: ["lines"] },
});

/** In the order of the schemas sent to the model, after the request tools. */
export const LIVE_TOOL_SPECS: readonly ReadToolSpec[] = [getConcurrency, explainRouting, searchMagpieLog];
