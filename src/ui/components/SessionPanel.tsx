// A session's conversation, in a panel under its row of the sessions list: what was asked, what the agent answered
// and which tools it ran, read page by page (format=session, src/server/sessions.ts). One row is open at a time; the
// row clicked keeps its place on screen, and Esc or Collapse closes the panel and gives the row the focus. Each
// subagent of a recorded session opens its own conversation in a fold where it began. Back or Forward to a step shows
// the panel open there as it was left (stepMemory.ts); any other visit reads it afresh.
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { requestsText } from "../../shared/causes";
import { t } from "../../shared/i18n";
import type {
  NoTextReason,
  SessionHead,
  SessionPage,
  SessionPart,
  SessionPartPage,
  SessionTurn,
} from "../../shared/session";
import { fmtCount, fmtDuration, fmtMoney } from "../format";
import { useRestoreHold } from "../scrollRestore";
import { keepFor, restoredFor } from "../stepMemory";
import { call, failureMessage, mode } from "../transport";
import { SearchIcon } from "./Icons";
import { imeKey } from "./Primitives";
import { buildRows, CutHitNote, FOOT_COLLAPSE, LONG_CHARS, PanelCtx, PartRow, type Row, TurnRow } from "./SessionParts";
import { headerBottom, type Kept, panelKey, sessionPanelId } from "./useSessionRows";
import "../styles/session.css";

/* ------------------------------ Panel ------------------------------ */

const SOURCE_LABELS = {
  cli: () => t("From the local transcript"),
  recording: () => t("From magpie's gateway recording"),
  timeline: () => t("No text, only the request timeline"),
};

function usageLabel(id: string | null): string {
  if (id === null) return t("Other subagents");
  return id ? t("Subagent {id}", { id }) : t("Main agent");
}

function whyText(why: NoTextReason): string {
  switch (why) {
    case "off":
      return t("Conversation content is turned off in the plugin settings.");
    case "remote":
      return t("This magpie runs on another machine, where Insights cannot read its sessions' conversations.");
    case "subagent":
      return t("This is a subagent's session; magpie keeps its conversation within its parent session.");
    case "denied":
      return t("magpie is not allowed to read this agent's sessions (magpie Settings › Sessions).");
    case "unread":
      return t("The conversation could not be read.");
    default:
      return t("magpie has no transcript of this session; short sessions often have none.");
  }
}

export interface Loaded {
  source: SessionPage["source"];
  why?: NoTextReason;
  head: SessionHead;
  canFind: boolean;
  parts: SessionPart[];
  /** Requests joined to the parts, by their position. */
  turns: Map<number, SessionTurn>;
  timeline: SessionTurn[];
  start: number;
  next: number | null;
  total?: number;
}

const loadedOf = (p: SessionPage): Loaded => ({
  source: p.source,
  why: p.why,
  head: p.head,
  canFind: p.canFind,
  parts: p.parts,
  turns: new Map(p.source === "timeline" ? [] : p.turns.map((x) => [x.at, x])),
  timeline: p.source === "timeline" ? p.turns : [],
  start: p.start,
  next: p.next,
  total: p.total,
});

/** Where a panel given back reads on from, when it had reached its end: past its last item. */
function readOnFrom(v: Loaded): number | null {
  if (v.next !== null) return null;
  const shown = v.source === "timeline" ? v.timeline : v.parts;
  const last = shown[shown.length - 1];
  return last ? last.at + 1 : null;
}

export interface SessionPanelProps {
  id: string;
  /** A subagent of the session: the panel then shows its recorded requests alone, in its parent's panel. */
  agent?: string;
  rowKey?: string;
  onClose?: (key: string) => void;
  /** Shows the session's requests in the request log. */
  onRecords?: () => void;
}

