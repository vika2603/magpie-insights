// The sessions list: by recent activity under the day of each, or by a column of figures (ReadingList.tsx opens them).
import { Fragment, useState } from "react";
import { NONE_KEY, type SessionColumn } from "../../shared/constants";
import { t } from "../../shared/i18n";
import { type NoTextReason, type SessionsLive, termsOf } from "../../shared/session";
import type { IndexProgress, SessionPassage, SessionRow, SessionsData } from "../../shared/views";
import { KeyIcon } from "../components/Icons";
import { speedText } from "../components/LiveLine";
import { CardNote, ErrCount, HitRate, ModelsCell } from "../components/Primitives";
import { launchedText } from "../components/SessionAgents";
import { folderName, type SessionNamed, sessionName } from "../components/SessionHead";
import { EmptyRow, SortTh, sortedBy, TableScroll } from "../components/Table";
import type { SessionPlace } from "../components/useSession";
import { fmtAgo, fmtClock, fmtCompact, fmtCount, fmtDayName, fmtMoney, magpieDate } from "../format";
import { patternOf } from "../foundWords";
import { usePoll } from "../poll";
import { useTicking } from "../ticker";
import { call } from "../transport";
import { useFetchMode } from "../useFetchMode";
import { CostCell, ListTop, mostOf, ReadingList, type ReadingProps, type RowProps } from "./ReadingList";

/** A session is marked active for this long after its last activity. */
const ACTIVE_MS = 2 * 60_000;
const HOUR_MS = 3600_000;
/** How often the replies under way are read. */
const LIVE_MS = 3000;
const COLS = 10;

/** A session of the list, and whether a request of it is under way. */
type Listed = SessionRow & { atWork?: true };

/** The day over a part of the list. */
function dayText(day: string): string {
  if (day === magpieDate()) return t("Today");
  if (day === magpieDate(Date.now() - 24 * HOUR_MS)) return t("Yesterday");
  return day ? fmtDayName(day) : t("Time unknown");
}

type LiveById = SessionsLive["sessions"];

/** The replies under way, by session: those that came with the list, then kept current while the page is in view. */
function useLive(first: LiveById): LiveById {
  const [live, setLive] = useState<LiveById | null>(null);
  usePoll(useFetchMode(), LIVE_MS, async () => setLive((await call<SessionsLive>("sessions-live")).sessions));
  return live ?? first;
}

/** When a session was last active: how long ago within the hour, else the time, with its date unless `day` is above it. */
function LastActive({ s, dated }: { s: Listed; dated: boolean }) {
  const text = useTicking((now) => {
    if (s.atWork) return t("At work");
    if (!s.lastMs) return "—";
    if (now - s.lastMs < HOUR_MS) return fmtAgo(s.last);
    return dated ? fmtClock(s.last) : fmtClock(s.last).slice(6);
  });
  return <span title={fmtClock(s.last)}>{text}</span>;
}

function ActiveDot({ s }: { s: Listed }) {
  const lately = useTicking((now) => now - s.lastMs < ACTIVE_MS);
  const active = s.atWork || lately;
  return active ? <i className="live-pulse" role="img" aria-label={t("Active now")} title={t("Active now")} /> : null;
}

/*
 * What a wide list has columns for, the agent and the folder, a narrower one says under the session's title, or in the
 * name of one without a title (session-list.css: .as-agent, .as-folder).
 */
function SessionName({ s }: { s: Listed }) {
  const folder = folderName(s.folder);
  return (
    <div className="sess-title" title={`${sessionName(s)}\n${s.id}`}>
      <ActiveDot s={s} />
      {s.title ? (
        <span>{s.title}</span>
      ) : (
        <span className="bare">
          {s.agent && <span className="as-agent">{s.agent} · </span>}
          {folder && <span className="as-folder">{folder} · </span>}
          {s.id.slice(0, 8)}
        </span>
      )}
    </div>
  );
}

const keyOf = (s: SessionRow): string => (s.keyId && s.keyId !== NONE_KEY ? s.keyName : "");

/** The gateway key a session came with, which tells whose it is. */
function KeyName({ name }: { name: string }) {
  return (
    <span className="sess-key" title={`${t("Gateway key")}: ${name}`}>
      <KeyIcon size={12} />
      {name}
    </span>
  );
}

function SessionFacts({ s, dated, speed }: { s: Listed; dated: boolean; speed: string }) {
  const key = keyOf(s);
  const agent = s.title ? s.agent : "";
  // Each comes with the dot before it, so the first to get a column is last.
  const facts = [
    ["", key],
    ["as-agent", agent],
    ["as-folder", s.title && folderName(s.folder)],
    ["launched", s.launched && launchedText(s.launched)],
  ].filter(([, text]) => text);
  return (
    <div className="sess-facts">
      <span className="wide" title={[facts.map(([, text]) => text).join(" · "), s.folder].filter(Boolean).join("\n")}>
        {facts.map(([className, text], i) => (
          <span key={className} className={className}>
            {i > 0 && " · "}
            {text === key ? <KeyName name={key} /> : text}
          </span>
        ))}
      </span>
      <span className="narrow in-parts">
        {key && <KeyName name={key} />}
        {!speed && agent && <span title={agent}>{agent}</span>}
        {speed ? <span>{speed}</span> : <LastActive s={s} dated={dated} />}
      </span>
    </div>
  );
}

