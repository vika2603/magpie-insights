// The rows of a session's conversation: its parts, a tool call with its result, a turn's figures and a subagent's
// fold.
import type React from "react";
import { createContext, memo, useContext, useEffect, useState } from "react";
import { requestsText } from "../../shared/causes";
import { t } from "../../shared/i18n";
import type { SessionPart, SessionSubagent, SessionTurn } from "../../shared/session";
import { fmtCompact, fmtCount, fmtMoney, fmtMs } from "../format";
import { AccountName } from "./AccountName";
import { ExpandCaret } from "./Icons";
import { MarkdownView } from "./MarkdownView";
import { kindLabel } from "./Primitives";
import { SessionPanel } from "./SessionPanel";

/* ------------------------------ Rows ------------------------------ */

/** A part as the panel shows it: a tool call carries its result, and some parts carry their request's figures. */
export interface Row {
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
export function buildRows(parts: SessionPart[], turns: Map<number, SessionTurn>, prev: Map<string, Row>): Row[] {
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
export const PanelCtx = createContext<{ id: string; open: Set<string> }>({ id: "", open: new Set() });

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
export function CutHitNote({ part, onLoad }: { part: SessionPart; onLoad: (ref: string) => void }) {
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
export const FOOT_COLLAPSE = 8;

/** Text past this length shows its start until opened. */
export const LONG_CHARS = 1500;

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

export const PartRow = memo(function PartRow({
  row,
  hit,
  onLoad,
}: {
  row: Row;
  hit: boolean;
  onLoad: (ref: string) => void;
}) {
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

export const TurnRow = memo(function TurnRow({ x }: { x: SessionTurn }) {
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
