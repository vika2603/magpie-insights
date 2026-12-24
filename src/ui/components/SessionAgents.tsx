// What the subagents of a session came to: in the head's figures their number and cost, which open to a list of the main
// agent and each subagent, by what it was started to do. A subagent leads to its requests in the log.
import { useEffect, useState } from "react";
import { requestsText } from "../../shared/causes";
import { t } from "../../shared/i18n";
import type { SessionAgentCost, SessionAgents, SessionHead } from "../../shared/session";
import { fmtCompact, fmtCount, fmtMoney, fmtPct } from "../format";
import { call, failureMessage } from "../transport";
import { askedAt } from "./SessionParts";

/** "12 subagents $45.20 (38%)". */
export const subagentsText = ({ n, cost }: { n: number; cost: number }, total: number): string =>
  t("{n} {n:subagent|subagents} {cost}{share}", {
    n: fmtCount(n),
    cost: fmtMoney(cost),
    share: total > 0 ? t(" ({pct})", { pct: fmtPct(cost / total, 0) }) : "",
  });

/** `s` kept on one line, a figure with its word. */
const whole = (s: string): string => s.replaceAll(" ", "\u00a0");

interface AgentsProps {
  id: string;
  head: SessionHead;
  onRecords: (subagent: string) => void;
}

export function AgentsList({ id, head, onRecords }: AgentsProps) {
  const [got, setGot] = useState<SessionAgents | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const ac = new AbortController();
    call<SessionAgents>("session-agents", { id }, { signal: ac.signal }).then(setGot, (e) => {
      if (!ac.signal.aborted) setError(failureMessage(e) || t("Failed to read the session"));
    });
    return () => ac.abort();
  }, [id]);

  if (error)
    return (
      <p className="sp-note bad" role="alert">
        {error}
      </p>
    );
  const dated = head.first.slice(0, 10) !== head.last.slice(0, 10);
  return (
    <ul className="sp-agents" aria-label={t("Cost by agent")} aria-busy={!got}>
      {!got && <li className="sp-agent">{t("Loading…")}</li>}
      {got?.agents.map((x) => (
        <li key={x.id}>
          {x.id ? (
            <button
              type="button"
              className="sp-agent"
              title={[x.task, t("View the requests of subagent {id}", { id: x.id })].filter(Boolean).join("\n")}
              onClick={() => onRecords(x.id)}
            >
              <AgentLine x={x} total={head.cost} dated={dated} />
            </button>
          ) : (
            <div className="sp-agent">
              <AgentLine x={x} total={head.cost} dated={dated} />
            </div>
          )}
        </li>
      ))}
      {got?.rest && (
        <li className="sp-agent">{t("The others: {rest}", { rest: subagentsText(got.rest, head.cost) })}</li>
      )}
    </ul>
  );
}

function AgentLine({ x, total, dated }: { x: SessionAgentCost; total: number; dated: boolean }) {
  const more = [
    x.type,
    x.models.slice(0, 2).join(", "),
    askedAt(x, dated),
    whole(requestsText(x.requests)),
    whole(t("{n} tokens", { n: fmtCompact(x.tokens) })),
    x.unpriced > 0 && t("{n} unpriced excluded", { n: fmtCount(x.unpriced) }),
  ];
  return (
    <>
      <span className="sp-agent-name">{x.id ? x.task || t("Subagent {id}", { id: x.id }) : t("Main agent")}</span>
      <b>{fmtMoney(x.cost)}</b>
      <span className="sp-agent-more">{more.filter(Boolean).join(" · ")}</span>
      <span>{total > 0 && fmtPct(x.cost / total, 0)}</span>
    </>
  );
}
