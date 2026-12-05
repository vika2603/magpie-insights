// A session's conversation, in a panel under its row of the sessions list: what was asked, what the agent answered
// and which tools it ran, read page by page (format=session, src/server/sessions.ts). One row is open at a time; the
// row clicked keeps its place on screen, and Esc or Collapse closes the panel and gives the row the focus. Each
// subagent of a recorded session opens its own conversation in a fold where it began. Back or Forward to a step shows
// the panel open there as it was left (stepMemory.ts); any other visit reads it afresh.
import type React from "react";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { requestsText } from "../../shared/causes";
import { t } from "../../shared/i18n";
import type {
  NoTextReason,
  SessionHead,
  SessionPage,
  SessionPart,
  SessionPartPage,
  SessionSubagent,
  SessionTurn,
} from "../../shared/session";
import { fmtCompact, fmtCount, fmtDuration, fmtMoney, fmtMs } from "../format";
import { useRestoreHold } from "../scrollRestore";
import { forgetFor, keepFor, restoredFor } from "../stepMemory";
import { call, failureMessage, mode } from "../transport";
import { AccountName } from "./AccountName";
import { ExpandCaret, SearchIcon } from "./Icons";
import { MarkdownView } from "./MarkdownView";
import { imeKey, kindLabel } from "./Primitives";
import "../styles/session.css";

const rowEl = (key: string) => document.querySelector<HTMLElement>(`[data-sess-row="${CSS.escape(key)}"]`);
export const sessionPanelId = (key: string): string => `sess-panel-${key.replace(/[^\w-]/g, "_")}`;
const headerBottom = (): number =>
  document.querySelector<HTMLElement>("header.bar")?.getBoundingClientRect().bottom || 0;

/* ------------------------------ Kept panels ------------------------------ */

/** What a panel shows, kept for Back and Forward to return to (stepMemory.ts). */
interface Kept {
  view: Loaded;
  find: string;
  hit?: number;
  hitCut?: boolean;
  /** Keys of the folds and long texts open. */
  open: Set<string>;
}

const ROW_KEY = "session-row";
const panelKey = (id: string, agent: string) => `session-panel\n${id}\n${agent}`;

/** Drops what the panels of session `id` kept, when its row is closed. */
const forgetPanels = (id: string): void => forgetFor(panelKey(id, ""));

/**
 * Which session row is open, and the props of a row: a click, Enter or Space toggles it, Esc on it closes it. The
 * row toggled keeps its place on screen while the panels around it open and close; one closed from far below comes
 * back just under the page's header.
 */
export function useSessionRows() {
  const [open, setOpen] = useState(() => restoredFor<string>(ROW_KEY) ?? "");
  const openRef = useRef(open);
  openRef.current = open;
  const anchorRef = useRef<{ key: string; top: number; focus: boolean } | null>(null);

  const remember = (key: string, focus: boolean) => {
    const el = rowEl(key);
    anchorRef.current = el ? { key, top: el.getBoundingClientRect().top, focus } : null;
  };
  const toggle = useCallback((key: string) => {
    remember(key, false);
    if (openRef.current) forgetPanels(openRef.current);
    setOpen(openRef.current === key ? "" : key);
  }, []);
  const close = useCallback((key: string) => {
    remember(key, true);
    forgetPanels(key);
    setOpen("");
  }, []);

  useEffect(() => {
    if (open) keepFor(ROW_KEY, open);
    else forgetFor(ROW_KEY);
  }, [open]);

  useLayoutEffect(() => {
    const a = anchorRef.current;
    anchorRef.current = null;
    const el = a && rowEl(a.key);
    if (!a || !el) return;
    const top = headerBottom();
    const want = a.top < top ? top + 8 : a.top;
    const moved = el.getBoundingClientRect().top - want;
    if (Math.abs(moved) > 0.5) window.scrollBy(0, moved);
    if (a.focus) el.focus({ preventScroll: true });
  }, [open]);

  const rowProps = (key: string) => {
    const isOpen = open === key;
    return {
      tabIndex: 0,
      "data-sess-row": key,
      "aria-expanded": isOpen,
      "aria-controls": isOpen ? sessionPanelId(key) : undefined,
      onClick: (e: React.MouseEvent) => {
        const inner = (e.target as Element).closest("button, a[href], input, select, textarea, [role=button]");
        if (inner && inner !== e.currentTarget && e.currentTarget.contains(inner)) return;
        toggle(key);
      },
      onKeyDown: (e: React.KeyboardEvent) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          toggle(key);
        } else if (isOpen && e.key === "Escape" && !imeKey(e.nativeEvent)) {
          e.preventDefault();
          e.stopPropagation();
          close(key);
        }
      },
    };
  };
  return { open, close, rowProps };
}

