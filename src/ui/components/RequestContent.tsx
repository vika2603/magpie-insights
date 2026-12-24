// What a request carried both ways, under its details: read from magpie's request archive when they open, or why there
// is nothing to show and how to have it from now on.
import { useContext, useEffect, useState } from "react";
import { fmtBytes } from "../../shared/aiImages";
import { t } from "../../shared/i18n";
import type { RequestContent as Content, ContentPart, NoContentReason } from "../../shared/requestContent";
import { call, failureMessage } from "../transport";
import { CopyIcon } from "./Icons";
import { CopyText } from "./MarkdownView";
import "../styles/request-content.css";

function whyText(why: NoContentReason): string {
  switch (why) {
    case "hidden":
      return t("Conversation content is turned off in the plugin settings.");
    case "remote":
      return t("This magpie runs on another machine, where Insights cannot read what its requests carried.");
    case "off":
      return t(
        'magpie did not keep what this request carried. To keep it from now on, turn on "Request archive" at the top of Usage › Requests in magpie.',
      );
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

function Part({ name, part: p }: { name: string; part: ContentPart }) {
  const [raw, setRaw] = useState(false);
  const copy = useContext(CopyText);
  const text = p.words && !raw ? p.words : p.body;
  return (
    <details className="rc-part" open>
      <summary>
        <b>{name}</b>
        <span className="mono faint">{p.head}</span>
        <span className="faint">{fmtBytes(p.bytes)}</span>
      </summary>
      <div className="rc-tools">
        {p.words && (
          <button type="button" className="text" onClick={() => setRaw(!raw)}>
            {raw ? t("Show its words only") : t("Show it as it was sent")}
          </button>
        )}
        <button
          type="button"
          className="text icon-btn"
          title={t("Copy")}
          aria-label={t("Copy")}
          onClick={(e) => copy?.(text, e.currentTarget, name)}
        >
          <CopyIcon />
        </button>
      </div>
      <pre className="rc-body">{text || t("(empty)")}</pre>
      {p.cut && <p className="rc-note">{t("Only its start is shown.")}</p>}
    </details>
  );
}

export function RequestContent({ route, time, ms }: { route: number; time: string; ms: number }) {
  const [got, setGot] = useState<Content | null>(null);
  useEffect(() => {
    const ac = new AbortController();
    call<Content>("request-content", { route, time, ms }, { signal: ac.signal }).then(
      (x) => setGot(x),
      (e) => {
        if (!ac.signal.aborted) setGot({ why: "unread", error: failureMessage(e) });
      },
    );
    return () => ac.abort();
  }, [route, time, ms]);

  if (!got) return <p className="rc-note">{t("Loading…")}</p>;
  if (got.why)
    return (
      <p className="rc-note">
        {whyText(got.why)} {got.error}
      </p>
    );
  return (
    <div className="rc">
      {got.request && <Part name={t("Request")} part={got.request} />}
      {got.response && <Part name={t("Answer")} part={got.response} />}
    </div>
  );
}
