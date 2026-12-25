// Why a request went to the account it did, under its details: a sentence on whether its conversation kept its account,
// then every account it could have gone to with what became of each. Read from magpie when it is opened, as finding an
// older record takes magpie some seconds.
import { useEffect, useState } from "react";
import { msg, t } from "../../shared/i18n";
import type { RequestRoute as Route, RouteSeat, RouteTry } from "../../shared/requestRoute";
import { fmtClock, fmtMs } from "../format";
import { call, failureMessage } from "../transport";
import { AccountName } from "./AccountName";
import { ExpandCaret } from "./Icons";

/** By magpie's codes for a conversation that stayed; pass through t(). Others stay for the conversation's sake too. */
const KEPT: Record<string, string> = {
  session: msg("This session is set to stay on its account."),
  strict: msg("This session is set to stay on its account."),
  turn: msg("The agent was still working on the same question, so it stayed on the account that answered before."),
  cache: msg("The account that answered before still had the conversation cached, so it stayed there."),
};
/** And for one that did not. */
const NOT_KEPT: Record<string, string> = {
  first: msg("The first request of its conversation: it went by the routing order."),
  "new-turn": msg("A new question: it went by the routing order again."),
  "no-cache": msg(
    "The account that answered before had next to nothing cached, so it went by the routing order again.",
  ),
  cold: msg("The cache of the account that answered before had lapsed, so it went by the routing order again."),
  resting: msg("The account that answered before was cooling down after a failure."),
  spent: msg("The account that answered before had used up its quota."),
  gone: msg("The account that answered before could no longer be used for this model."),
  off: msg("Conversations are not kept on one account here: every request goes by the routing order."),
  share: msg("The account that answered before had taken more than its share by weight."),
};

/** By magpie's codes for an account left out. */
const LEFT: Record<string, string> = {
  no_credits: msg("quota used up"),
  usage_unread: msg("its usage could not be read"),
  spend_unread: msg("its spend could not be read"),
  budget: msg("budget spent"),
  spend_cap: msg("spend cap reached"),
  usage_pace: msg("ahead of the pace you set"),
  usage_cap: msg("at the usage cap you set"),
  model_off: msg("this model is switched off on it"),
  not_allowed: msg("not allowed for this key"),
  no_stand_in: msg("does not stand in for other models"),
  context_window: msg("the request was too long for it"),
  not_listed: msg("does not have this model"),
};

const same = (a: { accountId: string; model: string }, b: { accountId: string; model: string }): boolean =>
  a.accountId === b.accountId && a.model === b.model;

/** What became of an account: it answered, failed, was left out, or was never asked. */
function fateOf(seat: RouteSeat | RouteTry, tries: RouteTry[]): { text: string; tone: string } {
  const own = tries.filter((x) => same(x, seat));
  const last = own.at(-1);
  if (last?.ok) return { text: t("answered in {time}", { time: fmtMs(last.ms) }), tone: "ok" };
  if (last) return { text: t("failed: {error}", { error: last.error || last.status }), tone: "bad" };
  if ("left" in seat && seat.left)
    return { text: t("left out: {why}", { why: LEFT[seat.left] ? t(LEFT[seat.left]) : seat.left }), tone: "" };
  if ("restUntil" in seat && seat.restUntil)
    return { text: t("cooling down until {time}", { time: fmtClock(seat.restUntil) }), tone: "" };
  return { text: t("not asked"), tone: "" };
}

function Found({ r }: { r: Route }) {
  if (r.gone) return <p className="rc-note">{t("magpie no longer has the record of this request's routing.")}</p>;
  // Those it was tried on first, as they were tried, with their quota from the order; then the ones it never got to.
  const tried = r.tries.filter((x, i) => r.tries.findIndex((y) => same(x, y)) === i);
  const seats: (RouteSeat | RouteTry)[] = [
    ...tried.map((x) => r.order.find((s) => same(s, x)) ?? x),
    ...r.order.filter((s) => !tried.some((x) => same(s, x))),
    ...r.left,
  ];
  const models = new Set(seats.map((s) => s.model));
  const { kept, why } = r.kept ?? { kept: false, why: "" };
  const words = (kept ? KEPT : NOT_KEPT)[why];
  const [first] = r.order;
  const passed = first && !r.tries.some((x) => same(x, first)) && !first.restUntil;
  return (
    <>
      {r.kept && (
        <p className="rr-why">
          {words && t(words)}
          {!words && kept && t("It stayed on the account that answered its conversation before.")}
          {!words && !kept && t("It went by the routing order again ({why}).", { why })}
        </p>
      )}
      <ol className="rr-seats">
        {seats.map((s, i) => {
          const fate = fateOf(s, r.tries);
          return (
            <li key={`${i}:${s.accountId}:${s.model}`} className={fate.tone}>
              <span className="rr-name">
                {s.provider} · <AccountName id={s.accountId} raw={s.account} beside />
                {models.size > 1 && <span className="mono"> {s.model}</span>}
              </span>
              <span className="rr-used">{"used" in s && s.used !== null ? t("{pct}% used", { pct: s.used }) : ""}</span>
              <span className="rr-fate">{fate.text}</span>
            </li>
          );
        })}
      </ol>
      {passed && (
        <p className="rc-note">
          {t("The first in the order was passed over without being asked; magpie's record does not say why.")}
        </p>
      )}
    </>
  );
}

export function RequestRoute({ route, time }: { route: number; time: string }) {
  const [open, setOpen] = useState(false);
  const [got, setGot] = useState<Route | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open || got) return;
    const ac = new AbortController();
    setError("");
    call<Route>("request-route", { route, time }, { signal: ac.signal }).then(setGot, (e) => {
      if (!ac.signal.aborted) setError(failureMessage(e));
    });
    return () => ac.abort();
  }, [open, got, route, time]);
  if (!route) return null;
  return (
    <div className={`rc-fold${open ? " open" : ""}`}>
      <div className="rc-line">
        <button type="button" className="rc-name" aria-expanded={open} onClick={() => setOpen(!open)}>
          <ExpandCaret open={open} />
          <b>{t("Why this account")}</b>
        </button>
      </div>
      {open && (
        <div className="rc-in">
          {got && <Found r={got} />}
          {!got && !error && (
            <p className="rc-note" role="status">
              {t("Reading magpie's record; an older one takes a few seconds…")}
            </p>
          )}
          {error && <p className="rc-note bad">{t("magpie's record could not be read: {error}", { error })}</p>}
        </div>
      )}
    </div>
  );
}