const namedOf = (s: SessionRow): SessionNamed => {
  const name = keyOf(s);
  return { ...s, ...(name ? { key: { id: s.keyId, name } } : {}) };
};

/** Where in the conversation the words searched were said, each of them marked. */
function Passage({ said, search }: { said: SessionPassage; search: string }) {
  const text = `${said.before}${said.match}${said.after}`;
  const terms = termsOf(search);
  const marks = terms.length ? [...text.matchAll(patternOf(terms))] : [];
  let from = 0;
  return (
    <div className="sess-passage" title={text}>
      {marks.map((m) => {
        const before = text.slice(from, m.index);
        from = m.index + m[0].length;
        return (
          <Fragment key={m.index}>
            {before}
            <mark>{m[0]}</mark>
          </Fragment>
        );
      })}
      {text.slice(from)}
    </div>
  );
}

/** Why the sessions have no titles, or those without requests are missing. */
function whyText(why: NoTextReason): string {
  if (why === "off")
    return t('Titles and conversations are hidden: "Show conversation content" is off in the plugin settings.');
  if (why === "remote")
    return t(
      "This magpie runs on another machine, where Insights cannot read its sessions: only those with requests are listed, without titles.",
    );
  return t("magpie's own list of sessions could not be read: only those with requests are listed, without titles.");
}

/** What a search has looked through so far, while magpie indexes what was said. */
function indexingText({ done, total }: IndexProgress): string {
  if (!total) return t("magpie is indexing what was said in the sessions, which it does once.");
  return t(
    "magpie is indexing what was said in the sessions, which it does once: {n} of {total} searched so far, the newest first.",
    { n: fmtCount(done), total: fmtCount(total) },
  );
}

/** Where a session found by its words opens: at them, or for a magpie that finds only a phrase, at the passage's. */
function placeOf(s: SessionRow | undefined, search: string, at: string): SessionPlace | undefined {
  if (at) return { time: at };
  if (!s?.passage) return undefined;
  const { match, agent } = s.passage;
  return { find: [...new Set([search, match].map((x) => x.replace(/^-+/, "").trim()))].filter(Boolean), agent };
}

