// What a session's conversation is drawn of: the user's messages with what each cost, the model's answers, the steps
// between them folded into a line, a request's figures and where a subagent began.
import type React from "react";
import type { ReactNode } from "react";
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import { requestsText } from "../../shared/causes";
import { t } from "../../shared/i18n";
import {
  type SessionPart,
  type SessionQuestion,
  type SessionSource,
  type SessionSubagent,
  type SessionTurn,
  SUMMARY_NAME,
  textInput,
} from "../../shared/session";
import { fmtChars, fmtClock, fmtCompact, fmtCount, fmtDuration, fmtMoney, fmtMs, fmtTtft } from "../format";
import { useFoundWords } from "../foundWords";
import { AccountName } from "./AccountName";
import { ArrowRightIcon, CopyIcon, ExpandCaret } from "./Icons";
import { JsonView } from "./JsonView";
import { CopyText, MarkdownView } from "./MarkdownView";
import { RemotePicture } from "./Picture";
import { kindLabel, pressable } from "./Primitives";
import { RequestContent } from "./RequestContent";
import {
  answerText,
  askedWords,
  isContext,
  jsonOf,
  LONG_CHARS,
  marksIn,
  type Row,
  type Run,
  showsPlace,
  splitMessage,
  startsJson,
  toolSummary,
  toolsOf,
  withoutMarks,
} from "./sessionRows";
import type { Found } from "./useSession";

