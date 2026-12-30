// The head of an open session. Over the pane, its title row: what it is called and what can be done with it, or a box for
// the words looked for in the conversation. Where the conversation starts: who ran it where and when, and what the whole
// of it came to.
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { t } from "../../shared/i18n";
import { isTalkId, type SessionHead } from "../../shared/session";
import { fmtCount, fmtMoney } from "../format";
import { ArrowIcon, ArrowLeftIcon, CloseIcon, MoreIcon, PaneIcon, SearchIcon, SparkleIcon } from "./Icons";
import { MenuItem, MenuPop } from "./Menu";
import { IS_MAC } from "./PageChrome";
import { imeKey, ModelsCell } from "./Primitives";

/** What the list tells of a session, which its head shows until the session is read. */
export interface SessionNamed {
  id: string;
  title: string;
  agent: string;
  folder: string;
  /** The gateway key it came with. */
  key?: { id: string; name: string };
  /** The model that cost most. */
  topModel?: string;
}

export const folderName = (folder: string): string => folder.split("/").pop() || "";

/** What a session is called: its title, or without one its agent, folder and the start of its id. */
export const sessionName = (s: SessionNamed): string =>
  s.title || [s.agent, folderName(s.folder), s.id.slice(0, 8)].filter(Boolean).join(" · ");

/** The session as it was read, or until then as the list tells of it. */
const readOr = (named: SessionNamed, head: SessionHead | null): SessionNamed =>
  head
    ? {
        id: named.id,
        title: head.title || named.title,
        agent: head.agent,
        folder: head.folder,
        key: head.keys?.[0],
        topModel: head.models[0],
      }
    : named;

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
  /** The list beside it, and what puts it away or brings it back. */
  list: { shut: boolean; onToggle: () => void };
  /** Shows the session's requests in the request log, or those of one subagent. */
  onRecords: (head: SessionHead, subagent?: string) => void;
  /** Opens another session in this one's place. */
  onSession: (id: string) => void;
  /** Lists the sessions of a gateway key alone, this one still open. */
  onKey: (id: string) => void;
  onAskAi: (prompt: string) => void;
  onCopy: (text: string, btn: HTMLElement | null, what: string) => void;
}

/** What the reader looks for in the conversation. */
export interface SessionFind {
  /** The words in the box; null while it is closed. */
  words: string | null;
  busy: boolean;
  /** What the words in the box were found in: the place shown among so many, and how many others there are. */
  got: { at: number; of: number; inSteps: boolean; others: number } | null;
  /** Opens the box, with the words last found in it. */
  open: () => void;
  set: (words: string) => void;
  run: () => void;
  /** Goes to the place before the one shown, or after it. */
  step: (by: -1 | 1) => void;
  /** Goes through the steps in place of the messages, or back. */
  others: () => void;
  close: () => void;
}

/** Calls `onFind` for Cmd+F or Ctrl+F: the page holds only a part of a long conversation for the browser to look in. */
function useFindKey(onFind: () => void): void {
  const ref = useRef(onFind);
  ref.current = onFind;
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const asked = (IS_MAC ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f";
      if (!asked || e.defaultPrevented || (e.target as Element).closest("[role=dialog]")) return;
      e.preventDefault();
      ref.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
}

export function FindButton({ find }: { find: SessionFind }) {
  useFindKey(find.open);
  return (
    <button
      type="button"
      className="text icon-btn sp-find-open"
      title={`${t("Find words in the conversation")} (${IS_MAC ? "⌘" : "Ctrl+"}F)`}
      aria-label={t("Find words in the conversation")}
      onClick={find.open}
    >
      <SearchIcon />
    </button>
  );
}

/** The box words are looked for in, in place of the row it was opened from. No form: magpie's frame lets none submit. */
export function FindRow({ find }: { find: SessionFind }) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const toBox = () => {
    inputRef.current?.focus();
    inputRef.current?.select();
  };
  useEffect(toBox, []);
  useFindKey(toBox);
  const { words, got, busy } = find;
  return (
    <div className="sp-top sp-find" role="search">
      <label className="search-box">
        <SearchIcon />
        <input
          ref={inputRef}
          type="search"
          enterKeyHint="search"
          value={words ?? ""}
          placeholder={t("Find words in the conversation")}
          aria-label={t("Find words in the conversation")}
          onChange={(e) => find.set(e.target.value)}
          onKeyDown={(e) => {
            if (imeKey(e.nativeEvent)) return;
            if (e.key === "Enter") {
              if (!got) find.run();
              else if (got.of && !busy) find.step(e.shiftKey ? 1 : -1);
            }
            if (e.key !== "Escape") return;
            // It closes the box, not the session.
            e.stopPropagation();
            find.close();
          }}
        />
      </label>
      {got ? (
        <>
          <span
            className="sp-count"
            role="status"
            title={got.of ? undefined : t("No message or tool call has all of these words.")}
          >
            {!got.of && t("Not found")}
            {got.of > 0 &&
              (got.inSteps
                ? t("Steps: {n} / {of}", { n: fmtCount(got.at), of: fmtCount(got.of) })
                : `${fmtCount(got.at)} / ${fmtCount(got.of)}`)}
          </span>
          {got.of > 0 && (
            <>
              <button
                type="button"
                className="text icon-btn"
                title={t("The one before (Enter)")}
                aria-label={t("The one before")}
                disabled={busy || got.of < 2}
                onClick={() => find.step(-1)}
              >
                <ArrowIcon dir="up" size={15} />
              </button>
              <button
                type="button"
                className="text icon-btn"
                title={t("The one after (Shift+Enter)")}
                aria-label={t("The one after")}
                disabled={busy || got.of < 2}
                onClick={() => find.step(1)}
              >
                <ArrowIcon dir="down" size={15} />
              </button>
            </>
          )}
          {got.others > 0 && (
            <button type="button" className="text sp-others" disabled={busy} onClick={find.others}>
              {got.inSteps
                ? t("{n} in messages", { n: fmtCount(got.others) })
                : t("{n} in steps", { n: fmtCount(got.others) })}
            </button>
          )}
        </>
      ) : (
        <button type="button" className="text" disabled={!words?.trim()} onClick={find.run}>
          {busy ? t("Finding…") : t("Find")}
        </button>
      )}
      <button
        type="button"
        className="text icon-btn sp-find-close"
        title={t("Stop finding (Esc)")}
        aria-label={t("Stop finding")}
        onClick={find.close}
      >
        <CloseIcon size={16} />
      </button>
    </div>
  );
}