export function SessionsBrowser({ data: d, stats, sorting, sid, at, ...rest }: ReadingProps & { data: SessionsData }) {
  const live = useLive(d.live);
  const rows = d.sessions.map((s): Listed => (live[s.id] ? { ...s, atWork: true } : s));
  const speedOf = (s: SessionRow): string => (live[s.id] ? speedText(live[s.id]) : "");
  // The figure a narrow list keeps: that of the column it is sorted by, else the cost.
  const ranked = (["calls", "maxContext", "hitRate", "errors"] as const).find((c) => c === d.sort) ?? "cost";
  const figure = (col: string, leaves = "") => `n ${col === ranked ? "ranked" : leaves}`.trimEnd();
  const byDay = d.sort === "recent";
  const goesOn = byDay && d.desc;
  const most = mostOf(rows);
  const picked = rows.find((s) => s.id === sid);
  const sorted = (by: SessionColumn) => sortedBy(d, by, rest.onGo);

  const notes = [
    d.why && whyText(d.why),
    d.said &&
      !d.said.searched &&
      !d.why &&
      t("What was said could not be searched; these have the words in their title or facts."),
    d.said?.indexing && indexingText(d.said.indexing),
    d.said?.more && t("A search gives the {n} newest passages; add a word to reach older ones.", { n: 100 }),
  ];

  const headings = (s: SessionRow, prev: SessionRow | undefined) => {
    if (!byDay) return null;
    const crossed = s.earlier && !prev?.earlier;
    return (
      <>
        {crossed && (
          <tr className="sess-earlier">
            <th colSpan={COLS} scope="colgroup">
              <span>{t("Earlier than this range")}</span>
            </th>
          </tr>
        )}
        {(crossed || s.day !== prev?.day) && (
          <tr className="sess-day">
            <th colSpan={COLS} scope="colgroup">
              {dayText(s.day)}
            </th>
          </tr>
        )}
      </>
    );
  };

  const empty = d.search ? (
    <EmptyRow cols={COLS} hint={t("Every word has to be in the session. Try fewer words, or clear the filters.")}>
      {t("No session has these words")}
    </EmptyRow>
  ) : (
    <EmptyRow cols={COLS} hint={t("Choose a longer range or clear the filters.")}>
      {t("No sessions match")}
    </EmptyRow>
  );

  const head = d.search ? (
    <>
      <b>{t('Sessions with "{words}"', { words: d.search })}</b>
      {d.shownTotal > 0 && (
        <CardNote
          text={t("{n} found, whatever the range; figures are of all their requests", {
            n: fmtCount(d.shownTotal),
          })}
        />
      )}
    </>
  ) : (
    <>
      <b>{t("Sessions list")}</b>
      <CardNote
        text={
          goesOn
            ? t("Sessions of this range count its requests only; earlier ones count all of theirs")
            : t("Sessions of this range, with their figures in it")
        }
      />
    </>
  );

  const table = (rowProps: RowProps) => (
    <TableScroll className="sess-table" names={false}>
      <table>
        <thead>
          <tr>
            <SortTh label={t("Session")} {...sorted("title")} />
            <SortTh className="agent-col" label={t("Agent")} {...sorted("agent")} />
            <SortTh className="folder-col" label={t("Folder")} {...sorted("folder")} />
            <SortTh className="mid-col" label={t("Model")} full={t("Primary model")} {...sorted("model")} />
            <SortTh className={figure("calls")} label={t("Requests")} {...sorted("calls")} />
            <SortTh className={figure("cost")} label={t("Cost")} {...sorted("cost")} />
            <SortTh
              className={figure("maxContext", "mid-col")}
              label={t("Context")}
              full={t("Peak context")}
              {...sorted("maxContext")}
            />
            <SortTh className={figure("hitRate", "opt-col")} label={t("Cache hit")} {...sorted("hitRate")} />
            <SortTh className={figure("errors", "opt-col")} label={t("Failed")} {...sorted("errors")} />
            <SortTh className="n" label={t("Last active")} {...sorted("recent")} />
          </tr>
        </thead>
        <tbody>
          {rows.map((s, i) => (
            <Fragment key={s.id}>
              {headings(s, rows[i - 1])}
              <tr {...rowProps({ key: s.id, sid: s.id })}>
                <td>
                  <div className="sess-cell">
                    <SessionName s={s} />
                    <SessionFacts s={s} dated={!byDay} speed={speedOf(s)} />
                    {s.passage && <Passage said={s.passage} search={d.search} />}
                  </div>
                </td>
                <td className="agent-col">{s.agent || "—"}</td>
                <td className="folder-col">
                  <span className="clip" title={s.folder}>
                    {folderName(s.folder) || "—"}
                  </span>
                </td>
                <td className="mid-col">
                  <ModelsCell {...s} />
                </td>
                <td className={figure("calls")}>{s.calls === null ? "—" : fmtCount(s.calls)}</td>
                <td className={`cost-strong ${figure("cost")}`}>
                  <CostCell cost={s.cost} most={most} estimated={s.estimated} />
                </td>
                <td className={figure("maxContext", "mid-col")}>
                  {s.maxContext === null ? "—" : fmtCompact(s.maxContext)}
                </td>
                <td className={figure("hitRate", "opt-col")}>
                  <HitRate value={s.hitRate} />
                </td>
                <td className={figure("errors", "opt-col")}>
                  <ErrCount n={s.errors} />
                </td>
                <td className="n faint">
                  <div className="sess-when">
                    <LastActive s={s} dated={!byDay} />
                    {speedOf(s) && <div className="sess-speed">{speedOf(s)}</div>}
                  </div>
                </td>
              </tr>
            </Fragment>
          ))}
          {!rows.length && empty}
        </tbody>
      </table>
    </TableScroll>
  );

  return (
    <ReadingList
      {...rest}
      data={d}
      rows={rows.map((s) => ({ key: s.id, sid: s.id }))}
      sid={sid}
      openKey={sid}
      place={placeOf(picked, d.search, at)}
      named={picked ? namedOf(picked) : { id: sid, title: "", agent: "", folder: "" }}
      head={head}
      top={<ListTop stats={!d.search && stats} sorting={sorting} notes={notes} />}
      end={
        !d.search && (
          <>
            {d.brief && (
              <p className="sess-note">
                {t("{n} {n:session|sessions} of only a request or two ({cost})", {
                  n: fmtCount(d.brief.n),
                  cost: fmtMoney(d.brief.cost),
                })}{" "}
                <button
                  type="button"
                  className="text"
                  onClick={() => rest.onGo({ brief: d.brief?.shown ? null : "1", page: null })}
                >
                  {d.brief.shown ? t("Hide") : t("Show")}
                </button>
              </p>
            )}
            {d.noSessionCalls > 0 && (
              <p className="sess-note">
                {t('Additional requests without a session ID: {n} ({cost}). View under "Requests".', {
                  n: fmtCount(d.noSessionCalls),
                  cost: fmtMoney(d.noSessionCost),
                })}
              </p>
            )}
          </>
        )
      }
      table={table}
      back={t("All sessions")}
    />
  );
}
