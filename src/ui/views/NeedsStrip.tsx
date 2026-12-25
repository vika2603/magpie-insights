// What needs the reader now, at the top of Overview: each thing to do with how to do it. Whatever asks nothing of the
// reader (worth watching, judged harmless by the AI, or marked resolved) waits behind one fold.
import { useState } from "react";
import { CAUSES } from "../../shared/causes";
import type { NeedItem, PanelLoad } from "../../shared/hub";
import { CHECKUP_PROMPT, type EventLink, hubWho, needAdvice, needLink, needText } from "../../shared/hubText";
import { t } from "../../shared/i18n";
import { asksReader } from "../../shared/needs";
import { type Judgement, type ReviewState, signatureOf } from "../../shared/review";
import { pageNames } from "../accountNames";
import { AlertIcon, CheckIcon, ClockIcon, SparkleIcon } from "../components/Icons";
import { fmtAgo, fmtCompact } from "../format";
import { stampOf, textOptions } from "../hubWords";
import type { ReviewCalls } from "../reviewCalls";
import type { LocalUi } from "../urlState";

/** Things to do shown before the fold. */
const FIRST_NEEDS = 3;

function NeedIcon({ x }: { x: NeedItem }) {
  if (x.kind === "aiCards") return <SparkleIcon size={13} />;
  if (x.kind === "runsOut" || x.kind === "keyRunsOut" || x.kind === "cooling") return <ClockIcon />;
  return <AlertIcon size={13} />;
}

/** What the AI says happened, for what the page itself can only name by its kind of error or event. */
const toldWhat = (x: NeedItem): string => (x.kind === "errors" || x.kind === "event" ? (x.ai?.what ?? "") : "");

