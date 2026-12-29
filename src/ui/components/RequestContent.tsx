// What a request carried, under its details: what it added to the conversation and what the model answered, from the
// agent's file of the session or magpie's recording of it; and where magpie's request archive has it the whole of it,
// by its parameters, system prompt, tools and messages, and as it was sent. Else why not, and how to have it from now on.
import type React from "react";
import { useContext, useEffect, useState } from "react";
import { fmtBytes } from "../../shared/aiImages";
import { t } from "../../shared/i18n";
import type {
  RequestContent as Content,
  ContentPart,
  NoContentReason,
  NoExchangeReason,
  RequestExchange,
  RequestOutline,
  SentMessage,
} from "../../shared/requestContent";
import { type SessionPart, SUMMARY_NAME } from "../../shared/session";
import { fmtCompact, fmtCount } from "../format";
import { call, failureMessage } from "../transport";
import { SegGroup } from "./Controls";
import { CopyIcon, ExpandCaret } from "./Icons";
import { CopyText } from "./MarkdownView";
import { RequestRoute } from "./RequestRoute";
import { toolSummary } from "./sessionRows";
import "../styles/request-content.css";

/** Characters of a text that is shown open, of what was added and of the answer. */
const OPEN_ADDED = 1200;
const OPEN_ANSWER = 4000;
const LEAD_CHARS = 160;
/** Messages of a whole request listed at first, its last. */
const LAST_MESSAGES = 30;

function whyText(why: NoContentReason): string {
  switch (why) {
    case "hidden":
      return t("Conversation content is turned off in the plugin settings.");
    case "remote":
      return t("This magpie runs on another machine, where Insights cannot read what its requests carried.");
    case "off":
      return t('To see the whole of new requests, turn on "Request archive" at the top of Usage › Requests in magpie.');
    case "bucket":
      return t("magpie keeps its requests in your sync bucket only, which Insights does not read.");
    case "missing":
      return t(
        "This request is not in magpie's request archive: it was made before the archive was on, or was removed to keep the archive within its size.",
      );
    case "large":
      return t("What this request carried is too large to show here.");
    case "unread":
      return t("What this request carried could not be read.");
  }
}

function whyNoExchange(why: NoExchangeReason): string {
  switch (why) {
    case "unnamed":
      return t("The request named no session, so what it added to a conversation cannot be told.");
    case "gone":
      return t("This computer has no file of this session, so what the request said cannot be shown.");
    case "agent":
      return t("Insights does not read this agent's files request by request; the conversation has what was said.");
    case "absent":
      return t(
        "The session has no answer of this request, as when it failed or was one the agent makes for itself, such as for a title.",
      );
    case "unread":
      return t("The agent's file of this session could not be read.");
  }
}

interface FoldProps {
  name: string;
  /** What it begins with, or is made of. */
  lead?: string;
  size?: string;
  open?: boolean;
  /** What its button copies. */
  copied?: string;
  code?: boolean;
  children: React.ReactNode;
}

function Fold({ name, lead, size, open: opens = false, copied, code = false, children }: FoldProps) {
  const [open, setOpen] = useState(opens);
  const copy = useContext(CopyText);
  return (
    <div className={`rc-fold${open ? " open" : ""}`}>
      <div className="rc-line">
        <button type="button" className="rc-name" aria-expanded={open} onClick={() => setOpen(!open)}>
          <ExpandCaret open={open} />
          <b className={code ? "mono" : undefined}>{name}</b>
          {lead && !open && <span className="rc-lead">{lead}</span>}
        </button>
        {size && <span className="rc-size">{size}</span>}
        {copied && copy && (
          <button
            type="button"
            className="text icon-btn"
            title={t("Copy")}
            aria-label={t("Copy {name}", { name })}
            onClick={(e) => copy(copied, e.currentTarget, name)}
          >
            <CopyIcon />
          </button>
        )}
      </div>
      {open && <div className="rc-in">{children}</div>}
    </div>
  );
}

const charsOf = (p: SessionPart): number => p.text.length + (p.cut ?? 0) + (p.gone ?? 0);
const inChars = (n: number): string => t("{n} {n:character|characters}", { n: fmtCompact(n) });
const leadOf = (text: string): string =>
  text
    .slice(0, 4 * LEAD_CHARS)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, LEAD_CHARS);

function nameOf(p: SessionPart): string {
  switch (p.kind) {
    case "tool_use":
      return p.name || t("Tool");
    case "tool_result":
      return p.name ? t("Result of {tool}", { tool: p.name }) : t("Tool result");
    case "thinking":
      return t("Thinking");
    case "image":
      return t("Image");
    case "context":
      return p.name === SUMMARY_NAME ? t("Summary of the conversation before") : p.name || t("Context");
  }
  if (p.by) return t("Agent {name}", { name: p.by });
  if (p.role === "user") return t("User message");
  return p.role === "assistant" ? t("Reply") : t("System");
}

