// What needs the reader now, at the top of Overview: a line an item, under it what the AI made of it when the
// automatic review is on, and a foot that says how that stands and holds what was put aside.
import { useState } from "react";
import { CAUSES } from "../../shared/causes";
import type { NeedItem, PanelLoad } from "../../shared/hub";
import { CHECKUP_PROMPT, type EventLink, hubWho, needLink, needText } from "../../shared/hubText";
import { t } from "../../shared/i18n";
import { needsDanger } from "../../shared/needs";
import { type Judgement, type ReviewState, signatureOf } from "../../shared/review";
import { pageNames } from "../accountNames";
import { AlertIcon, CheckIcon, ClockIcon, SparkleIcon } from "../components/Icons";
import { fmtAgo, fmtCompact, fmtCount } from "../format";
import { stampOf, textOptions } from "../hubWords";
import type { ReviewCalls } from "../reviewCalls";
import type { LocalUi } from "../urlState";

/** Items the strip shows before "n more". */
const FIRST_NEEDS = 3;

function NeedIcon({ x }: { x: NeedItem }) {
  if (x.kind === "aiCards") return <SparkleIcon size={13} />;
  if (x.kind === "runsOut" || x.kind === "keyRunsOut" || x.kind === "cooling") return <ClockIcon />;
  return <AlertIcon size={13} />;
}

/** An item in a line: who, what and when; a Failures item says whether it is still happening. */
function NeedText({ x }: { x: NeedItem }) {
  if (x.kind !== "cause")
    return (
      <>
        {needText(x, textOptions())}
        {x.kind === "errors" && <span className="hub-when">{t("Last {ago}", { ago: fmtAgo(x.last) })}</span>}
      </>
    );
  return (
    <>
      {hubWho(x.scope, pageNames(), x.model)} {x.cause ? t(CAUSES[x.cause].short) : ""}{" "}
      {x.ongoing ? (
        <span className="hub-live">
          <i className="dot" />
          {t("Still happening")}
        </span>
      ) : (
        <span className="hub-when">{t("Last {ago}", { ago: fmtAgo(x.last) })}</span>
      )}
    </>
  );
}

/** What the AI made of something: what happened, then what to do. */
export function Told({ ai, className = "" }: { ai: Judgement; className?: string }) {
  return (
    <p className={`told ${className}`.trim()}>
      <SparkleIcon size={11} />
      <span>
        {ai.what} {ai.fix && <strong>{ai.fix}</strong>}
      </span>
    </p>
  );
}

function NeedRow({
  x,
  mark,
  onOpen,
  calls,
}: {
  x: NeedItem;
  /** What the button does: puts the item aside, or brings it back; none for the assistant's cards. */
  mark: "resolve" | "restore" | "";
  onOpen: (x: NeedItem) => void;
  calls: ReviewCalls;
}) {
  const [busy, setBusy] = useState(false);
  const press = async () => {
    setBusy(true);
    await calls.mark(x.id, signatureOf(x), mark === "resolve");
    setBusy(false);
  };
  return (
    <li className={x.ai && x.level === "danger" ? "act" : undefined}>
      <div className="hub-need-line">
        <button
          type="button"
          className={`hub-need ${x.level}`}
          onClick={() => onOpen(x)}
          title={needText(x, textOptions())}
        >
          <span className={`hub-need-icon ${x.level}`}>
            <NeedIcon x={x} />
          </span>
          <span className="hub-need-text">
            <NeedText x={x} />
          </span>
          {x.again && <span className="hub-again">{t("Back after you resolved it")}</span>}
          <span className="hub-go" aria-hidden="true">
            ›
          </span>
        </button>
        {mark && (
          <button type="button" className="text hub-mark" disabled={busy} onClick={() => void press()}>
            {mark === "resolve" ? t("Mark resolved") : t("Show again")}
          </button>
        )}
      </div>
      {x.ai && <Told ai={x.ai} />}
    </li>
  );
}