/** A tool's input laid out as JSON where it is JSON. */
function prettyInput(input: string): string {
  const text = textInput(input);
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

interface Panel {
  id: string;
  /** Where the conversation was read from; "" before it is. */
  source: SessionSource | "";
  /** The conversation is a subagent's. */
  nested: boolean;
  /** What a subagent was started to do, once known, and what opens its conversation. */
  taskOf?: (subagent: string) => string;
  openAgent?: (subagent: string) => void;
  /** Which folds are open, kept with the panel. */
  open: Set<string>;
  /** Where the words looked for are. */
  found: Found | null;
  /** What each question cost, once known, and whether the session ran on more than one day. */
  questions: readonly SessionQuestion[];
  dated: boolean;
  /** Shows the session's requests from a time on, and the question a request was made for; absent without both. */
  showRequests?: (from: string) => void;
  showSaid?: (time: string) => void;
}

export const PanelCtx = createContext<Panel>({
  id: "",
  source: "",
  nested: false,
  open: new Set(),
  found: null,
  questions: [],
  dated: false,
});

/** Whether a fold is open, as the panel keeps it under any of its `keys`; toggling it keeps the new state. */
function useKeptOpen(...keys: string[]): [boolean, () => void] {
  const { open: openKeys } = useContext(PanelCtx);
  const [open, setOpen] = useState(() => keys.some((k) => openKeys.has(k)));
  const toggle = () => {
    for (const k of keys) openKeys.delete(k);
    if (!open) openKeys.add(keys[0]);
    setOpen(!open);
  };
  return [open, toggle];
}

/** What is left of a part, and the button that loads it; with `now` it is loaded as the part comes on screen. */
function PartTail({ part, onLoad, now = false }: { part: SessionPart; onLoad: (ref: string) => void; now?: boolean }) {
  const [busy, setBusy] = useState(now);
  const drawnRef = useRef(part);
  useEffect(() => {
    if (drawnRef.current !== part) setBusy(false);
    drawnRef.current = part;
  }, [part]);
  const rest = now && part.cut ? part.ref : undefined;
  useEffect(() => {
    if (rest) onLoad(rest);
  }, [rest, onLoad]);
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

/** A one-line row that opens to what it holds: steps, a tool call, a thinking block, a context or a lone tool result. */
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
  /** What the fold is kept open under: one key, or that of each step it may start with as pages are put above it. */
  keyOf: string | string[];
  children: React.ReactNode;
}) {
  const [open, toggle] = useKeptOpen(...[keyOf].flat());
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
  const input = x.in + x.cr + x.cw;
  const used = input + x.out > 0;
  let ended = "";
  if (x.kind === "error") ended = [kindLabel(x.kind), x.status || ""].join(" ").trim();
  else if (x.kind !== "ok") ended = kindLabel(x.kind);
  const parts = [
    x.model || x.requested,
    used && t("in {n}", { n: fmtCompact(input) }),
    used && t("out {n}", { n: fmtCompact(x.out) }),
    used && !x.unpriced && fmtMoney(x.cost),
    x.ms ? fmtMs(x.ms) : "",
    ended,
  ];
  // A figure stays with its unit.
  return parts
    .filter((x) => typeof x === "string" && x !== "")
    .map((x) => String(x).replaceAll(" ", "\u00a0"))
    .join(" · ");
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

/** Tools named in the line of folded steps. */
const TOOLS_NAMED = 3;

/** Characters of a part, those not shown among them. */
const charsOf = (p: SessionPart): number => p.text.length + (p.cut || 0) + (p.gone || 0);

/** What stands for a run of rows: how many there are, and what tells most of them. */
function runLine(run: Run, rows: readonly Row[]): { name: string; line: string } {
  if (run === "contexts") return { name: t("Context"), line: fmtChars(rows.reduce((n, r) => n + charsOf(r.part), 0)) };
  if (run === "subagents")
    return {
      name: t("{n} {n:subagent|subagents}", { n: fmtCount(rows.length) }),
      line: fmtMoney(rows.reduce((n, r) => n + (r.part.sub?.cost ?? 0), 0)),
    };
  const tools = toolsOf(rows);
  const left = tools.length - TOOLS_NAMED;
  const named = tools.slice(0, TOOLS_NAMED).map((x) => (x.n > 1 ? `${x.name} ${fmtCount(x.n)}` : x.name));
  return {
    name: t("{n} steps", { n: fmtCount(rows.filter((r) => !isContext(r.part)).length) }),
    line: [...(tools.length ? named : [t("Thinking")]), ...(left > 0 ? [t("{n} more", { n: left })] : [])].join(" · "),
  };
}

/** A run of rows of a kind in one line, which opens to them. */
export const RunRow = memo(function RunRow({
  run,
  rows,
  onLoad,
}: {
  run: Run;
  rows: readonly Row[];
  onLoad: (ref: string) => void;
}) {
  return (
    <li className="sp-item" data-at={rows[0].part.at}>
      <FoldRow kind={run} keyOf={rows.map((r) => `steps:${r.key}`)} {...runLine(run, rows)}>
        <ol className="sp-steps">
          {rows.map((row) => (
            <PartRow key={row.key} row={row} onLoad={onLoad} />
          ))}
        </ol>
      </FoldRow>
    </li>
  );
});

/** What a question came to: its cost, requests and duration. */
export const spentOn = (q: SessionQuestion): string =>
  [fmtMoney(q.cost), requestsText(q.requests), fmtDuration(q.durationMs)].join(" · ");

/** The time of a question or a subagent's start, with its date when the session ran on more than one day. */
export const askedAt = (q: { t: string }, dated: boolean): string => (dated ? fmtClock(q.t) : fmtClock(q.t).slice(6));

/** What stands for a question whose words are not to be had. */
const unheardText = (): string => t("A new turn; what began it was not recorded");

/** What a question goes by on one line: its words, else what the model answered. */
export const wordsOf = ({ text, reply = "" }: SessionQuestion): string =>
  askedWords(text) || (reply && t("Answer: {text}", { text: reply.replace(/\s+/g, " ") })) || unheardText();

/** The name Codex's app gives an image pasted into it. */
const CLIPPED = /^codex-clipboard-[\w-]+\.\w+$/;

/** The pictures of a message or of what a tool answered, each read once it is near. */
function Pictures({ names }: { names: readonly string[] }) {
  const { id } = useContext(PanelCtx);
  return (
    <div className="sp-pics">
      {names.map((name) => (
        <RemotePicture
          key={name}
          format="session-picture"
          params={{ id, name }}
          alt={t("Image")}
          fallback={(gone) => (gone ? <span className="sp-chip">{t("Image")}</span> : <span className="sp-pic-wait" />)}
        />
      ))}
    </div>
  );
}

/** A turn whose question was not recorded: where it began, and what it came to. */
function UnheardTurn({ q, dated, spent }: { q: SessionQuestion | undefined; dated: boolean; spent: ReactNode }) {
  return (
    <div className="sp-turn-line" title={unheardText()}>
      <span>{q ? askedAt(q, dated) : t("New turn")}</span>
      {spent}
    </div>
  );
}

/** Copies a message; none is offered for one that is not all here. */
function CopyMessage({ part, text }: { part: SessionPart; text: string }) {
  const copy = useContext(CopyText);
  if (!copy || !text || part.cut || part.gone) return null;
  return (
    <button
      type="button"
      className="text icon-btn sp-copy"
      title={t("Copy the message")}
      aria-label={t("Copy the message")}
      onClick={(e) => copy(text, e.currentTarget, t("the message"))}
    >
      <CopyIcon />
    </button>
  );
}

function UserMessage({ row, onLoad }: { row: Row; onLoad: (ref: string) => void }) {
  const { nested, questions, dated, showRequests } = useContext(PanelCtx);
  const { part } = row;
  const q = part.question === undefined ? undefined : questions[part.question];
  const told = [
    nested ? t("Prompt") : part.by && t("Agent {name}", { name: part.by }),
    q && askedAt(q, dated),
    part.midTurn && t("sent during the reply"),
  ]
    .filter(Boolean)
    .join(" · ");
  const { own, put, files } = splitMessage(part.text);
  const spent =
    q &&
    q.requests > 0 &&
    (showRequests ? (
      <button
        type="button"
        className="inline-link sp-spent"
        title={`${spentOn(q)}\n${t("Show the requests made for it")}`}
        onClick={() => showRequests(q.t)}
      >
        {fmtMoney(q.cost)}
      </button>
    ) : (
      <span className="sp-spent" title={spentOn(q)}>
        {fmtMoney(q.cost)}
      </span>
    ));
  if (part.unheard) return <UnheardTurn q={q} dated={dated} spent={spent} />;
  const pictures = [...(part.pictures ?? []), ...(row.pictures ?? [])];
  // Those that could not be found, which only their marks or names tell of.
  const missing = Math.max(0, (row.images ?? marksIn(own)) - pictures.length);
  const listed = pictures.length || missing ? files.filter((f) => !CLIPPED.test(f.name)) : files;
  const words = withoutMarks(own, pictures.length + missing);
  return (
    <div className="sp-user">
      <div className="sp-who">
        <span>{told}</span>
        {spent}
        <CopyMessage part={part} text={words} />
      </div>
      <LongText className="sp-plain" text={words} keyOf={row.key} />
      <PartTail part={part} onLoad={onLoad} />
      {pictures.length > 0 && <Pictures names={pictures} />}
      {listed.length + missing > 0 && (
        <div className="sp-files">
          {missing > 0 && <span className="sp-chip">{missing > 1 ? t("{n} images", { n: missing }) : t("Image")}</span>}
          {listed.map((f) => (
            <span key={f.path} className="sp-chip" title={f.path}>
              {CLIPPED.test(f.name) ? t("Image") : f.name}
            </span>
          ))}
        </div>
      )}
      {put && (
        <FoldRow kind="context" keyOf={`${row.key}:put`} name={t("Context")} line={fmtChars(put.length)}>
          <div className="sp-plain">{put}</div>
        </FoldRow>
      )}
    </div>
  );
}

/** What Claude Code writes in the user's place: that they stopped it, and the summary it went on from. */
const STOPPED = /^\[Request interrupted by user/;
const COMPACTED = /^This session is being continued from a previous conversation/;

/** A tool's answer that is a picture and nothing else. */
const ONLY_IMAGES = /^(?:\s*\[image\])+\s*$/;

/** What the model said, as Markdown, or laid out where it is JSON; the last it said to a message can be copied. */
function Answer({ part, ended, onLoad }: { part: SessionPart; ended: boolean; onLoad: (ref: string) => void }) {
  const text = answerText(part.text);
  const json = useMemo(() => jsonOf(text), [text]);
  return (
    <div className="sp-answer ai-output">
      {json ? <JsonView of={json} /> : <MarkdownView text={text} />}
      {/* JSON is laid out once it is whole. */}
      <PartTail part={part} onLoad={onLoad} now={Boolean(part.cut) && startsJson(text)} />
      {ended && <CopyMessage part={part} text={text} />}
    </div>
  );
}

/** What a tool answered: its words, and the pictures among it. */
function Answered({ part, more = [], onLoad }: { part: SessionPart; more?: string[]; onLoad: (ref: string) => void }) {
  const pictures = [...(part.pictures ?? []), ...more];
  const text = useMemo(() => {
    const json = jsonOf(part.text);
    return json ? JSON.stringify(json, null, 2) : part.text;
  }, [part.text]);
  return (
    <>
      {!(pictures.length && ONLY_IMAGES.test(part.text)) && <pre className="sp-pre">{text || t("(empty)")}</pre>}
      <PartTail part={part} onLoad={onLoad} now />
      {pictures.length > 0 && <Pictures names={pictures} />}
    </>
  );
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

/** Where a subagent began: what it was started to do, which opens its conversation. */
function SubagentRow({ sub }: { sub: SessionSubagent }) {
  const { taskOf, openAgent } = useContext(PanelCtx);
  const task = taskOf?.(sub.id) || sub.id.slice(0, 12);
  return (
    <button
      type="button"
      className="sp-fold-line sp-sent"
      title={`${task}\n${subagentLine(sub)}`}
      disabled={!openAgent}
      onClick={() => openAgent?.(sub.id)}
    >
      <ArrowRightIcon />
      <b>{t("Subagent")}</b>
      <span className="sp-fold-sum">{task}</span>
      <span>{fmtMoney(sub.cost)}</span>
    </button>
  );
}

interface PartRowProps {
  row: Row;
  /** The model said nothing after it before the user's next message. */
  ended?: boolean;
  onLoad: (ref: string) => void;
}

export const PartRow = memo(function PartRow({ row, ended = false, onLoad }: PartRowProps) {
  const { found, source } = useContext(PanelCtx);
  const hit = found !== null && showsPlace(row, found);
  const itemRef = useRef<HTMLLIElement | null>(null);
  useFoundWords(itemRef, hit ? found.terms : undefined);
  const p = row.part;
  let body: React.ReactNode;
  if (p.kind === "subagent" && p.sub) {
    body = <SubagentRow sub={p.sub} />;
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
          <Answered part={row.result} more={row.pictures} onLoad={onLoad} />
        ) : (
          <div className="sp-note">
            {source === "recording" ? t("Not in magpie's recording") : t("Its result is not on the pages loaded.")}
          </div>
        )}
      </FoldRow>
    );
  } else if (p.kind === "tool_result") {
    body = (
      <FoldRow kind="tool" keyOf={row.key} name={t("Tool result")} line={toolSummary(p.text)}>
        <Answered part={p} more={row.pictures} onLoad={onLoad} />
      </FoldRow>
    );
  } else if (p.kind === "thinking") {
    body = (
      <FoldRow kind="think" keyOf={row.key} name={t("Thinking")} line={fmtChars(p.text.length + (p.cut || 0))}>
        <div className="sp-plain">{p.text}</div>
        <PartTail part={p} onLoad={onLoad} />
      </FoldRow>
    );
  } else if (p.role === "user" && STOPPED.test(p.text)) {
    body = <div className="sp-stopped">{t("Stopped by the user")}</div>;
  } else if (p.kind === "context" || isContext(p) || (p.role === "user" && COMPACTED.test(p.text))) {
    let name = t("Context");
    if (p.name === SUMMARY_NAME) name = t("Summary of the conversation before");
    else if (p.role === "system" && p.kind !== "context") name = t("System");
    else if (COMPACTED.test(p.text)) name = t("Summary of the conversation before");
    body = (
      <FoldRow
        kind="context"
        keyOf={row.key}
        name={name}
        line={[p.name !== SUMMARY_NAME && p.name, fmtChars(charsOf(p))].filter(Boolean).join(" · ")}
      >
        <div className="sp-plain">{p.text}</div>
        <PartTail part={p} onLoad={onLoad} />
      </FoldRow>
    );
  } else if (p.kind === "image") {
    body = p.pictures ? <Pictures names={p.pictures} /> : <span className="sp-chip">{t("Image")}</span>;
  } else if (p.role === "user") {
    body = <UserMessage row={row} onLoad={onLoad} />;
  } else if (p.kind === "text") {
    body = <Answer part={p} ended={ended} onLoad={onLoad} />;
  } else {
    body = (
      <>
        <LongText className="sp-plain" text={p.text} keyOf={row.key} />
        <PartTail part={p} onLoad={onLoad} />
      </>
    );
  }
  return (
    <li
      ref={itemRef}
      className={`sp-item${hit ? " hit" : ""}`}
      data-at={p.midTurn ? undefined : p.at}
      data-question={p.question}
    >
      {row.label && <div className="sp-model">{row.label}</div>}
      {body}
      {row.meta && (
        <div className={`sp-meta ${row.meta.kind === "ok" ? "" : "bad"}`.trim()}>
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

/** How an answer ends that came to its own end, or to a tool's call. */
const ENDED = /^(?:end_turn|tool_use|tool_calls?|stop|stop_sequence|completed|function_call)$/i;

/** What a request's line leaves out, and what it carried. */
function TurnDetail({ x }: { x: SessionTurn }) {
  const { id, questions, showSaid } = useContext(PanelCtx);
  const facts: [string, ReactNode][] = [
    [t("Route number"), x.routeId || "—"],
    [t("Requested model"), x.requested !== x.served && x.requested !== x.model && x.requested],
    [t("Gateway key"), x.keyName],
    [t("Endpoint"), x.endpoint && <code className="mono">{x.endpoint}</code>],
    [t("Input"), fmtCount(x.in)],
    [t("Cache read"), fmtCount(x.cr)],
    [t("Cache write"), fmtCount(x.cw)],
    [t("Output"), fmtCount(x.out)],
    [t("Reasoning tokens"), x.reasoning > 0 && fmtCount(x.reasoning)],
    [
      t("Sent"),
      x.upBytes > 0 &&
        t("prompt {total} · system {system} · tools {tools}", {
          total: fmtCompact(x.upBytes),
          system: fmtCompact(x.upSys),
          tools: fmtCompact(x.upTools),
        }),
    ],
    [t("Stop reason"), x.stop],
  ];
  return (
    <div className="req-detail sp-turn-more">
      <div className="req-facts">
        {facts.map(
          ([name, value]) =>
            value && (
              <span key={name}>
                <b>{name}</b> {value}
              </span>
            ),
        )}
        {showSaid && questions.length > 0 && (
          <button type="button" className="text action" onClick={() => showSaid(x.t)}>
            {t("Show its question in the conversation")}
          </button>
        )}
      </div>
      <RequestContent route={x.routeId} time={x.t} ms={x.ms} session={id} />
    </div>
  );
}

export const TurnRow = memo(function TurnRow({ x }: { x: SessionTurn }) {
  const { nested } = useContext(PanelCtx);
  const [open, toggle] = useKeptOpen(`turn:${x.at}`);
  // The model asked for, the one it was sent to and the one that answered, each where it differs from the one before.
  const models = [x.requested, x.model, x.served].filter((m, i, all) => m && m !== all[i - 1]);
  // The one that answered; what was asked for is a click away.
  const model = models.at(-1);
  const by = x.subagent && !nested ? t("subagent {id}", { id: x.subagent.slice(0, 12) }) : "";
  const rest = [by, x.stop && !ENDED.test(x.stop) && x.stop].filter(Boolean).join(" · ");
  return (
    <li>
      <div className={`sp-turn ${x.kind}`} aria-expanded={open} {...pressable(toggle)}>
        <span className="sp-t mono">
          <ExpandCaret open={open} />
          {x.t.slice(11, 19)}
        </span>
        <span className="sp-s" title={statusText(x)}>
          <i className={dotOf(x.kind)} />
          {x.kind === "ok" ? <span className="sr-only">{statusText(x)}</span> : statusText(x)}
        </span>
        <span className="sp-m mono" title={models.join(" → ")}>
          {model}
        </span>
        <span className="sp-x">
          {x.account && <AccountName id={x.accountId} raw={x.account} />}
          {x.account && rest && " · "}
          {rest}
        </span>
        <span className="sp-n">
          {t("in {n}", { n: fmtCompact(x.in + x.cr + x.cw) })} · {t("out {n}", { n: fmtCompact(x.out) })}
        </span>
        <span className="sp-n">{x.unpriced ? "—" : fmtMoney(x.cost)}</span>
        <span className="sp-n">
          {fmtTtft(x.ttft)} / {fmtMs(x.ms)}
        </span>
        {x.error && <span className="sp-err">{x.error}</span>}
      </div>
      {open && <TurnDetail x={x} />}
    </li>
  );
});
