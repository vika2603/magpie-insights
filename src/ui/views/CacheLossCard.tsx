// What the range's sessions paid to send context again that a cache had held: how much, and by why it was not read from
// there. A cause opens to what to do about it and the sessions that lost the most to it.
import { useEffect, useState } from "react";
import type { CacheLoss, CauseLoss, LossCause } from "../../shared/cacheLoss";
import { filterValueOf } from "../../shared/filters";
import { msg, t } from "../../shared/i18n";
import type { FilterState } from "../../shared/types";
import { ExpandCaret } from "../components/Icons";
import { Card, CardNote } from "../components/Primitives";
import { fmtAbout, fmtCount, fmtMoney, fmtPct } from "../format";
import { call } from "../transport";
import { filterParams, type UrlChanges } from "../urlState";
import { useFetchMode } from "../useFetchMode";

/** Marked with msg(); pass through t() where shown. */
const CAUSES: Record<LossCause, { name: string; advice: string }> = {
  lapsed5m: {
    name: msg("Paused for over 5 minutes, and the cache lapsed"),
    advice: msg("Compact a session before a break: what is sent again is then a summary"),
  },
  lapsed1h: {
    name: msg("Paused for over an hour, and the cache lapsed"),
    advice: msg("Compact a session before a long break, or start a new one after it"),
  },
  model: {
    name: msg("Changed model within a session"),
    advice: msg("Each model has a cache of its own: change it in a new session, or after compacting"),
  },
  moved: {
    name: msg("Moved to another account while the last one still served"),
    advice: msg(
      "Each account has a cache of its own, so the first request on another one sends the whole context again",
    ),
  },
  gone: {
    name: msg("Moved to another account after the last one failed or ran out"),
    advice: msg("Accounts do not share a cache; Accounts & limits shows which run out"),
  },
  unread: {
    name: msg("Not read, though account and model stayed the same"),
    advice: msg(
      "The system prompt, the tools or earlier messages may have changed, or the provider kept no cache; the records do not tell which",
    ),
  },
};

/** The agent whose cache can be kept an hour by a setting known here. */
const CLAUDE_CODE = "Claude Code";

/** What keeping the cache an hour would have come to, or the cause's own advice. */
function adviceOf(c: CauseLoss, hour: CacheLoss["hour"]): string {
  const h = c.cause === "lapsed5m" ? hour[0] : undefined;
  if (!h) return t(CAUSES[c.cause].advice);
  const sums = { agent: h.agent, saved: fmtAbout(h.saved), extra: fmtAbout(h.extra) };
  if (h.saved <= h.extra)
    return t(
      "Kept for an hour, {agent}'s cache would have saved ≈ {saved} and cost ≈ {extra} more to write: not worth it",
      sums,
    );
  return h.agent === CLAUDE_CODE
    ? t(
        "Kept for an hour, {agent}'s cache would have saved ≈ {saved} and cost ≈ {extra} more to write: set ENABLE_PROMPT_CACHING_1H=1 for it",
        sums,
      )
    : t("Kept for an hour, {agent}'s cache would have saved ≈ {saved} and cost ≈ {extra} more to write", sums);
}

/** Under this share of the range's cost the loss is no reason to change anything; nor is a cause under it of the loss. */
const SMALL = 0.01;

/** The figures last read, shown at once on coming back to Usage, so the page has its height for its scroll position. */
let lastFound: { scope: string; cost: number; loss: CacheLoss } | null = null;

interface CardProps {
  /** Changes when the page's figures do. */
  version: unknown;
  filter: FilterState;
  /** Cost of the range, dollars. */
  cost: number;
  onGo: (changes: UrlChanges) => void;
}