function PartText({ part: p }: { part: SessionPart }) {
  return (
    <>
      <pre className="rc-body">{p.text || t("(empty)")}</pre>
      {(p.cut ?? 0) + (p.gone ?? 0) > 0 && (
        <p className="rc-note">
          {t("{n} more {n:character|characters} not shown", { n: fmtCompact((p.cut ?? 0) + (p.gone ?? 0)) })}
        </p>
      )}
    </>
  );
}

function PartFold({ part: p, open }: { part: SessionPart; open: boolean }) {
  if (p.kind === "image") return <p className="rc-note">{[nameOf(p), p.text].filter(Boolean).join(" · ")}</p>;
  return (
    <Fold
      name={nameOf(p)}
      code={p.kind === "tool_use"}
      lead={p.kind === "tool_use" ? toolSummary(p.text) : leadOf(p.text)}
      size={inChars(charsOf(p))}
      open={open}
      copied={p.text}
    >
      <PartText part={p} />
    </Fold>
  );
}

function Side({ title, parts, none, opens }: { title: string; parts: SessionPart[]; none: string; opens: number }) {
  // Of many parts only what was said in words is open.
  const isOpen = (p: SessionPart): boolean =>
    charsOf(p) <= opens && p.kind !== "thinking" && p.kind !== "context" && (parts.length < 4 || p.kind === "text");
  return (
    <section className="rc-side">
      <h4>
        {title}
        {parts.length > 0 && <span>{inChars(parts.reduce((n, p) => n + charsOf(p), 0))}</span>}
      </h4>
      {parts.length ? (
        parts.map((p) => <PartFold key={p.at} part={p} open={isOpen(p)} />)
      ) : (
        <p className="rc-note">{none}</p>
      )}
    </section>
  );
}

const COPIES: Record<RequestExchange["from"], () => string> = {
  agent: () => t("From the agent's own file of the session."),
  recording: () => t("From magpie's recording of the gateway's conversations."),
  archive: () => t("From magpie's request archive."),
};

function Exchange({ x }: { x: RequestExchange }) {
  const notes = [
    COPIES[x.from](),
    x.byTime && t("The agent keeps no id of an answer, so this one was found by when it was written."),
    x.partial && t("The request before was too far back to be read, so more may have been added."),
  ];
  return (
    <>
      <Side
        title={t("Added to the conversation")}
        parts={x.added}
        opens={OPEN_ADDED}
        none={t("Nothing: the request sent again what the one before had.")}
      />
      <Side
        title={t("The model answered")}
        parts={x.answer}
        opens={OPEN_ANSWER}
        none={t("Nothing was kept of its answer.")}
      />
      <p className="rc-note">{notes.filter(Boolean).join(" ")}</p>
    </>
  );
}

