// What a session's agents came to: the main one, each subagent by what it was started to do, and the sessions it
// launched. A subagent opens its conversation in the pane, a launched session its own.
import { useCallback, useEffect, useState } from "react";
import { requestsText } from "../../shared/causes";
import { t } from "../../shared/i18n";
import type { SessionAgentCost, SessionAgents, SessionHead, SessionLaunched } from "../../shared/session";
import { fmtCompact, fmtCount, fmtMoney, fmtPct } from "../format";
import { usePoll } from "../poll";
import { call, failureMessage } from "../transport";
import { askedAt } from "./SessionParts";

/** How often names still being read are asked for again, and what the agents came to while their list is shown. */
const NAMING_MS = 3000;
const SHOWN_MS = 15_000;

/** "12 subagents $45.20 (38%)". */
export const subagentsText = ({ n, cost }: { n: number; cost: number }, total: number): string =>
  t("{n} {n:subagent|subagents} {cost}{share}", {
    n: fmtCount(n),
    cost: fmtMoney(cost),
    share: total > 0 ? t(" ({pct})", { pct: fmtPct(cost / total, 0) }) : "",
  });

/** "launched 3 sessions $12.40". */
export const launchedText = ({ n, cost }: { n: number; cost: number }): string =>
  t("launched {n} {n:session|sessions} {cost}", { n: fmtCount(n), cost: fmtMoney(cost) });

export interface AgentsRead {
  got: SessionAgents | null;
  error: string;
}

/**
 * The agents of session `id`, read once it has any, when there are more (`count`), and while their list is `shown` or
 * some of them are being named.
 */
export function useAgents(id: string, count: number, shown: boolean): AgentsRead {
  const [got, setGot] = useState<SessionAgents | null>(null);
  const [error, setError] = useState("");
  const read = useCallback((signal?: AbortSignal) => call<SessionAgents>("session-agents", { id }, { signal }), [id]);
  useEffect(() => {
    if (!count) return;
    const ac = new AbortController();
    read(ac.signal).then(setGot, (e) => {
      if (!ac.signal.aborted) setError(failureMessage(e) || t("Failed to read the session"));
    });
    return () => ac.abort();
  }, [count, read]);
  const naming = got?.naming === true;
  usePoll(got !== null && (naming || shown), naming ? NAMING_MS : SHOWN_MS, async () => setGot(await read()));
  return { got, error };
}

export const agentName = (x: Pick<SessionAgentCost, "id" | "task">): string =>
  x.task || t("Subagent {id}", { id: x.id });

/** What a subagent came to, in a line. */
export const agentFacts = (x: SessionAgentCost, dated: boolean): string =>
  [
    x.type,
    x.models.slice(0, 2).join(", "),
    askedAt(x, dated),
    requestsText(x.requests),
    x.unpriced > 0 && t("{n} unpriced excluded", { n: fmtCount(x.unpriced) }),
  ]
    .filter(Boolean)
    .join(" · ");

interface AgentsListProps {
  read: AgentsRead;
  head: SessionHead;
  onAgent: (subagent: string) => void;
  onSession: (id: string) => void;
}

export function AgentsList({ read: { got, error }, head, onAgent, onSession }: AgentsListProps) {
  const [bareShown, setBareShown] = useState(false);
  if (error)
    return (
      <p className="sp-note bad" role="alert">
        {error}
      </p>
    );
  const dated = head.first.slice(0, 10) !== head.last.slice(0, 10);
  const share = (cost: number): string => (head.cost > 0 ? fmtPct(cost / head.cost, 0) : "");
  const main = got?.agents.find((x) => !x.id);
  const all = got?.agents.filter((x) => x.id) ?? [];
  // One without a name has no conversation to read either: it is older than what magpie keeps.
  const named = all.filter((x) => x.task);
  const bare = all.filter((x) => !x.task);
  const folded = !bareShown && bare.length > 0 && (named.length > 0 || got?.naming === true);
  const subagents = folded ? named : all;
  const launched = got?.launched ?? [];
  return (
    <div className="sp sp-agents" role="region" aria-label={t("Cost by agent")} aria-busy={!got}>
      {!got && <p className="sp-note">{t("Loading…")}</p>}
      {main && all.length > 0 && (
        <div className="sp-agent">
          <AgentLine name={t("Main agent")} more={agentFacts(main, dated)} cost={main.cost} share={share(main.cost)} />
        </div>
      )}
      {all.length > 0 && (
        <ul aria-label={t("Subagents")}>
          {subagents.map((x) => (
            <li key={x.id}>
              <button
                type="button"
                className="sp-agent"
                title={`${agentName(x)}\n${t("{n} tokens", { n: fmtCompact(x.tokens) })}`}
                onClick={() => onAgent(x.id)}
              >
                <AgentLine name={agentName(x)} more={agentFacts(x, dated)} cost={x.cost} share={share(x.cost)} />
              </button>
            </li>
          ))}
          {(folded || bareShown) && (
            <li className="sp-agent">
              <span>
                {got?.naming
                  ? t("Reading what they were asked…")
                  : t("{n} without a recorded conversation ({cost})", {
                      n: fmtCount(bare.length),
                      cost: fmtMoney(bare.reduce((sum, x) => sum + x.cost, 0)),
                    })}{" "}
                <button type="button" className="text" onClick={() => setBareShown(!bareShown)}>
                  {bareShown ? t("Hide") : t("Show")}
                </button>
              </span>
            </li>
          )}
          {got?.rest && (
            <li className="sp-agent">{t("The others: {rest}", { rest: subagentsText(got.rest, head.cost) })}</li>
          )}
        </ul>
      )}
      {launched.length > 0 && (
        <>
          <h3 className="sp-agents-of">{t("Launched sessions")}</h3>
          <ul aria-label={t("Launched sessions")}>
            {launched.map((x) => (
              <li key={x.id}>
                <button type="button" className="sp-agent" title={x.title || x.id} onClick={() => onSession(x.id)}>
                  <AgentLine name={launchedName(x)} more={launchedFacts(x, dated)} cost={x.cost} />
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

const launchedName = (x: SessionLaunched): string => x.title || x.id.slice(0, 8);
const launchedFacts = (x: SessionLaunched, dated: boolean): string =>
  [x.agent, askedAt(x, dated), requestsText(x.requests)].filter(Boolean).join(" · ");

function AgentLine({ name, more, cost, share = "" }: { name: string; more: string; cost: number; share?: string }) {
  return (
    <>
      <span className="sp-agent-name">{name}</span>
      <b>{fmtMoney(cost)}</b>
      <span className="sp-agent-more">{more}</span>
      <span>{share}</span>
    </>
  );
}
