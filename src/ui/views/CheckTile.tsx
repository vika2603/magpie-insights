// A model at an account: its answers drawn as they come, and what they came to.
import { useEffect, useRef, useState } from "react";
import {
  type Check,
  likeOf,
  namedOther,
  type Reading,
  ROUNDS_TO_TELL,
  type Round,
  roundsTold,
  VERDICT_NAMES,
} from "../../shared/fingerprint";
import { t } from "../../shared/i18n";
import { TabIcon } from "../components/Controls";
import { PlusIcon } from "../components/Icons";
import { fmtAgo, fmtDuration, fmtPct } from "../format";
import { useTicking } from "../ticker";
import { CheckDial } from "./CheckDial";

export const effortName = (effort: string): string => effort || t("Default");

export const wayName = ({ effort, fast }: { effort: string; fast?: boolean }): string =>
  [effort, fast && t("Fast")].filter(Boolean).join(" · ") || t("Default");

/** Its account is still busy with other checks. */
const waits = (c: Check): boolean => c.state === "running" && c.rounds.every((r) => r.state === "waiting");

export function outcomeOf(c: Check): { text: string; tone: string } {
  if (waits(c)) return { text: t("Waiting"), tone: "waiting" };
  if (c.state === "running") return { text: t("Checking"), tone: "running" };
  if (c.reading) return { text: t(VERDICT_NAMES[c.reading.verdict]), tone: c.reading.verdict };
  return c.state === "stopped" ? { text: t("Stopped"), tone: "none" } : { text: t("Failed"), tone: "failed" };
}

/** What several checks are told by: the first of these outcomes that any has. */
const TONES = ["running", "waiting", "differs", "suspect", "failed", "unusable", "unsure", "none", "match"];

export const worstFirst = <T extends Check | undefined>(checks: readonly T[]): T[] =>
  [...checks].sort((a, b) => (a && b ? TONES.indexOf(outcomeOf(a).tone) - TONES.indexOf(outcomeOf(b).tone) : 0));

export const worstOf = <T extends Check | undefined>(checks: readonly T[]): T => worstFirst(checks)[0];

export function Verdict({ check }: { check: Check }) {
  const { text, tone } = outcomeOf(check);
  return <span className={`ck-verdict ${tone}`}>{text}</span>;
}

export const firstOf = (r: Reading | undefined): string => {
  const first = r?.candidates[0];
  if (!first) return "";
  return first.confidence === null ? first.name : `${first.name} ${fmtPct(first.confidence, 0)}`;
};

function RoundDot({ round: r }: { round: Round }) {
  const tone = r.reading?.verdict ?? r.state;
  return <i className={`ck-dot ${tone}`} title={r.error || firstOf(r.reading) || undefined} />;
}

export function Rounds({ check: c }: { check: Check }) {
  return (
    <span className="ck-rounds" role="img" aria-label={t("{n} rounds", { n: c.rounds.length })}>
      {c.rounds.map((r, i) => (
        <RoundDot key={i} round={r} />
      ))}
    </span>
  );
}

export const progressOf = (c: Check | undefined): number => {
  const all = c?.rounds.reduce((n, r) => n + r.requests, 0) ?? 0;
  return all ? (c?.rounds.reduce((n, r) => n + r.ended, 0) ?? 0) / all : 0;
};

const COUNT_MS = 900;

/** Counts from 0 where the result came while it was looked at, which is when it is drawn anew. */
function CountUp({ to }: { to: number }) {
  const [shown, setShown] = useState(to);
  useEffect(() => {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return setShown(to);
    const began = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      const u = Math.min(1, Math.max(0, now - began) / COUNT_MS);
      setShown(Math.round(to * (1 - (1 - u) ** 3)));
      if (u < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [to]);
  return <b>{shown}</b>;
}

export function Elapsed({ since }: { since: string }) {
  return <b className="going">{useTicking((now) => fmtDuration(Math.max(1000, now - Date.parse(since))))}</b>;
}

export function Score({ check: c }: { check?: Check }) {
  if (c?.state === "running" && !waits(c)) return <Elapsed since={c.at} />;
  if (c?.reading?.fit != null) return <CountUp to={Math.round(c.reading.fit * 100)} />;
  return <TabIcon id="checks" />;
}

export function CheckTile({
  title,
  note,
  tip,
  check: c,
  habits,
  open,
  locked,
  compact,
  onOpen,
  onMore,
}: {
  title: string;
  note: string;
  tip: string;
  check?: Check;
  /** Of the model it is held against. */
  habits?: readonly number[];
  open: boolean;
  locked: boolean;
  compact: boolean;
  onOpen: () => void;
  onMore: () => void;
}) {
  const running = c?.state === "running";
  const few = c?.reading?.verdict === "suspect" && !running && roundsTold(c) < ROUNDS_TO_TELL ? roundsTold(c) : 0;
  const ran = useRef(running);
  if (running) ran.current = true;
  const { tone } = c ? outcomeOf(c) : { tone: "" };
  const told = c && (tone === "match" ? c.reading?.candidates[0]?.name : likeOf(c));
  const name = running ? c.leads : told;
  const named = c && !running ? namedOther(c) : "";
  const classes = ["ck-tile", tone || "none", compact && "compact", open && "open", ran.current && !running && "fresh"];
  return (
    <div className={classes.filter(Boolean).join(" ")}>
      <button type="button" className="ck-open" title={tip} disabled={!c} aria-expanded={open} onClick={onOpen}>
        <CheckDial habits={c?.habits} reference={habits} tone={tone} progress={progressOf(c)}>
          <Score check={c} />
        </CheckDial>
        <span className="ck-body">
          <span className="ck-who">
            <b>{title}</b>
            {note && <span className="ck-note">{note}</span>}
          </span>
          {name && !(compact && name === c?.model) && (
            <span className="ck-told">{tone === "match" ? name : t("Like {model}", { model: name })}</span>
          )}
          {named && <span className="ck-error">{t("Upstream names {model}", { model: named })}</span>}
          {c && !running && !name && c.error && <span className="ck-error">{c.error}</span>}
        </span>
      </button>
      {c && (
        <div className="ck-foot">
          <Verdict check={c} />
          <Rounds check={c} />
          {few > 0 && !compact && (
            <span className="ck-note" title={t("It takes {n} rounds to tell", { n: ROUNDS_TO_TELL })}>
              {t("only {n} {n:round|rounds} done", { n: few })}
            </span>
          )}
          {!running && !compact && (
            <button
              type="button"
              className="text icon-btn ck-more-round"
              disabled={locked}
              title={t("One more round")}
              aria-label={t("One more round")}
              onClick={onMore}
            >
              <PlusIcon />
            </button>
          )}
          {!running && !compact && <span className="ck-note ck-when">{fmtAgo(c.at)}</span>}
        </div>
      )}
    </div>
  );
}