export function CacheLossCard({ version, filter, cost, onGo }: CardProps) {
  const fetches = useFetchMode();
  // With the range's own cost: another range's figures stay, dimmed, until its own arrive.
  const [found, setFound] = useState(lastFound);
  const [failed, setFailed] = useState("");
  const [open, setOpen] = useState<LossCause | "">("");
  const scope = String(filterParams(filter));
  useEffect(() => {
    if (!fetches) return;
    const ac = new AbortController();
    call<CacheLoss>("cache-loss", new URLSearchParams(scope), { signal: ac.signal }).then(
      (loss) => {
        lastFound = { scope, cost, loss };
        setFound(lastFound);
        setFailed("");
      },
      () => {
        if (!ac.signal.aborted) setFailed(scope);
      },
    );
    return () => ac.abort();
  }, [fetches, version, scope, cost]);

  const stale = found?.scope !== scope;
  // Without the figures the page is whole; the next refresh asks for them again.
  if (!fetches || (stale && failed === scope)) return null;
  const head = (
    <>
      <b>{t("Paid again for cached context")}</b>
      <CardNote
        text={t("Context a cache had held, sent again; at list price, so on a subscription it is quota, not money")}
      />
      <span className="grow" />
    </>
  );
  if (!found)
    return (
      <Card className="loss-card" head={head}>
        <div className="loss-wait" aria-busy="true">
          {t("Working it out…")}
        </div>
      </Card>
    );
  const got = found.loss;
  const share = found.cost > 0 ? got.lost / found.cost : 0;
  const box = `loss-card${stale ? " stale" : ""}`;
  if (!got.requests || share < SMALL)
    return (
      <Card className={box} head={head}>
        <div className="loss-none">
          {got.requests
            ? t("{cost} ({share} of the cost): the cache is used well", {
                cost: fmtMoney(got.lost),
                share: fmtPct(share, 1),
              })
            : t("Nothing: every session read what its cache held")}
        </div>
      </Card>
    );
  const most = got.causes[0].lost;
  const causes = got.causes.filter((c) => c.lost >= SMALL * got.lost);
  return (
    <Card className={box} head={head}>
      <div className="loss-body">
        <div className="loss-sum">
          <b>{fmtMoney(got.lost)}</b>
          <span>{t("{share} of the cost", { share: fmtPct(share, 0) })}</span>
          <span>{t("{n} {n:request|requests}", { n: fmtCount(got.requests) })}</span>
          {got.days.length > 2 && <Days days={got.days} />}
        </div>
        <ul className="loss-causes">
          {causes.map((c) => {
            const isOpen = open === c.cause;
            return (
              <li key={c.cause}>
                <button
                  type="button"
                  className="loss-cause"
                  aria-expanded={isOpen}
                  onClick={() => setOpen(isOpen ? "" : c.cause)}
                >
                  <ExpandCaret open={isOpen} />
                  <span className="loss-name">{t(CAUSES[c.cause].name)}</span>
                  <i className="loss-bar" aria-hidden="true">
                    <b style={{ width: `${(100 * c.lost) / most}%` }} />
                  </i>
                  <span className="loss-share">{fmtPct(c.lost / got.lost, 0)}</span>
                  <span className="loss-cost">{fmtMoney(c.lost)}</span>
                </button>
                {isOpen && (
                  <>
                    <p className="loss-advice">{adviceOf(c, got.hour)}</p>
                    <Sessions c={c} onGo={onGo} />
                  </>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </Card>
  );
}

/** What was lost each day, as columns. */
function Days({ days }: { days: CacheLoss["days"] }) {
  const most = Math.max(...days.map((d) => d.lost));
  return (
    <div className="loss-days">
      <div>
        {days.map((d) => (
          <i key={d.day} title={`${d.day.slice(5)} ${fmtMoney(d.lost)}`}>
            <b style={{ height: `${most > 0 ? (100 * d.lost) / most : 0}%` }} />
          </i>
        ))}
      </div>
      <span>{days[0].day.slice(5)}</span>
      <span>{days[days.length - 1].day.slice(5)}</span>
    </div>
  );
}

function Sessions({ c, onGo }: { c: CauseLoss; onGo: (changes: UrlChanges) => void }) {
  const rest = c.sessions - c.top.length;
  return (
    <div className="loss-sessions">
      {c.top.map((s) => (
        <button
          key={s.id}
          type="button"
          className="loss-session"
          title={t("View the session's requests: {name}", { name: s.name })}
          onClick={() =>
            onGo({ view: "requests", mode: "records", session: filterValueOf(s.id), sort: "recent", page: null })
          }
        >
          <span className="loss-name">{s.name}</span>
          <span className="loss-agent">{[s.key, s.agent].filter(Boolean).join(" · ")}</span>
          <span className="loss-share">{t("{n} {n:request|requests}", { n: fmtCount(s.requests) })}</span>
          <span className="loss-cost">{fmtMoney(s.lost)}</span>
        </button>
      ))}
      {rest > 0 && <p className="loss-advice">{t("{n} more {n:session|sessions}", { n: fmtCount(rest) })}</p>}
    </div>
  );
}
