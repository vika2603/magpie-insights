// The head of an open session. Over the pane, its title row: what it is called and what can be done with it, or a box for
// the words looked for in the conversation. Where the conversation starts: who ran it where and when, and what the whole
// of it came to.
import { type ReactNode, useEffect, useRef, useState } from "react";
import { requestsText } from "../../shared/causes";
import { t } from "../../shared/i18n";
import { isTalkId, type SessionHead } from "../../shared/session";
import { fmtCount, fmtDuration, fmtMoney, fmtPct, fmtSpan } from "../format";
import { ArrowLeftIcon, CloseIcon, MoreIcon, SearchIcon, SparkleIcon } from "./Icons";
import { MenuItem, MenuPop } from "./Menu";
import { imeKey } from "./Primitives";
import { launchedText, subagentsText } from "./SessionAgents";

/** What the list tells of a session, which its head shows until the session is read. */
export interface SessionNamed {
  id: string;
  title: string;
  agent: string;
  folder: string;
}

export const folderName = (folder: string): string => folder.split("/").pop() || "";

/** What a session is called: its title, or without one its agent, folder and the start of its id. */
export const sessionName = (s: SessionNamed): string =>
  s.title || [s.agent, folderName(s.folder), s.id.slice(0, 8)].filter(Boolean).join(" · ");

/** The session as it was read, or until then as the list tells of it. */
const readOr = (named: SessionNamed, head: SessionHead | null): SessionNamed =>
  head ? { id: named.id, title: head.title || named.title, agent: head.agent, folder: head.folder } : named;

/** What the AI is asked about the session. */
const askText = (id: string, head: SessionHead): string =>
  t(
    "Help me break down session {id} (agent={agent}, models={models}{folder}, total cost={cost}, requests={calls}): explain what its cost went to, and check whether its cache hit rate and context can be improved.",
    {
      id,
      agent: head.agent || "—",
      models: head.models.join(", ") || "—",
      folder: head.folder ? t(", folder={folder}", { folder: head.folder }) : "",
      cost: fmtMoney(head.cost),
      calls: fmtCount(head.calls),
    },
  );

const doneText = (id: string, head: SessionHead): string =>
  t(
    "What was done in session {id} (agent={agent}, {from} to {to})? Read what the user asked first, then only as much of the rest as you need, and tell me by task what was done and where it stands.",
    { id, agent: head.agent || "—", from: head.first, to: head.last },
  );

export interface SessionActions {
  onClose: () => void;
  /** Shows the session's requests in the request log, or those of one subagent. */
  onRecords: (head: SessionHead, subagent?: string) => void;
  /** Opens another session in this one's place. */
  onSession: (id: string) => void;
  onAskAi: (prompt: string) => void;
  onCopy: (text: string, btn: HTMLElement | null, what: string) => void;
}

/** What the reader looks for in the conversation. */
export interface SessionFind {
  /** The words in the box; null while it is closed. */
  words: string | null;
  busy: boolean;
  missed: boolean;
  /** Opens the box, with the words last found in it. */
  open: () => void;
  set: (words: string) => void;
  run: () => void;
  close: () => void;
}

function FindRow({ find, focus }: { find: SessionFind; focus: boolean }) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (focus) inputRef.current?.select();
  }, [focus]);
  const words = find.words ?? "";
  return (
    <form
      className="sp-top"
      onSubmit={(e) => {
        e.preventDefault();
        find.run();
      }}
    >
      <label className="search-box">
        <SearchIcon />
        <input
          ref={inputRef}
          type="search"
          value={words}
          placeholder={t("Find words in the conversation")}
          aria-label={t("Find words in the conversation")}
          onChange={(e) => find.set(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Escape" || imeKey(e.nativeEvent)) return;
            // It closes the box, not the session.
            e.stopPropagation();
            find.close();
          }}
        />
      </label>
      <button type="submit" className="text" disabled={find.busy || !words.trim()}>
        {find.busy ? t("Finding…") : t("Find")}
      </button>
      <span className="sp-miss" role="status" title={t("No message or tool call has all of these words.")}>
        {find.missed && t("Not found")}
      </span>
      <button
        type="button"
        className="text icon-btn"
        title={t("Stop finding (Esc)")}
        aria-label={t("Stop finding")}
        onClick={find.close}
      >
        <CloseIcon size={16} />
      </button>
    </form>
  );
}

interface SessionTopProps extends Omit<SessionActions, "onRecords" | "onSession"> {
  named: SessionNamed;
  /** After the title. */
  children?: ReactNode;
  /** Null until the session is read. */
  head: SessionHead | null;
  /** Null where the conversation cannot be searched. */
  find: SessionFind | null;
}