/* ------------------------------ Rows ------------------------------ */

/** A part as the panel shows it: a tool call carries its result, and some parts carry their request's figures. */
interface Row {
  key: string;
  part: SessionPart;
  result?: SessionPart;
  /** The model, before the first of a run of the model's parts (a transcript names it per part). */
  label?: string;
  /** The request a recorded part ended, after its last part. */
  meta?: SessionTurn;
}

/**
 * The rows of `parts`; a row whose content did not change keeps its object, so it is not drawn again. A row's key
 * stays as parts are loaded whole or in place of a part of kind "more", so that a fold open stays open.
 */
function buildRows(parts: SessionPart[], turns: Map<number, SessionTurn>, prev: Map<string, Row>): Row[] {
  const out: Row[] = [];
  const pending: number[] = [];
  let lastModel = "";
  let lastAt = -1;
  let k = 0;
  for (const p of parts) {
    if (p.kind === "subagent" && p.sub) {
      out.push({ key: `sub:${p.sub.id}`, part: p });
      continue;
    }
    k = p.at === lastAt ? k + 1 : 0;
    lastAt = p.at;
    if (p.kind === "tool_result" && pending.length) {
      const j = pending.shift() as number;
      out[j] = { ...out[j], result: p };
      continue;
    }
    if (p.role === "user" && p.kind === "text") {
      pending.length = 0;
      lastModel = "";
    }
    const row: Row = { key: `${p.at}.${k}`, part: p };
    if (p.role === "assistant" && p.model && p.turn === undefined && p.model !== lastModel) {
      row.label = p.model;
      lastModel = p.model;
    }
    out.push(row);
    if (p.kind === "tool_use") pending.push(out.length - 1);
  }
  for (let j = 0; j < out.length; j++) {
    const turn = out[j].part.turn;
    if (turn !== undefined && out[j + 1]?.part.turn !== turn && turns.has(turn))
      out[j] = { ...out[j], meta: turns.get(turn) };
  }
  return out.map((r) => {
    const old = prev.get(r.key);
    return old && old.part === r.part && old.result === r.result && old.label === r.label && old.meta === r.meta
      ? old
      : r;
  });
}

const TOOL_KEYS = ["command", "cmd", "file_path", "path", "pattern", "query", "url", "description", "prompt", "skill"];