export function SessionPanel({ id, agent = "", rowKey = "", onClose, onRecords }: SessionPanelProps) {
  const nested = agent !== "";
  const keyOfPanel = panelKey(id, agent);
  const [was] = useState(() => restoredFor<Kept>(keyOfPanel));
  const [view, setView] = useState<Loaded | null>(was?.view ?? null);
  const [error, setError] = useState("");
  const [nav, setNav] = useState(false);
  const [busy, setBusy] = useState<"" | "first" | "earlier" | "more" | "find">(() => {
    if (!was) return "first";
    return readOnFrom(was.view) === null ? "" : "more";
  });
  // A restore of the page's scroll position waits while the panel reads. A panel given back draws its kept pages in
  // its first draw and is busy from then until it has read on past them.
  useRestoreHold(busy !== "");
  const [find, setFind] = useState(was?.find ?? "");
  const [hit, setHit] = useState(was?.hit);
  const [hitCut, setHitCut] = useState(was?.hitCut ?? false);
  const [miss, setMiss] = useState(false);
  // A find shows its page afresh, its folds read again from `open`.
  const [listSeq, setListSeq] = useState(0);
  const ctx = useMemo(() => ({ id, open: was?.open ?? new Set<string>() }), [id, was]);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLOListElement | null>(null);
  const acRef = useRef<AbortController | null>(null);
  const prevRows = useRef(new Map<string, Row>());
  // The first item shown before earlier pages are put above it, and where it was on screen.
  const keepRef = useRef<{ el: Element; top: number } | null>(null);
  const toTopRef = useRef(false);
  const sourceRef = useRef<SessionPage["source"]>("timeline");
  sourceRef.current = view?.source ?? "timeline";

  const ask = useCallback(
    async (params: Record<string, string | number>): Promise<SessionPage | null> => {
      acRef.current?.abort();
      const ac = new AbortController();
      acRef.current = ac;
      try {
        return await call<SessionPage>(
          "session",
          { id, ...(agent ? { agent } : {}), ...params },
          { signal: ac.signal },
        );
      } catch (e) {
        if (!ac.signal.aborted) setError(failureMessage(e) || t("Failed to read the session"));
        return null;
      }
    },
    [id, agent],
  );

  const first = useCallback(async () => {
    setBusy("first");
    setError("");
    if ((await mode()) === "navigate") {
      setNav(true);
      setBusy("");
      return;
    }
    const page = await ask(agent ? { src: "recording" } : {});
    if (page) setView(loadedOf(page));
    setBusy("");
  }, [ask, agent]);

  /** The page after those loaded, from position `from`, put after them. */
  const loadAfter = useCallback(
    async (source: SessionPage["source"], from: number) => {
      setBusy("more");
      setError("");
      const page = await ask({ src: source, from });
      if (page)
        setView((v) =>
          v
            ? {
                ...v,
                parts: [...v.parts, ...page.parts],
                turns: new Map([
                  ...v.turns,
                  ...(page.source === "timeline" ? [] : page.turns.map((x) => [x.at, x] as const)),
                ]),
                timeline: page.source === "timeline" ? [...v.timeline, ...page.turns] : v.timeline,
                next: page.next,
                ...(page.total !== undefined ? { total: page.total } : {}),
              }
            : v,
        );
      setBusy("");
    },
    [ask],
  );

  // A panel given back by Back or Forward reads on from where it ended, so that a session still going is current.
  useEffect(() => {
    const from = was ? readOnFrom(was.view) : null;
    if (!was) void first();
    else if (from !== null) void loadAfter(was.view.source, from);
    return () => acRef.current?.abort();
  }, [first, loadAfter, was]);

  useEffect(() => {
    if (view) keepFor(keyOfPanel, { view, find, hit, hitCut, open: ctx.open });
  }, [keyOfPanel, view, find, hit, hitCut, ctx]);

  const more = () => {
    if (view && view.next !== null) void loadAfter(view.source, view.next);
  };

  const earlier = async () => {
    if (!view || view.start <= 0) return;
    setBusy("earlier");
    setError("");
    const page = await ask({ src: view.source, before: view.start });
    if (page) {
      const el = listRef.current?.firstElementChild;
      keepRef.current = el ? { el, top: el.getBoundingClientRect().top } : null;
      setView((v) =>
        v
          ? {
              ...v,
              parts: [...page.parts, ...v.parts],
              turns: new Map([
                ...(page.source === "timeline" ? [] : page.turns.map((x) => [x.at, x] as const)),
                ...v.turns,
              ]),
              timeline: page.source === "timeline" ? [...page.turns, ...v.timeline] : v.timeline,
              start: page.start,
            }
          : v,
      );
      // The button goes with the first page; the focus stays in the panel.
      if (page.start <= 0) rootRef.current?.focus({ preventScroll: true });
    }
    setBusy("");
  };

  const runFind = async () => {
    const words = find.trim();
    if (!view || !words) return;
    setBusy("find");
    setError("");
    setMiss(false);
    const page = await ask({ src: view.source, find: words });
    if (page?.found === false) setMiss(true);
    else if (page) {
      const next = { ...loadedOf(page), head: view.head };
      // The message found shows whole where the words lie past its start or past where it is cut.
      const found = buildRows(next.parts, next.turns, new Map()).find((r) => r.part.at === page.hit);
      const at = found ? found.part.text.toLowerCase().indexOf(words.toLowerCase()) : -1;
      if (found && (page.hitCut || at + words.length > LONG_CHARS)) ctx.open.add(`${found.key}:all`);
      toTopRef.current = true;
      setHit(page.hit);
      setHitCut(Boolean(page.hitCut));
      setListSeq((n) => n + 1);
      setView(next);
    }
    setBusy("");
  };

  const loadPart = useCallback(
    async (ref: string) => {
      try {
        const { parts } = await call<SessionPartPage>("session", {
          id,
          ...(agent ? { agent } : {}),
          src: sourceRef.current,
          part: ref,
        });
        // A part loads whole in its place; a part of kind "more" gives way to the parts it stood for.
        setView((v) =>
          v
            ? {
                ...v,
                parts: v.parts.flatMap((p) => {
                  if (p.ref !== ref || p.at !== parts[0]?.at) return [p];
                  if (p.kind === "more") return parts;
                  return parts.map((x) => ({ ...x, turn: p.turn, model: p.model ?? x.model }));
                }),
              }
            : v,
        );
      } catch (e) {
        setError(failureMessage(e) || t("Failed to read the session"));
        // The part keeps its button.
        setView((v) => (v ? { ...v, parts: v.parts.map((p) => (p.ref === ref ? { ...p } : p)) } : v));
      }
    },
    [id, agent],
  );

  // Pages put above keep what was on screen where it was; a found place is brought under the page's header.
  useLayoutEffect(() => {
    const keep = keepRef.current;
    keepRef.current = null;
    if (keep?.el.isConnected) {
      const moved = keep.el.getBoundingClientRect().top - keep.top;
      if (Math.abs(moved) > 0.5) window.scrollBy(0, moved);
    }
    if (toTopRef.current) {
      toTopRef.current = false;
      const el = listRef.current?.querySelector(".sp-item.hit") ?? listRef.current;
      const top = el?.getBoundingClientRect().top;
      if (top !== undefined) window.scrollBy(0, top - headerBottom() - 12);
    }
  });

  const rows = useMemo(() => {
    if (!view) return [];
    const r = buildRows(view.parts, view.turns, prevRows.current);
    prevRows.current = new Map(r.map((x) => [x.key, x]));
    return r;
  }, [view]);

  const head = view?.head;
  // The message a find marked, while its rest, which holds the words, is not shown.
  const cutHit = hitCut && hit !== undefined ? view?.parts.find((p) => p.at === hit && p.cut && p.ref) : undefined;
  let shown: { at: number }[] = [];
  if (view) shown = view.source === "timeline" ? view.timeline : view.parts;
  let range = "";
  if (view && shown.length) {
    const span = { from: fmtCount(view.start + 1), to: fmtCount(shown[shown.length - 1].at + 1) };
    if (view.source === "cli") range = t("Parts {from}–{to}", span);
    else if (view.source === "timeline")
      range = t("Requests {from}–{to} of {n}", { ...span, n: fmtCount(view.total ?? 0) });
    else range = t("Recorded requests {from}–{to} of {n}", { ...span, n: fmtCount(view.total ?? 0) });
  }
  const collapse = onClose && (
    <button type="button" className="text" onClick={() => onClose(rowKey)}>
      {t("Collapse")}
    </button>
  );

  return (
    <PanelCtx.Provider value={ctx}>
      <div
        ref={rootRef}
        className={`sp${nested ? " nested" : ""}`}
        id={nested ? undefined : sessionPanelId(rowKey)}
        role="region"
        aria-label={
          nested
            ? t("Conversation of subagent {id}", { id: agent })
            : t("Conversation of session {id}", { id: id.slice(0, 8) })
        }
        aria-busy={busy !== ""}
        tabIndex={-1}
        onKeyDown={(e) => {
          if (!onClose || e.key !== "Escape" || imeKey(e.nativeEvent)) return;
          e.preventDefault();
          e.stopPropagation();
          onClose(rowKey);
        }}
      >
        {!nested && (
          <div className="sp-head">
            <div className="sp-headline">
              {view && <span className={`sp-src ${view.source}`}>{SOURCE_LABELS[view.source]()}</span>}
              {head?.title && (
                <span className="sp-title" title={head.title}>
                  {head.title}
                </span>
              )}
              {head && (
                <span className="sp-facts">
                  {[
                    head.agent,
                    head.models.slice(0, 2).join(", ") + (head.models.length > 2 ? ` +${head.models.length - 2}` : ""),
                  ]
                    .filter(Boolean)
                    .map((x) => `${x} · `)
                    .join("")}
                  <span className="sp-scope">{t("Whole session")}</span>{" "}
                  {[fmtMoney(head.cost), fmtDuration(head.durationMs), requestsText(head.calls)].join(" · ")}
                </span>
              )}
              {head?.folder && (
                <span className="sp-folder mono" title={head.folder}>
                  {head.folder}
                </span>
              )}
            </div>
            <div className="sp-actions">
              {onRecords && (
                <button type="button" className="text" onClick={onRecords}>
                  {t("View all requests in this session")}
                </button>
              )}
              {collapse}
            </div>
          </div>
        )}

        {!nested && head?.byAgent && (
          <details className="sp-usage">
            <summary>{t("Usage by agent")}</summary>
            <div className="sp-usage-grid">
              <strong>{t("Agent")}</strong>
              <strong>{t("Requests")}</strong>
              <strong>{t("Tokens")}</strong>
              <strong>{t("Estimated cost")}</strong>
              {head.byAgent.map((row) => (
                <Fragment key={row.id === null ? "other" : `agent:${row.id}`}>
                  <span>{usageLabel(row.id)}</span>
                  <span>{fmtCount(row.calls)}</span>
                  <span>{fmtCount(row.tokens)}</span>
                  <span>
                    {fmtMoney(row.cost)}
                    {row.unpriced > 0 && <small> ({t("{n} unpriced excluded", { n: fmtCount(row.unpriced) })})</small>}
                  </span>
                </Fragment>
              ))}
            </div>
          </details>
        )}

        {nav && (
          <p className="sp-note">
            {t(
              "Here the page reaches Insights only by loading again, so it cannot read conversations; open Insights in magpie's desktop window to read them.",
            )}
          </p>
        )}
        {view?.why && <p className="sp-note">{whyText(view.why)}</p>}

        {view?.canFind && !nested && (
          <form
            className="sp-find"
            onSubmit={(e) => {
              e.preventDefault();
              void runFind();
            }}
          >
            <label className="search-box">
              <SearchIcon />
              <input
                type="search"
                value={find}
                placeholder={t("Find a phrase in the messages")}
                aria-label={t("Find a phrase in the messages")}
                onChange={(e) => {
                  setFind(e.target.value);
                  setMiss(false);
                }}
              />
            </label>
            <button type="submit" className="text" disabled={busy !== "" || !find.trim()}>
              {busy === "find" ? t("Finding…") : t("Find")}
            </button>
            {miss && (
              <span className="sp-miss" role="status">
                {t("No message has this exact phrase; thinking and tool calls are not searched.")}
              </span>
            )}
            {cutHit && <CutHitNote part={cutHit} onLoad={loadPart} />}
          </form>
        )}

        {view && view.start > 0 && (
          <button type="button" className="text sp-page" disabled={busy !== ""} onClick={() => void earlier()}>
            {busy === "earlier" ? t("Loading…") : t("Load earlier")}
          </button>
        )}

        {busy === "first" && !view && <p className="sp-note">{t("Loading the conversation…")}</p>}

        {view && view.source !== "timeline" && (
          <ol className="sp-convo" ref={listRef} key={listSeq}>
            {rows.map((r) => (
              <PartRow
                key={r.key}
                row={r}
                hit={hit !== undefined && (r.part.at === hit || r.result?.at === hit)}
                onLoad={loadPart}
              />
            ))}
          </ol>
        )}
        {view && view.source === "timeline" && (
          <ol className="sp-timeline" ref={listRef}>
            {view.timeline.map((x) => (
              <TurnRow key={x.at} x={x} />
            ))}
          </ol>
        )}
        {view && !shown.length && <p className="sp-note">{t("Nothing to show on this page.")}</p>}

        {error && (
          <p className="sp-note bad" role="alert">
            {error}{" "}
            {!view && (
              <button type="button" className="text" onClick={() => void first()}>
                {t("Try again")}
              </button>
            )}
          </p>
        )}

        {view && (
          <div className="sp-foot">
            {view.next !== null && (
              <button type="button" className="text action sp-page" disabled={busy !== ""} onClick={more}>
                {busy === "more" ? t("Loading…") : t("Load more")}
              </button>
            )}
            {range && <span className="sp-range">{range}</span>}
            <span className="grow" />
            {shown.length > FOOT_COLLAPSE && collapse}
          </div>
        )}
      </div>
    </PanelCtx.Provider>
  );
}
