// The questions list: what the user asked in any session, the costliest first. A row opens its session at the question,
// beside the list (ReadingList.tsx).
import type { QuestionColumn } from "../../shared/constants";
import { t } from "../../shared/i18n";
import type { NoTextReason } from "../../shared/session";
import type { QuestionRow, QuestionsData } from "../../shared/views";
import { CardNote, HitRate } from "../components/Primitives";
import { folderName, type SessionNamed } from "../components/SessionHead";
import { askedWords } from "../components/sessionRows";
import { EmptyRow, SortTh, sortedBy, TableScroll } from "../components/Table";
import { fmtClock, fmtCompact, fmtCount, fmtDuration, fmtMoney, fmtPct } from "../format";
import { CostCell, ListTop, ModelsCell, mostOf, ReadingList, type ReadingProps, type RowProps } from "./ReadingList";

const COLS = 8;
/** The cost of requests in no question that the list tells of, from this on. */
const OTHER_MIN = 0.01;

const namedOf = (q: QuestionRow): SessionNamed => ({ ...q, id: q.session });

/** Its row's key, which `sid` and `st` of the address give too. */
const keyOf = (session: string, at: string): string => `${session} ${at}`;

function whyText(why: NoTextReason): string {
  if (why === "off") return t('Questions are hidden: "Show conversation content" is off in the plugin settings.');
  if (why === "remote")
    return t("This magpie runs on another machine, where Insights cannot read what was asked in its sessions.");
  return t("magpie's own list of sessions could not be read, so what was asked in them is not known.");
}

/** What was asked, and under it where: the session, its folder and its agent. */
function QuestionCell({ q }: { q: QuestionRow }) {
  const where = [q.title, folderName(q.folder), q.agent].filter(Boolean).join(" · ");
  const earlier = q.earlier && t("asked before this range");
  return (
    <div className="sess-cell asked">
      <div className="asked-text" title={q.text}>
        {askedWords(q.text)}
      </div>
      <div className="sess-facts" title={[where, earlier].filter(Boolean).join("\n")}>
        <span className="wide">{[earlier, where].filter(Boolean).join(" · ")}</span>
        <span className="narrow">{[fmtClock(q.t), q.title || q.agent].join(" · ")}</span>
      </div>
    </div>
  );
}

export function QuestionsBrowser({
  data: d,
  stats,
  sorting,
  sid,
  at,
  ...rest
}: ReadingProps & { data: QuestionsData }) {
  const rows = d.questions;
  // The figure a narrow list keeps: that of the column it is sorted by, else the cost.
  const ranked = (["calls", "maxContext", "hitRate", "ms"] as const).find((c) => c === d.sort) ?? "cost";
  const figure = (col: string, leaves = "") => `n ${col === ranked ? "ranked" : leaves}`.trimEnd();
  const most = mostOf(rows);
  const openKey = sid && keyOf(sid, at);
  const picked = rows.find((q) => keyOf(q.session, q.t) === openKey) ?? rows.find((q) => q.session === sid);
  const sorted = (by: QuestionColumn) => sortedBy(d, by, rest.onGo);

  const head = d.search ? (
    <>
      <b>{t('Questions with "{words}"', { words: d.search })}</b>
      {d.shownTotal > 0 && <CardNote text={t("{n} found in this range", { n: fmtCount(d.shownTotal) })} />}
    </>
  ) : (
    <>
      <b>{t("Questions")}</b>
      {d.shownTotal > 0 && (
        <CardNote
          text={
            d.top
              ? t("{n} questions, {top} of them {share} of this range's cost", {
                  n: fmtCount(d.shownTotal),
                  top: fmtCount(d.top.n),
                  share: fmtPct(d.top.share, 0),
                })
              : t("{n} {n:question|questions}", { n: fmtCount(d.shownTotal) })
          }
        />
      )}
    </>
  );

  const empty = d.search ? (
    <EmptyRow cols={COLS} hint={t("Every word has to be in the question's first words or in its session's facts.")}>
      {t("No question has these words")}
    </EmptyRow>
  ) : (
    <EmptyRow
      cols={COLS}
      hint={t("Insights knows what was asked in the sessions Claude Code and Codex keep on this machine.")}
    >
      {t("No questions in this range")}
    </EmptyRow>
  );

  const table = (rowProps: RowProps) => (
    <TableScroll className="sess-table asked-table" names={false}>
      <table>
        <thead>
          <tr>
            <th>{t("Question")}</th>
            <SortTh className="mid-col" label={t("Model")} full={t("Primary model")} {...sorted("model")} />
            <SortTh
              className={figure("calls")}
              label={t("Requests")}
              full={t("Requests made for the question, its subagents' included")}
              {...sorted("calls")}
            />
            <SortTh className={figure("cost")} label={t("Cost")} {...sorted("cost")} />
            <SortTh
              className={figure("maxContext", "mid-col")}
              label={t("Context")}
              full={t("Peak context")}
              {...sorted("maxContext")}
            />
            <SortTh className={figure("hitRate", "opt-col")} label={t("Cache hit")} {...sorted("hitRate")} />
            <SortTh
              className={figure("ms", "opt-col")}
              label={t("Duration")}
              full={t("From the question to the end of its last request")}
              {...sorted("ms")}
            />
            <SortTh className="n" label={t("Asked")} {...sorted("recent")} />
          </tr>
        </thead>
        <tbody>
          {rows.map((q) => (
            <tr key={`${q.session} ${q.at}`} {...rowProps({ key: keyOf(q.session, q.t), sid: q.session, at: q.t })}>
              <td>
                <QuestionCell q={q} />
              </td>
              <td className="mid-col">
                <ModelsCell {...q} />
              </td>
              <td className={figure("calls")}>{fmtCount(q.calls)}</td>
              <td className={`cost-strong ${figure("cost")}`}>
                <CostCell cost={q.cost} most={most} />
              </td>
              <td className={figure("maxContext", "mid-col")}>{fmtCompact(q.maxContext)}</td>
              <td className={figure("hitRate", "opt-col")}>
                <HitRate value={q.hitRate} />
              </td>
              <td className={figure("ms", "opt-col")}>{fmtDuration(q.ms)}</td>
              <td className="n faint">{fmtClock(q.t)}</td>
            </tr>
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
      rows={rows.map((q) => ({ key: keyOf(q.session, q.t), sid: q.session, at: q.t }))}
      sid={sid}
      openKey={openKey}
      place={at ? { time: at } : undefined}
      named={picked ? namedOf(picked) : { id: sid, title: "", agent: "", folder: "" }}
      head={head}
      top={<ListTop stats={!d.search && stats} sorting={sorting} notes={[d.why && whyText(d.why)]} />}
      end={
        !d.search &&
        rows.length > 0 &&
        d.otherCost >= OTHER_MIN && (
          <p className="sess-note">
            {t(
              "{cost} of this range is in no question: requests without a session, before a session's first question, or of other agents.",
              { cost: fmtMoney(d.otherCost) },
            )}
          </p>
        )
      }
      table={table}
      back={t("All questions")}
    />
  );
}