export function SessionTop({ named, head, find, children, onClose, onAskAi, onCopy }: SessionTopProps) {
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  // The keys go to the box the reader opens, not to one that comes with the session, for words not found.
  const [opened, setOpened] = useState(false);
  if (find && find.words !== null) return <FindRow find={find} focus={opened} />;
  const { id } = named;
  const shown = readOr(named, head);
  const copy = (text: string, what: string) => {
    setMenu(null);
    onCopy(text, menu, what);
  };

  return (
    <div className="sp-top">
      <h2 className={`sp-title${shown.title ? "" : " bare"}`} title={shown.title || undefined}>
        {sessionName(shown)}
      </h2>
      {children}
      {find && (
        <button
          type="button"
          className="text"
          title={t("Find words in the conversation")}
          aria-label={t("Find words in the conversation")}
          onClick={() => {
            find.open();
            setOpened(true);
          }}
        >
          <SearchIcon />
          <span>{t("Find")}</span>
        </button>
      )}
      {head && (
        <>
          <button
            type="button"
            className="text"
            title={t("Ask AI what the cost went to and what could be improved")}
            aria-label={t("Break down with AI")}
            onClick={() => onAskAi(askText(id, head))}
          >
            <SparkleIcon />
            <span>{t("Break down with AI")}</span>
          </button>
          <button
            type="button"
            className="text icon-btn"
            title={t("More actions")}
            aria-label={t("More actions")}
            aria-haspopup="menu"
            aria-expanded={menu !== null}
            onClick={(e) => setMenu(menu ? null : e.currentTarget)}
          >
            <MoreIcon />
          </button>
        </>
      )}
      <button
        type="button"
        className="text icon-btn sp-close"
        title={t("Close (Esc)")}
        aria-label={t("Close")}
        onClick={onClose}
      >
        <CloseIcon size={16} />
      </button>
      {menu && head && (
        <MenuPop anchor={menu} label={t("More actions")} width={250} onClose={() => setMenu(null)}>
          <MenuItem
            onClick={() => {
              setMenu(null);
              onAskAi(doneText(id, head));
            }}
          >
            {t("Ask AI what was done in it")}
          </MenuItem>
          {head.resume && (
            <MenuItem title={head.resume} onClick={() => copy(head.resume, t("the command"))}>
              {t("Copy the command that resumes it")}
            </MenuItem>
          )}
          {!isTalkId(id) && (
            <MenuItem title={id} onClick={() => copy(id, t("Session ID"))}>
              {t("Copy the session ID")}
            </MenuItem>
          )}
          {head.cwd && (
            <MenuItem title={head.cwd} onClick={() => copy(head.cwd, t("the folder"))}>
              {t("Copy the folder's path")}
            </MenuItem>
          )}
        </MenuPop>
      )}
    </div>
  );
}

interface SessionAboutProps extends Pick<SessionActions, "onRecords" | "onSession"> {
  named: SessionNamed;
  /** Null until the session is read. */
  head: SessionHead | null;
  /** Shows its agents; null where they cannot be read. */
  onAgents: (() => void) | null;
}

/** Who ran the session, where and when, and what the whole of it came to. */
export function SessionAbout({ named, head, onAgents, onRecords, onSession }: SessionAboutProps) {
  const { title, agent, folder } = readOr(named, head);
  const models = head?.models ?? [];
  const facts = [
    title && agent,
    title && folderName(folder) && <span title={head?.cwd || folder}>{folderName(folder)}</span>,
    models.length > 0 && (
      <span title={models.join(", ")}>{models[0] + (models.length > 1 ? ` +${models.length - 1}` : "")}</span>
    ),
    head && fmtSpan(head.first, head.last),
    head && head.durationMs > 0 && fmtDuration(head.durationMs),
  ].filter(Boolean);
  const kin = head && [
    head.subagents && subagentsText(head.subagents, head.cost),
    head.launched && launchedText(head.launched),
  ];
  const parent = head?.parent;
  return (
    <div className="sp-head">
      {parent && (
        <button
          type="button"
          className="text sp-parent"
          title={t("The session that launched this one")}
          onClick={() => onSession(parent.id)}
        >
          <ArrowLeftIcon />
          <span>{parent.title || parent.id.slice(0, 8)}</span>
        </button>
      )}
      <p className="sp-facts">
        {facts.map((x, i) => (
          // The facts keep their places as the head comes in.
          <span key={i}>{x}</span>
        ))}
      </p>
      <p className="sp-figs">
        {head && <Figures head={head} onRecords={isTalkId(named.id) ? null : () => onRecords(head)} />}
        {kin
          ?.filter((x) => x !== undefined)
          .map((text) => (
            <span key={text}>
              {onAgents ? (
                <button type="button" className="inline-link" onClick={onAgents}>
                  {text}
                </button>
              ) : (
                text
              )}
            </span>
          ))}
      </p>
    </div>
  );
}

/** What the whole session came to; its requests lead to the request log, where they can be told by a session's id. */
function Figures({ head, onRecords }: { head: SessionHead; onRecords: (() => void) | null }) {
  if (head.calls === null)
    return (
      <>
        <b>≈ {fmtMoney(head.cost)}</b>
        <span>{t("magpie's estimate from the transcript; it did not go through the gateway")}</span>
      </>
    );
  return (
    <>
      <span>
        {t("Whole session")} <b>{fmtMoney(head.cost)}</b>
      </span>
      <span>
        {onRecords ? (
          <button
            type="button"
            className="inline-link"
            title={t("View all requests in this session")}
            onClick={onRecords}
          >
            {requestsText(head.calls)}
          </button>
        ) : (
          requestsText(head.calls)
        )}
      </span>
      {head.hitRate !== null && <span>{t("{pct} cache hit", { pct: fmtPct(head.hitRate) })}</span>}
      {head.errors !== null && head.errors > 0 && (
        <span className="bad">{t("{n} failed", { n: fmtCount(head.errors) })}</span>
      )}
    </>
  );
}
