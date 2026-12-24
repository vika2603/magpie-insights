// Over the lists of Requests & sessions: which of them is shown, and at the end of the filters the search in it.
import { useEffect, useState } from "react";
import { t } from "../../shared/i18n";
import type { RequestsData } from "../../shared/views";
import { SegGroup } from "../components/Controls";
import { SearchIcon } from "../components/Icons";
import { imeKey } from "../components/Primitives";
import { RECORD_SORT_ITEMS, SESSION_SORT_ITEMS } from "../constants";
import { fmtCount } from "../format";
import type { UrlChanges } from "../urlState";

type OnGo = (changes: UrlChanges) => void;

export function RequestsTabs({ data: d, onGo }: { data: RequestsData; onGo: OnGo }) {
  return (
    <SegGroup
      className="view-tabs"
      items={[
        ["sessions", t("Sessions: {n}", { n: fmtCount(d.sessionTotal) })],
        ["records", t("Requests: {n}", { n: fmtCount(d.totalRecords) })],
        [
          "live",
          d.liveCount > 0 ? t("Live traffic · {n} in progress", { n: fmtCount(d.liveCount) }) : t("Live traffic"),
        ],
      ]}
      current={d.mode}
      onSelect={(id) => onGo({ mode: id, sort: null, page: null, sid: null, st: null })}
    />
  );
}

export function RequestsSearch({
  data: d,
  searching,
  onGo,
}: {
  data: RequestsData;
  /** The words a search of the sessions under way looks for, or "". */
  searching: string;
  onGo: OnGo;
}) {
  const [words, setWords] = useState(d.search);
  useEffect(() => setWords(d.search), [d.search]);
  return (
    <div className="req-search">
      {searching ? (
        <span className="req-searching" role="status">
          <i className="ai-spinner" aria-hidden="true" />
          {t("Searching titles and conversations…")}
        </span>
      ) : (
        d.search && (
          <button type="button" className="text" onClick={() => onGo({ q: null, page: null })}>
            {t("Clear search")}
          </button>
        )
      )}
      <label className="search-box">
        <SearchIcon />
        <input
          type="search"
          id="req-search"
          placeholder={
            d.mode === "sessions" ? t("Search titles and conversations") : t("Model, session, folder or key")
          }
          value={words}
          onChange={(e) => setWords(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !imeKey(e.nativeEvent)) {
              e.preventDefault();
              onGo({ q: words.trim() || null, page: null });
            }
          }}
        />
      </label>
    </div>
  );
}

/** Sorts a list where it is too narrow for the columns whose headers sort a wide one. */
export function NarrowSort({ data: d, onGo }: { data: RequestsData; onGo: OnGo }) {
  const items = d.mode === "sessions" ? SESSION_SORT_ITEMS : RECORD_SORT_ITEMS;
  return (
    <SegGroup
      className="sortby narrow-sort"
      label={t("Sort by")}
      items={items.map(([id, name]): [string, string] => [id, t(name)])}
      current={d.mode !== "live" && d.desc ? d.sort : ""}
      onSelect={(id) => onGo({ sort: id, page: null })}
    />
  );
}