/** A tool call's input in a line: its first telling value, or the input itself, shortened. */
export function toolSummary(text: string): string {
  let line = "";
  try {
    const v: unknown = JSON.parse(text);
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      const key = TOOL_KEYS.find((x) => typeof o[x] === "string" && o[x]);
      line = key ? String(o[key]) : JSON.stringify(v);
    } else line = typeof v === "string" ? v : JSON.stringify(v);
  } catch {
    // A cut input is not whole JSON; its first telling value may still be there.
    const m = new RegExp(`"(?:${TOOL_KEYS.join("|")})"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(text);
    line = m ? m[1].replace(/\\n/g, " ").replace(/\\(.)/g, "$1") : text;
  }
  line = line.replace(/\s+/g, " ").trim();
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}

/** A tool's input laid out as JSON where it is JSON. */
function prettyInput(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/** The panel's session, and which of its folds are open, kept with the panel. */
const PanelCtx = createContext<{ id: string; open: Set<string> }>({ id: "", open: new Set() });

/** Whether `key` is open, as the panel keeps it; toggling it keeps the new state. */
function useKeptOpen(key: string): [boolean, () => void] {
  const { open: openKeys } = useContext(PanelCtx);
  const [open, setOpen] = useState(() => openKeys.has(key));
  const toggle = () => {
    if (open) openKeys.delete(key);
    else openKeys.add(key);
    setOpen(!open);
  };
  return [open, toggle];
}

/** What is left of a part, and the button that loads it. */
function PartTail({ part, onLoad }: { part: SessionPart; onLoad: (ref: string) => void }) {
  const [busy, setBusy] = useState(false);
  useEffect(() => setBusy(false), [part]);
  if (!part.cut && !part.gone) return null;
  return (
    <div className="sp-tail">
      {part.cut && part.ref && (
        <button
          type="button"
          className="text"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            onLoad(part.ref as string);
          }}
        >
          {busy ? t("Loading…") : t("Show the rest ({n} {n:character|characters})", { n: fmtCompact(part.cut) })}
        </button>
      )}
      {part.cut && !part.ref ? (
        <span>{t("{n} more {n:character|characters} not shown", { n: fmtCompact(part.cut) })}</span>
      ) : null}
      {part.gone ? (
        <span>{t("{n} {n:character was|characters were} not recorded", { n: fmtCompact(part.gone) })}</span>
      ) : null}
    </div>
  );
}

/** That a find's words lie in the rest of the message marked, past where it is cut, and the button that shows it. */
function CutHitNote({ part, onLoad }: { part: SessionPart; onLoad: (ref: string) => void }) {
  const [busy, setBusy] = useState(false);
  useEffect(() => setBusy(false), [part]);
  return (
    <span className="sp-miss" role="status">
      {t("The phrase is in the marked message, past where it is cut short.")}{" "}
      <button
        type="button"
        className="text"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          onLoad(part.ref as string);
        }}
      >
        {busy ? t("Loading…") : t("Show the rest")}
      </button>
    </span>
  );
}

/** Items shown past which the panel's foot has its own Collapse, far from the one in its head. */
const FOOT_COLLAPSE = 8;

/** Text past this length shows its start until opened. */
const LONG_CHARS = 1500;

function LongText({ text, className, keyOf }: { text: string; className: string; keyOf: string }) {
  const [all, toggle] = useKeptOpen(`${keyOf}:all`);
  const long = text.length > LONG_CHARS;
  return (
    <>
      <div className={className}>{long && !all ? `${text.slice(0, LONG_CHARS)}…` : text}</div>
      {long && (
        <button type="button" className="text sp-toggle" aria-expanded={all} onClick={toggle}>
          {all ? t("Show less") : t("Show more")}
        </button>
      )}
    </>
  );
}

/** A one-line row that opens to what it holds: a tool call, a thinking block, a context or a lone tool result. */
function FoldRow({
  name,
  line,
  kind,
  keyOf,
  children,
}: {
  name: string;
  line: string;
  kind: string;
  keyOf: string;
  children: React.ReactNode;
}) {
  const [open, toggle] = useKeptOpen(keyOf);
  return (
    <div className={`sp-fold ${kind}${open ? " open" : ""}`}>
      <button type="button" className="sp-fold-line" aria-expanded={open} onClick={toggle}>
        <ExpandCaret open={open} />
        <b>{name}</b>
        {line && (
          <span className="sp-fold-sum" title={line}>
            {line}
          </span>
        )}
      </button>
      {open && <div className="sp-fold-body">{children}</div>}
    </div>
  );
}

function turnLine(x: SessionTurn): string {
  const parts = [
    x.model || x.requested,
    t("in {n}", { n: fmtCompact(x.in + x.cr + x.cw) }),
    t("out {n}", { n: fmtCompact(x.out) }),
    x.unpriced ? "" : fmtMoney(x.cost),
    x.ms ? fmtMs(x.ms) : "",
    x.status && x.status !== 200 ? String(x.status) : "",
  ];
  return parts.filter(Boolean).join(" · ");
}

/** A subagent in a line: its requests, models, cost and the times of its first and last request. */
function subagentLine(x: SessionSubagent): string {
  return [
    requestsText(x.requests),
    x.models.slice(0, 2).join(", "),
    fmtMoney(x.cost),
    `${x.first.slice(11, 19)}–${x.last.slice(11, 19)}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Parts left out of a page for its size, and the button that loads them. */
function MoreParts({ part, onLoad }: { part: SessionPart; onLoad: (ref: string) => void }) {
  const [busy, setBusy] = useState(false);
  useEffect(() => setBusy(false), [part]);
  return (
    <div className="sp-tail">
      {part.ref ? (
        <button
          type="button"
          className="text"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            onLoad(part.ref as string);
          }}
        >
          {busy ? t("Loading…") : t("Show {n} more {n:part|parts}", { n: fmtCount(part.hidden ?? 0) })}
        </button>
      ) : (
        <span>{t("{n} more {n:part|parts} not shown", { n: fmtCount(part.hidden ?? 0) })}</span>
      )}
    </div>
  );
}