/** How the automatic review stands, and what needs nothing or was marked resolved. */
function ReviewFoot({ r, calls, onOpen }: { r: ReviewState; calls: ReviewCalls; onOpen: (x: NeedItem) => void }) {
  const [shown, setShown] = useState<"" | "ignored" | "resolved">("");
  const [asking, setAsking] = useState(false);
  const look = async () => {
    setAsking(true);
    await calls.look();
    setAsking(false);
  };
  let status = t("The AI has nothing new to judge");
  if (asking) status = t("The AI is judging what is new…");
  else if (r.error) status = t("The AI's judgement failed: {error}", { error: r.error });
  else if (r.capped) status = t("The AI has used up today's {n} judgements", { n: r.calls });
  else if (r.at)
    status = t("Judged by the AI {time} · {n} {n:request|requests} today, {tokens} tokens", {
      time: stampOf(r.at),
      n: r.calls,
      tokens: fmtCompact(r.tokens),
    });
  const list = shown ? r[shown] : [];
  const fold = (which: "ignored" | "resolved", label: string) =>
    r[which].length > 0 && (
      <button
        type="button"
        className="text hub-fold"
        aria-expanded={shown === which}
        onClick={() => setShown(shown === which ? "" : which)}
      >
        {label} {shown === which ? "▴" : "▾"}
      </button>
    );
  return (
    <div className="hub-review">
      <div className="hub-review-line">
        {r.on && (
          <>
            <span className={`hub-review-status${r.error && !asking ? " bad" : ""}`} role="status">
              <SparkleIcon size={12} /> {status}
            </span>
            {!r.capped && (
              <button type="button" className="text hub-fold" disabled={asking} onClick={() => void look()}>
                {t("Judge now")}
              </button>
            )}
          </>
        )}
        <span className="grow" />
        {fold("ignored", t("Needs nothing {n}", { n: fmtCount(r.ignored.length) }))}
        {fold("resolved", t("Resolved {n}", { n: fmtCount(r.resolved.length) }))}
      </div>
      {list.length > 0 && (
        <ul className="hub-needs-items aside">
          {list.map((x) => (
            <NeedRow
              key={x.id}
              x={{ ...x, level: "warn" }}
              mark={shown === "resolved" ? "restore" : ""}
              onOpen={onOpen}
              calls={calls}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

export function NeedsStrip({
  items,
  load,
  all,
  review,
  calls,
  onUi,
  onOpen,
  onFillAi,
  onOpenSettings,
}: {
  items: NeedItem[];
  load: PanelLoad;
  all: boolean;
  review: ReviewState | undefined;
  calls: ReviewCalls;
  onUi: (patch: Partial<LocalUi>) => void;
  onOpen: (x: NeedItem, link: EventLink) => void;
  onFillAi: (prompt: string) => void;
  onOpenSettings: () => void;
}) {
  const n = items.length;
  const loading = load === "loading";
  const open = (x: NeedItem) => onOpen(x, needLink(x));
  const foot = review && (review.on || review.resolved.length > 0) && (
    <ReviewFoot r={review} calls={calls} onOpen={open} />
  );
  const turnOn = review && !review.on && (
    <button
      type="button"
      className="text hub-turn-on"
      title={t("Have the AI judge errors and events by itself")}
      onClick={onOpenSettings}
    >
      <SparkleIcon size={12} /> {t("Let the AI judge ›")}
    </button>
  );
  if (!n && !loading)
    return (
      <section className="hub-needs quiet" aria-label={t("Nothing needs you right now")}>
        <span className="hub-ok">
          <CheckIcon />
        </span>
        <b>{t("Nothing needs you right now")}</b>
        {/* Without the accounts' or keys' states the page cannot say they are fine. */}
        {load === "ok" && (
          <span className="hub-quiet-sub">{t("Accounts and gateway keys are fine, and no AI change is waiting.")}</span>
        )}
        <span className="grow" />
        {turnOn}
        <button type="button" className="text hub-link hub-ask" onClick={() => onFillAi(t(CHECKUP_PROMPT))}>
          {t("Ask AI for a checkup ›")}
        </button>
        {foot}
      </section>
    );
  // What the AI judged only worth watching does not count as needing the reader.
  const watched = items.filter((x) => x.ai?.verdict === "watch" && x.level === "warn").length;
  const head = n > watched ? t("{n} {n:thing needs|things need} you now", { n: n - watched }) : t("Nothing to do now");
  const shown = all ? items : items.slice(0, FIRST_NEEDS);
  // Tinted by the most urgent item; untinted while only the accounts are awaited.
  let tint = "";
  if (n) tint = needsDanger(items) ? " danger" : " warn";
  return (
    <section
      className={`hub-needs${tint}${review?.on ? " sorted" : ""}${loading ? " loading" : ""}`}
      aria-label={n ? head : t("Reading account states…")}
    >
      {/* The note on the accounts still being read sits by the count, so the items keep their room as they come. */}
      <div className="hub-needs-head">
        {n > 0 && <b>{head}</b>}
        {watched > 0 && <span className="hub-watched">{t("{n} to watch", { n: watched })}</span>}
        {n > FIRST_NEEDS && (
          <button type="button" className="text hub-more" aria-expanded={all} onClick={() => onUi({ needsAll: !all })}>
            {all ? t("Show fewer ▴") : t("{n} more ▾", { n: n - FIRST_NEEDS })}
          </button>
        )}
        {turnOn}
        {loading && <span className="hub-needs-wait">{t("Reading account states…")}</span>}
      </div>
      <ul className="hub-needs-items">
        {shown.map((x) => (
          <NeedRow key={x.id} x={x} mark={x.kind === "aiCards" ? "" : "resolve"} onOpen={open} calls={calls} />
        ))}
      </ul>
      {foot}
    </section>
  );
}
