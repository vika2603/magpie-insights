// What an open session came to at a glance: which of the user's messages took the money, how its context grew and fell,
// what kinds of token and which models it was spent on, and what was paid to send again what a cache had held.
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { LossCause } from "../../shared/cacheLoss";
import { msg, t } from "../../shared/i18n";
import type { SessionOverview as Overview, SessionHead, SessionQuestions } from "../../shared/session";
import { fmtClock, fmtCompact, fmtCount, fmtDuration, fmtMoney, fmtPct } from "../format";
import { usePoll } from "../poll";
import { call, failureMessage } from "../transport";
import { askedAt, spentOn, wordsOf } from "./SessionParts";

/** How often it is read again while it is shown. */
const SHOWN_MS = 20_000;
/** Messages and models listed. */
const TOP = 5;
/** A share of the cost under this is no reason to look closer. */
const SMALL = 0.01;

const CAUSES: Record<LossCause, string> = {
  lapsed5m: msg("Paused for over 5 minutes"),
  lapsed1h: msg("Paused for over an hour"),
  model: msg("Changed model"),
  moved: msg("Went to another account"),
  gone: msg("Went to another account"),
  unread: msg("Not read, though nothing changed"),
};

const PARTS = [
  ["read", msg("Cache read")],
  ["written", msg("Cache write")],
  ["input", msg("Input")],
  ["output", msg("Output")],
] as const;

interface Read {
  got: Overview | null;
  error: string;
}

/** What session `id` came to, read when it is first shown and kept current while it is. */
function useOverview(id: string, shown: boolean): Read {
  const [got, setGot] = useState<Overview | null>(null);
  const [error, setError] = useState("");
  const read = useCallback((signal?: AbortSignal) => call<Overview>("session-overview", { id }, { signal }), [id]);
  useEffect(() => {
    const ac = new AbortController();
    read(ac.signal).then(setGot, (e) => {
      if (!ac.signal.aborted) setError(failureMessage(e) || t("Failed to read the session"));
    });
    return () => ac.abort();
  }, [read]);
  usePoll(got !== null && shown, SHOWN_MS, async () => setGot(await read()));
  return { got, error };
}

interface OverviewProps {
  id: string;
  shown: boolean;
  head: SessionHead;
  asked: SessionQuestions | null;
  dated: boolean;
  /** Goes to a message of the user's in the conversation, or to what was said at a time. */
  onQuestion: (k: number) => void;
  onTime: (time: string) => void;
}

export function SessionOverview({ id, shown, head, asked, dated, onQuestion, onTime }: OverviewProps) {
  const { got, error } = useOverview(id, shown);
  if (error && !got)
    return (
      <p className="sp-note bad" role="alert">
        {error}
      </p>
    );
  return (
    <div className="so" role="region" aria-label={t("Session overview")} aria-busy={!got}>
      {got ? (
        <>
          <Figures head={head} questions={asked?.questions.length ?? 0} />
          {got.context.length > 1 && <Context points={got.context} losses={got.loss.requests} onTime={onTime} />}
          <TopMessages asked={asked} dated={dated} onQuestion={onQuestion} />
          {got.parts && <Parts parts={got.parts} />}
          {got.parts && <Loss loss={got.loss} total={head.cost} />}
          {got.models.length > 1 && <Models models={got.models} />}
        </>
      ) : (
        <div className="so-wait" aria-hidden="true">
          <span className="skeleton" />
          <span className="skeleton" />
        </div>
      )}
    </div>
  );
}

function Section({
  title,
  note,
  wide,
  children,
}: {
  title: string;
  note?: ReactNode;
  wide?: true;
  children: ReactNode;
}) {
  return (
    <section className={wide ? "wide" : undefined}>
      <h3>
        {title}
        {note && <span>{note}</span>}
      </h3>
      {children}
    </section>
  );
}

interface Share {
  key: string | number;
  label: ReactNode;
  /** The whole label, where it may be cut short. */
  title?: string;
  facts: string;
  cost: number;
  onClick?: () => void;
}