/** A subagent's conversation, in a fold where it began. */
function SubagentRow({ row }: { row: Row }) {
  const { id } = useContext(PanelCtx);
  const sub = row.part.sub as SessionSubagent;
  return (
    <FoldRow
      kind="subagent"
      keyOf={row.key}
      name={t("Subagent {id}", { id: sub.id.slice(0, 12) })}
      line={subagentLine(sub)}
    >
      <SessionPanel id={id} agent={sub.id} />
    </FoldRow>
  );
}

const PartRow = memo(function PartRow({ row, hit, onLoad }: { row: Row; hit: boolean; onLoad: (ref: string) => void }) {
  const p = row.part;
  let body: React.ReactNode;
  if (p.kind === "subagent" && p.sub) {
    body = <SubagentRow row={row} />;
  } else if (p.kind === "more") {
    body = <MoreParts part={p} onLoad={onLoad} />;
  } else if (p.kind === "tool_use") {
    body = (
      <FoldRow kind="tool" keyOf={row.key} name={p.name || t("Tool")} line={toolSummary(p.text)}>
        <div className="sp-label">{t("Input")}</div>
        <pre className="sp-pre">{prettyInput(p.text)}</pre>
        <PartTail part={p} onLoad={onLoad} />
        <div className="sp-label">{t("Result")}</div>
        {row.result ? (
          <>
            <pre className="sp-pre">{row.result.text || t("(empty)")}</pre>
            <PartTail part={row.result} onLoad={onLoad} />
          </>
        ) : (
          <div className="sp-note">{t("Its result is not on the pages loaded.")}</div>
        )}
      </FoldRow>
    );
  } else if (p.kind === "tool_result") {
    body = (
      <FoldRow kind="tool" keyOf={row.key} name={t("Tool result")} line={toolSummary(p.text)}>
        <pre className="sp-pre">{p.text || t("(empty)")}</pre>
        <PartTail part={p} onLoad={onLoad} />
      </FoldRow>
    );
  } else if (p.kind === "thinking") {
    body = (
      <FoldRow
        kind="think"
        keyOf={row.key}
        name={t("Thinking")}
        line={t("{n} {n:character|characters}", { n: fmtCompact(p.text.length + (p.cut || 0)) })}
      >
        <div className="sp-plain">{p.text}</div>
        <PartTail part={p} onLoad={onLoad} />
      </FoldRow>
    );
  } else if (p.kind === "context" || p.role === "system") {
    body = (
      <FoldRow
        kind="context"
        keyOf={row.key}
        name={p.kind === "context" ? t("Context") : t("System")}
        line={[
          p.name,
          t("{n} {n:character|characters}", { n: fmtCompact(p.text.length + (p.cut || 0) + (p.gone || 0)) }),
        ]
          .filter(Boolean)
          .join(" · ")}
      >
        <div className="sp-plain">{p.text}</div>
        <PartTail part={p} onLoad={onLoad} />
      </FoldRow>
    );
  } else if (p.kind === "image") {
    body = <span className="sp-chip">{t("Image")}</span>;
  } else if (p.role === "user") {
    body = (
      <div className="sp-user">
        <div className="sp-who">{t("User")}</div>
        <LongText className="sp-plain" text={p.text} keyOf={row.key} />
        <PartTail part={p} onLoad={onLoad} />
      </div>
    );
  } else if (p.kind === "text") {
    body = (
      <div className="sp-answer ai-output">
        <MarkdownView text={p.text} />
        <PartTail part={p} onLoad={onLoad} />
      </div>
    );
  } else {
    body = (
      <>
        <LongText className="sp-plain" text={p.text} keyOf={row.key} />
        <PartTail part={p} onLoad={onLoad} />
      </>
    );
  }
  return (
    <li className={`sp-item ${p.role}${hit ? " hit" : ""}`}>
      {row.label && <div className="sp-model">{row.label}</div>}
      {body}
      {row.meta && (
        <div className="sp-meta">
          {turnLine(row.meta)}
          {row.meta.uncertain && (
            <span
              className="sp-doubt"
              title={t(
                "These figures are of the ledger row paired with this request by its time and size; another row fits it nearly as well.",
              )}
            >
              {t("pairing uncertain")}
            </span>
          )}
        </div>
      )}
    </li>
  );
});