function Fields({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="rc-fields">
      {rows.map(([name, value]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** How the page names a request to the server. */
interface Named {
  route: number;
  time: string;
  ms: number;
  session: string;
}

function MessageFold({ m, of, open }: { m: SentMessage; of: Named; open: boolean }) {
  const [whole, setWhole] = useState<SentMessage | null>(null);
  const [state, setState] = useState<"" | "busy" | "failed">("");
  const shown = whole ?? m;
  const cut = !whole && m.parts.some((p) => p.cut);
  const load = async () => {
    setState("busy");
    try {
      const got = await call<Content>("request-content", { ...of, message: m.at });
      setWhole(got.request?.outline?.messages[0] ?? null);
      setState("");
    } catch {
      setState("failed");
    }
  };
  const [first] = m.parts;
  return (
    <Fold
      name={`${m.at + 1} · ${m.role}`}
      lead={[
        m.parts.length > 1 && t("{n} {n:part|parts}", { n: fmtCount(m.parts.length) }),
        first && first.kind !== "text" && nameOf(first),
        first && leadOf(first.text),
      ]
        .filter(Boolean)
        .join(" · ")}
      size={inChars(m.chars)}
      open={open}
    >
      {shown.parts.map((p) => (
        <PartFold key={p.at} part={p} open={shown.parts.length === 1} />
      ))}
      {cut && (
        <button type="button" className="text" disabled={state === "busy"} onClick={() => void load()}>
          {state === "busy" ? t("Loading…") : t("Load all of this message")}
        </button>
      )}
      {state === "failed" && <p className="rc-note bad">{t("What this request carried could not be read.")}</p>}
    </Fold>
  );
}

/** The messages with words of the user's own, and of them only those. */
const usersOwn = (messages: readonly SentMessage[]): SentMessage[] =>
  messages.flatMap((m) => {
    const parts = m.role === "user" ? m.parts.filter((p) => p.kind === "text" && !p.by) : [];
    return parts.length ? [{ ...m, parts, chars: parts.reduce((n, p) => n + charsOf(p), 0) }] : [];
  });

function Messages({ messages: sent, of, open }: { messages: SentMessage[]; of: Named; open: boolean }) {
  const [all, setAll] = useState(sent.length <= LAST_MESSAGES);
  const [own, setOwn] = useState(false);
  const asked = usersOwn(sent);
  const messages = own ? asked : sent;
  const before = own ? 0 : messages.length - LAST_MESSAGES;
  return (
    <Fold name={t("Messages")} size={fmtCount(sent.length)} open={open}>
      {asked.length > 0 && asked.length < sent.length && (
        <SegGroup
          className="rc-whose"
          label={t("Which messages to show")}
          items={[
            ["all", t("All {n}", { n: fmtCount(sent.length) })],
            ["user", t("The user's {n}", { n: fmtCount(asked.length) })],
          ]}
          current={own ? "user" : "all"}
          onSelect={(whose) => setOwn(whose === "user")}
        />
      )}
      {!all && !own && (
        <button type="button" className="text" onClick={() => setAll(true)}>
          {t("Show the {n} before these", { n: fmtCount(before) })}
        </button>
      )}
      {(all || own ? messages : messages.slice(before)).map((m) => (
        <MessageFold key={`${m.at}:${own}`} m={m} of={of} open={open && !own && m.at === messages.length - 1} />
      ))}
    </Fold>
  );
}

function Outline({ o, of, open }: { o: RequestOutline; of: Named; open: boolean }) {
  return (
    <>
      <Fold name={t("Parameters")} lead={o.params.map(([k, v]) => `${k}: ${v}`).join(" · ")} open={open}>
        <Fields rows={o.params} />
      </Fold>
      {o.system.length > 0 && (
        <Fold
          name={t("System prompt")}
          lead={leadOf(o.system[0].text)}
          size={inChars(o.system.reduce((n, p) => n + charsOf(p), 0))}
          copied={o.system.map((p) => p.text).join("\n\n")}
        >
          {o.system.map((p) => (
            <PartText key={p.at} part={p} />
          ))}
        </Fold>
      )}
      {o.tools.length > 0 && (
        <Fold
          name={t("Tools")}
          lead={o.tools.map((x) => x.name).join(", ")}
          size={`${fmtCount(o.tools.length)} · ${inChars(o.tools.reduce((n, x) => n + x.chars, 0))}`}
        >
          {o.tools.map((x, k) => (
            <Fold key={`${k}:${x.name}`} code name={x.name} size={inChars(x.chars)} copied={x.text}>
              <pre className="rc-body">{x.text}</pre>
              {x.cut && <p className="rc-note">{t("Only its start is shown.")}</p>}
            </Fold>
          ))}
        </Fold>
      )}
      <Messages messages={o.messages} of={of} open={open} />
    </>
  );
}

/** One way of a request as it was sent. */
function Sent({ part: p, title, children }: { part: ContentPart; title: string; children?: React.ReactNode }) {
  return (
    <section className="rc-side">
      <h4>
        {title}
        <span className="mono">{p.head}</span>
        <span>{fmtBytes(p.bytes)}</span>
      </h4>
      {children}
      {p.words && (
        <Fold name={t("Its words")} lead={leadOf(p.words)} size={inChars(p.words.length)} copied={p.words}>
          <pre className="rc-body">{p.words}</pre>
        </Fold>
      )}
      {p.headers.length > 0 && (
        <Fold name={t("Headers")} size={fmtCount(p.headers.length)}>
          <Fields rows={p.headers} />
        </Fold>
      )}
      <Fold name={t("The body as it was sent")} size={fmtBytes(p.bytes)} copied={p.body}>
        <pre className="rc-body">{p.body || t("(empty)")}</pre>
        {p.cut && <p className="rc-note">{t("Only its start is shown.")}</p>}
      </Fold>
    </section>
  );
}

export function RequestContent({ route, time, ms, session }: Named) {
  const [got, setGot] = useState<Content | null>(null);
  useEffect(() => {
    const ac = new AbortController();
    call<Content>("request-content", { route, time, ms, session }, { signal: ac.signal }).then(
      (x) => setGot(x),
      (e) => {
        if (!ac.signal.aborted) setGot({ why: "unread", error: failureMessage(e) });
      },
    );
    return () => ac.abort();
  }, [route, time, ms, session]);

  if (!got)
    return (
      <div className="rc">
        <div className="rc" role="status" aria-label={t("Loading…")}>
          <span className="skeleton rc-awaited" />
          <span className="skeleton rc-awaited" />
        </div>
      </div>
    );
  const { exchange, exchangeWhy, request, response, why } = got;
  const missing = [exchangeWhy && !request && whyNoExchange(exchangeWhy), why && whyText(why), got.error].filter(
    Boolean,
  );
  return (
    <div className="rc">
      {exchange && <Exchange x={exchange} />}
      {request && (
        <Sent part={request} title={t("The whole request")}>
          {request.outline && <Outline o={request.outline} of={{ route, time, ms, session }} open={!exchange} />}
        </Sent>
      )}
      {response && <Sent part={response} title={t("The whole answer")} />}
      {missing.length > 0 && <p className="rc-note">{missing.join(" ")}</p>}
      {got.routed && <RequestRoute route={route} time={time} />}
    </div>
  );
}