/** What took the money, a line each. */
function Shares({ rows }: { rows: readonly Share[] }) {
  return (
    <ul className="so-rows">
      {rows.map(({ key, label, title, facts, cost, onClick }) => {
        const line = (
          <>
            <span className="so-name">{label}</span>
            <span className="so-facts">{facts}</span>
            <b>{fmtMoney(cost)}</b>
          </>
        );
        return (
          <li key={key}>
            {onClick ? (
              <button type="button" title={title} onClick={onClick}>
                {line}
              </button>
            ) : (
              <div title={title}>{line}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

const HOUR_MS = 3_600_000;
/** How long a session went on: in days once it is more than two. */
const lasted = (ms: number): string =>
  ms < 48 * HOUR_MS ? fmtDuration(ms) : t("{n} {n:day|days}", { n: Math.round(ms / (24 * HOUR_MS)) });

/** The size of the session: the few figures that tell it from another. */
function Figures({ head, questions }: { head: SessionHead; questions: number }) {
  // A conversation read whole can go back to before the requests that are known.
  const counted = questions > 0 && (head.calls === null || questions <= head.calls);
  const figures = [
    counted && [fmtCount(questions), t("{n:Message|Messages} of yours", { n: questions })],
    [fmtCount(head.calls ?? 0), t("Requests")],
    head.hitRate !== null && [fmtPct(head.hitRate), t("Cache hit")],
    [lasted(head.durationMs), t("Lasted")],
    head.errors !== null && head.errors > 0 && [fmtCount(head.errors), t("Failed")],
  ].filter((x) => x !== false);
  return (
    <dl className="so-figs">
      {figures.map(([value, name]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function TopMessages({ asked, dated, onQuestion }: Pick<OverviewProps, "asked" | "dated" | "onQuestion">) {
  const spent = (asked?.questions ?? []).filter((q) => q.cost > 0).sort((a, b) => b.cost - a.cost);
  // Without their words they tell no more than the requests do.
  if (!spent.slice(0, TOP).some((q) => q.text || q.reply)) return null;
  const top = spent.slice(0, TOP);
  return (
    <Section wide title={t("Your costliest messages")}>
      <Shares
        rows={top.map((q) => {
          const words = wordsOf(q);
          return {
            key: q.at,
            label: q.text ? words : <span className="bare">{words}</span>,
            title: [q.text || words, spentOn(q)].filter(Boolean).join("\n"),
            facts: q.t && askedAt(q, dated),
            cost: q.cost,
            onClick: () => onQuestion(q.at),
          };
        })}
      />
    </Section>
  );
}

const CHART_H = 176;
/** Lost caches marked, the costliest: more would hide the line. */
const MARKED = 12;
/** Room over the largest, for the marks on it, and under the line for the times. */
const PAD = { top: 12, bottom: 20 };

/** The context of each request as a line, amber where a cache's content was sent again; a click goes to what was said. */
function Context({
  points,
  losses,
  onTime,
}: {
  points: Overview["context"];
  losses: number;
  onTime: (time: string) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  const [over, setOver] = useState(-1);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const look = () => setWidth(el.clientWidth);
    look();
    const sized = new ResizeObserver(look);
    sized.observe(el);
    return () => sized.disconnect();
  }, []);
  const n = points.length;
  const marked = new Set(
    points
      .map((_, k) => k)
      .filter((k) => points[k].lost)
      .sort((a, b) => (points[b].lost ?? 0) - (points[a].lost ?? 0))
      .slice(0, MARKED),
  );
  const most = Math.max(...points.map((p) => p.tokens));
  const floor = CHART_H - PAD.bottom;
  const x = (k: number) => 1 + (k * Math.max(0, width - 2)) / (n - 1);
  const y = (v: number) => floor - (v / most) * (floor - PAD.top);
  const line = points.map((p, k) => `${x(k).toFixed(1)},${y(p.tokens).toFixed(1)}`).join(" ");
  const at = Math.min(over, n - 1);
  const p = at >= 0 ? points[at] : undefined;
  const last = points[n - 1];
  const under = (e: React.PointerEvent | React.MouseEvent): number => {
    const { left } = e.currentTarget.getBoundingClientRect();
    return Math.max(0, Math.min(n - 1, Math.round(((e.clientX - left - 1) / Math.max(1, width - 2)) * (n - 1))));
  };
  return (
    <Section
      wide
      title={t("Context")}
      note={
        <>
          {t("now {now} · at most {most}", { now: fmtCompact(last.tokens), most: fmtCompact(most) })}
          {losses > 0 && (
            <span className="so-key">
              <i aria-hidden="true" />
              {t("{n} {n:lost cache|lost caches}", { n: fmtCount(losses) })}
            </span>
          )}
        </>
      }
    >
      <div
        ref={ref}
        className="so-chart"
        role="img"
        aria-label={t("Context by request: now {now}, at most {most} tokens", {
          now: fmtCompact(last.tokens),
          most: fmtCompact(most),
        })}
        onPointerMove={(e) => setOver(under(e))}
        onPointerLeave={() => setOver(-1)}
        onClick={(e) => onTime(points[under(e)].t)}
      >
        {width > 0 && (
          <svg width={width} height={CHART_H} aria-hidden="true">
            <line className="so-base" x1="0" x2={width} y1={floor} y2={floor} />
            <polyline className="so-line" points={line} />
            {points.map(
              (q, k) =>
                marked.has(k) && (
                  <circle key={q.t} className="so-lost" cx={x(k)} cy={y(q.tokens)} r={k === at ? 4.5 : 3.5} />
                ),
            )}
            {p && (
              <>
                <line className="so-at" x1={x(at)} x2={x(at)} y1={PAD.top} y2={floor} />
                {!marked.has(at) && <circle className="so-dot" cx={x(at)} cy={y(p.tokens)} r="4" />}
              </>
            )}
          </svg>
        )}
        <span className="so-from">{fmtClock(points[0].t)}</span>
        <span className="so-to">{fmtClock(last.t)}</span>
        {p && (
          <div className="so-tip" style={x(at) > width / 2 ? { right: width - x(at) + 10 } : { left: x(at) + 10 }}>
            <b>{fmtCompact(p.tokens)}</b>
            <span>{fmtClock(p.t)}</span>
            {p.lost && <span className="lost">{t("cache lost, {cost} paid again", { cost: fmtMoney(p.lost) })}</span>}
          </div>
        )}
      </div>
    </Section>
  );
}

function Parts({ parts }: { parts: NonNullable<Overview["parts"]> }) {
  const total = PARTS.reduce((s, [k]) => s + parts[k], 0);
  if (!total) return null;
  const some = PARTS.filter(([k]) => parts[k] / total > 0.0005);
  return (
    <Section title={t("What it was spent on")}>
      <div className="so-stack" aria-hidden="true">
        {some.map(([k]) => (
          <i key={k} className={k} style={{ flexGrow: parts[k] / total }} />
        ))}
      </div>
      <ul className="so-legend">
        {some.map(([k, name]) => (
          <li key={k}>
            <i className={k} aria-hidden="true" />
            {t(name)}
            <b>{fmtMoney(parts[k])}</b>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function Models({ models }: { models: Overview["models"] }) {
  return (
    <Section wide title={t("Models")}>
      <Shares
        rows={models.slice(0, TOP).map((m) => ({
          key: m.model,
          label: m.model,
          title: m.model,
          facts: t("{n} {n:request|requests}", { n: fmtCount(m.requests) }),
          cost: m.cost,
        }))}
      />
    </Section>
  );
}

function Loss({ loss, total }: { loss: Overview["loss"]; total: number }) {
  const share = total > 0 ? loss.cost / total : 0;
  return (
    <Section
      title={t("Paid again for lost cache")}
      note={share >= SMALL && t("{share} of the cost", { share: fmtPct(share, 0) })}
    >
      {share < SMALL ? (
        <p className="so-good">{t("Almost nothing: the cache was used well")}</p>
      ) : (
        <Shares
          rows={loss.causes
            .filter((c) => c.cost >= SMALL * loss.cost)
            .map((c) => ({
              key: c.cause,
              label: t(CAUSES[c.cause]),
              facts: t("{n} {n:time|times}", { n: fmtCount(c.requests) }),
              cost: c.cost,
            }))}
        />
      )}
    </Section>
  );
}