/** The session's name in one line: a longer one scrolls, and fades where it goes on. */
function Title({ text, full }: { text: string; full: string }) {
  const ref = useRef<HTMLHeadingElement | null>(null);
  const [cut, setCut] = useState("");
  const look = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const left = el.scrollWidth - el.clientWidth - el.scrollLeft;
    setCut([el.scrollLeft > 1 && "cut-start", left > 1 && "cut-end"].filter(Boolean).join(" "));
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.scrollLeft = 0;
    look();
    const sized = new ResizeObserver(look);
    sized.observe(el);
    // A wheel that only turns up and down goes along it too.
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY) || el.scrollWidth <= el.clientWidth) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      sized.disconnect();
      el.removeEventListener("wheel", onWheel);
    };
  }, [text, look]);
  return (
    <h2 ref={ref} className={`sp-title ${full ? "" : "bare"} ${cut}`.trim()} title={full || undefined} onScroll={look}>
      {text}
    </h2>
  );
}

/** Puts the list beside the conversation away, from the list itself, or brings it back, from the conversation's top. */
export function ListToggle({ shut, onToggle }: SessionActions["list"]) {
  const name = shut ? t("Show the list") : t("Hide the list");
  return (
    <button
      type="button"
      className="text icon-btn list-toggle"
      title={name}
      aria-label={name}
      aria-expanded={!shut}
      onClick={onToggle}
    >
      <PaneIcon />
    </button>
  );
}

interface SessionTopProps extends Omit<SessionActions, "onSession" | "onKey"> {
  named: SessionNamed;
  /** After the title. */
  children?: ReactNode;
  /** Null until the session is read. */
  head: SessionHead | null;
  /** Null where the conversation cannot be searched. */
  find: SessionFind | null;
}

export function SessionTop({
  named,
  head,
  find,
  children,
  list,
  onClose,
  onAskAi,
  onCopy,
  onRecords,
}: SessionTopProps) {
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  if (find && find.words !== null) return <FindRow find={find} />;
  const { id } = named;
  const shown = readOr(named, head);
  const copy = (text: string, what: string) => {
    setMenu(null);
    onCopy(text, menu, what);
  };

  return (
    <div className="sp-top">
      {list.shut && <ListToggle {...list} />}
      <Title text={sessionName(shown)} full={shown.title} />
      {children}
      {find && <FindButton find={find} />}
      {head && (
        <>
          <button
            type="button"
            className="text icon-btn"
            title={t("Break down with AI")}
            aria-label={t("Break down with AI")}
            onClick={() => onAskAi(askText(id, head))}
          >
            <SparkleIcon />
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
          {!isTalkId(id) && head.calls !== null && (
            <MenuItem onClick={() => onRecords(head)}>{t("View all requests in this session")}</MenuItem>
          )}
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

interface SessionAboutProps extends Pick<SessionActions, "onSession" | "onKey"> {
  named: SessionNamed;
  /** Null until the session is read. */
  head: SessionHead | null;
}

/** Whose session it is, by what agent and where, and what the whole of it cost. */
export function SessionAbout({ named, head, onSession, onKey }: SessionAboutProps) {
  const { title, agent, folder, key, topModel } = readOr(named, head);
  const keys = head?.keys?.map((x) => x.name) ?? [];
  const facts = [
    key && (
      <button
        type="button"
        className="sp-key"
        title={`${t("Gateway key")}: ${keys.join(", ") || key.name}\n${t("List this key's sessions alone")}`}
        onClick={() => onKey(key.id)}
      >
        {key.name + (keys.length > 1 ? ` +${keys.length - 1}` : "")}
      </button>
    ),
    title && agent,
    title && folderName(folder) && <span title={head?.cwd || folder}>{folderName(folder)}</span>,
    topModel && <ModelsCell topModel={topModel} modelsCount={head?.models.length ?? 1} all={head?.models} />,
  ].filter(Boolean);
  const parent = head?.parent;
  return (
    <div className="sp-head">
      <p className="sp-facts">
        {facts.map((x, i) => (
          // The facts keep their places as the head comes in.
          <span key={i}>{x}</span>
        ))}
        {parent && (
          <span>
            <button
              type="button"
              className="text sp-parent"
              title={t("The session that launched this one")}
              onClick={() => onSession(parent.id)}
            >
              <ArrowLeftIcon />
              <span>{parent.title || parent.id.slice(0, 8)}</span>
            </button>
          </span>
        )}
      </p>
      {head && (
        <b
          className="sp-cost"
          title={
            head.calls === null
              ? t("magpie's estimate from the transcript; it did not go through the gateway")
              : t("Of the whole session, whatever the range")
          }
        >
          <span>{t("In all")}</span> {head.calls === null && "≈ "}
          {fmtMoney(head.cost)}
        </b>
      )}
    </div>
  );
}