const statusText = (x: SessionTurn): string =>
  x.kind === "ok" || x.kind === "error" ? String(x.status || "—") : kindLabel(x.kind);

function dotOf(kind: SessionTurn["kind"]): string {
  if (kind === "ok") return "ok-dot";
  return kind === "rejected" || kind === "retried" ? "warn-dot" : "err-dot";
}

const TurnRow = memo(function TurnRow({ x }: { x: SessionTurn }) {
  const model = x.requested && x.requested !== x.model ? `${x.requested} → ${x.model}` : x.model || x.requested;
  const up =
    x.upBytes > 0
      ? t("prompt {total} · system {system} · tools {tools}", {
          total: fmtCompact(x.upBytes),
          system: fmtCompact(x.upSys),
          tools: fmtCompact(x.upTools),
        })
      : "";
  const rest = [x.stop, x.subagent ? t("subagent {id}", { id: x.subagent.slice(0, 12) }) : "", up]
    .filter(Boolean)
    .join(" · ");
  return (
    <li className={`sp-turn ${x.kind}`}>
      <span className="sp-t mono">{x.t.slice(11, 19)}</span>
      <span className="sp-s">
        <i className={dotOf(x.kind)} />
        {statusText(x)}
      </span>
      <span className="sp-m mono" title={model}>
        {model}
      </span>
      <span className="sp-n">
        {t("in {n}", { n: fmtCompact(x.in + x.cr + x.cw) })} · {t("out {n}", { n: fmtCompact(x.out) })}
      </span>
      <span className="sp-n">{x.unpriced ? "—" : fmtMoney(x.cost)}</span>
      <span className="sp-n">
        {fmtMs(x.ttft)} / {fmtMs(x.ms)}
      </span>
      <span className="sp-x">
        {x.account && <AccountName id={x.accountId} raw={x.account} />}
        {x.account && rest && " · "}
        {rest}
      </span>
      {x.error && <span className="sp-err">{x.error}</span>}
    </li>
  );
});

/* ------------------------------ Panel ------------------------------ */

const SOURCE_LABELS = {
  cli: () => t("From the local transcript"),
  recording: () => t("From magpie's gateway recording"),
  timeline: () => t("No text, only the request timeline"),
};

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

interface Loaded {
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
            ? t("Conversation of subagent {id}", { id: agent.slice(0, 12) })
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