/** An item in a line: who, what and when; a Failures item says whether it is still happening. */
function NeedText({ x }: { x: NeedItem }) {
  const what = toldWhat(x);
  if (x.kind !== "cause")
    return (
      <>
        {what ? `${hubWho(x.scope, pageNames(), x.model)} · ${what}` : needText(x, textOptions())}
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
  // One line of advice: the AI's, which knows the error, before the item's own.
  const told = x.spare ? "" : x.ai?.fix || (toldWhat(x) ? "" : x.ai?.what) || "";
  const advice = told || needAdvice(x, textOptions());
  return (
    <li>
      <button
        type="button"
        className={`hub-need ${x.level}`}
        onClick={() => onOpen(x)}
        title={[needText(x, textOptions()), x.ai?.what, x.ai?.fix].filter(Boolean).join("\n")}
      >
        <span className={`hub-need-icon ${x.level}`}>
          <NeedIcon x={x} />
        </span>
        <span className="hub-need-text">
          <NeedText x={x} />
          {x.again && <span className="hub-again">{t("Back after you resolved it")}</span>}
        </span>
        {advice && (
          <span className="hub-need-advice">
            {told && <SparkleIcon size={11} />}
            {advice}
          </span>
        )}
      </button>
      {mark && (
        <button type="button" className="text hub-mark" disabled={busy} onClick={() => void press()}>
          {mark === "resolve" ? (
            <>
              <CheckIcon /> {t("Mark resolved")}
            </>
          ) : (
            t("Show again")
          )}
        </button>
      )}
    </li>
  );
}

/** When the AI last looked, or why it could not, and a button to have it look again. */
function AiStatus({ r, calls }: { r: ReviewState; calls: ReviewCalls }) {
  const [asking, setAsking] = useState(false);
  const look = async () => {
    setAsking(true);
    await calls.look();
    setAsking(false);
  };
  let status = t("The AI found nothing new to check");
  if (asking) status = t("The AI is checking…");
  else if (r.error) status = t("The AI's check failed: {error}", { error: r.error });
  else if (r.capped) status = t("The AI has used up today's {n} checks", { n: r.calls });
  else if (r.at) status = t("Checked by the AI {time}", { time: stampOf(r.at) });
  const spent = t("{n} {n:request|requests} today, {tokens} tokens", { n: r.calls, tokens: fmtCompact(r.tokens) });
  return (
    <span className={`hub-ai${r.error && !asking ? " bad" : ""}`} role="status" title={spent}>
      <SparkleIcon size={12} /> {status}
      {!r.capped && (
        <button type="button" className="text hub-look" disabled={asking} onClick={() => void look()}>
          {t("Check again")}
        </button>
      )}
    </span>
  );
}

export function NeedsStrip({
  items,
  load,
  fine,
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
  /** What was found fine, for when nothing needs the reader. */
  fine: string;
  all: boolean;
  review: ReviewState | undefined;
  calls: ReviewCalls;
  onUi: (patch: Partial<LocalUi>) => void;
  onOpen: (x: NeedItem, link: EventLink) => void;
  onFillAi: (prompt: string) => void;
  onOpenSettings: () => void;
}) {
  const loading = load === "loading";
  const open = (x: NeedItem) => onOpen(x, needLink(x));
  const todo = items.filter(asksReader);
  const watch = items.filter((x) => !asksReader(x));
  const { ignored = [], resolved = [] } = review ?? {};
  const later = watch.length + ignored.length;
  const hidden = Math.max(0, todo.length - FIRST_NEEDS);

  let foldName = t("Resolved {n} ▾", { n: resolved.length });
  if (hidden) foldName = t("{n} more ▾", { n: hidden + later });
  else if (later) foldName = t("{n} not urgent ▾", { n: later });
  const fold = (hidden > 0 || later > 0 || resolved.length > 0) && (
    <button type="button" className="text hub-more" aria-expanded={all} onClick={() => onUi({ needsAll: !all })}>
      {all ? t("Show fewer ▴") : foldName}
    </button>
  );
  const turnOn = review && !review.on && !loading && (
    <button
      type="button"
      className="text hub-turn-on"
      title={t("Have the AI judge errors and events by itself")}
      onClick={onOpenSettings}
    >
      <SparkleIcon size={12} /> {t("Let the AI judge ›")}
    </button>
  );
  // A failed check shows even while folded: the reader turned it on and would wait for it.
  const status = review?.on && (all || !fold || review.error) && <AiStatus r={review} calls={calls} />;
  const groups: [string, NeedItem[], "restore" | ""][] = [
    [t("Worth watching"), watch, ""],
    [t("Harmless, says the AI"), ignored, ""],
    [t("You marked resolved"), resolved, "restore"],
  ];
  const folded = all && fold && (
    <div className="hub-later">
      {groups.map(
        ([name, list, mark]) =>
          list.length > 0 && (
            <section key={name}>
              <h4>{name}</h4>
              <ul className="hub-needs-items">
                {list.map((x) => (
                  <NeedRow key={x.id} x={{ ...x, level: "warn" }} mark={mark} onOpen={open} calls={calls} />
                ))}
              </ul>
            </section>
          ),
      )}
      {todo.length > 0 && status}
    </div>
  );

  // Mostly nothing needs the reader, so with nothing found yet the strip has the one line it will most likely end with.
  if (!todo.length && loading)
    return (
      <section className="hub-needs quiet" aria-label={t("Reading account states…")}>
        <span className="hub-needs-wait">{t("Reading account states…")}</span>
      </section>
    );
  if (!todo.length) {
    // Without the accounts' or keys' states the page cannot tell.
    const read = load === "ok";
    const verdict = read ? t("Nothing needs you right now") : t("Can't tell whether anything needs you");
    let sub = later ? "" : fine;
    if (!read) sub = t("magpie's accounts or gateway keys can't be read");
    return (
      <section className="hub-needs quiet" aria-label={verdict}>
        {read && (
          <span className="hub-ok">
            <CheckIcon />
          </span>
        )}
        <b>{verdict}</b>
        {sub && <span className="hub-quiet-sub">{sub}</span>}
        {fold}
        <span className="grow" />
        {review?.on ? (
          <AiStatus r={review} calls={calls} />
        ) : (
          <button type="button" className="text hub-link hub-ask" onClick={() => onFillAi(t(CHECKUP_PROMPT))}>
            {t("Ask AI for a checkup ›")}
          </button>
        )}
        {folded}
      </section>
    );
  }

  const head = t("{n} {n:thing needs|things need} you now", { n: todo.length });
  const tint = todo.some((x) => x.level === "danger") ? "danger" : "warn";
  return (
    <section className={`hub-needs ${tint}${loading ? " loading" : ""}`} aria-label={head}>
      {/* The note on the accounts still being read sits by the count, so the items keep their room as they come. */}
      <div className="hub-needs-head">
        <b>{head}</b>
        {fold}
        {turnOn}
        {loading && <span className="hub-needs-wait">{t("Reading account states…")}</span>}
      </div>
      <ul className="hub-needs-items">
        {(all ? todo : todo.slice(0, FIRST_NEEDS)).map((x) => (
          <NeedRow key={x.id} x={x} mark={x.kind === "aiCards" ? "" : "resolve"} onOpen={open} calls={calls} />
        ))}
      </ul>
      {folded || status}
    </section>
  );
}
