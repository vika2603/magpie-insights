// Live traffic's rows: a request's prompt bar, its token and time cells, and the routing details it opens.
import { t } from "../../shared/i18n";
import type { LiveRoute } from "../../shared/views";
import { AccountName } from "../components/AccountName";
import { SparkleIcon } from "../components/Icons";
import { PROMPT_PART_COLORS } from "../constants";
import { fmtCompact, fmtCount, fmtMs, fmtUntil } from "../format";
import type { UrlChanges } from "../urlState";

function PromptBar({ prompt }: { prompt: LivePrompt }) {
  if (!prompt.parts.length || !prompt.tokens) return null;
  const total = prompt.parts.reduce((s, x) => s + (x.tokens || 0), 0) || prompt.tokens;
  return (
    <div className="prompt-bar">
      {prompt.parts
        .filter((x) => x.tokens > 0)
        .map((x, idx) => {
          const pctW = Math.max(1, (x.tokens / total) * 100);
          const col = PROMPT_PART_COLORS[x.kind] || "var(--other)";
          return (
            <i
              key={x.kind + idx}
              style={{ width: `${pctW.toFixed(1)}%`, background: col }}
              title={`${x.kind}: ${fmtCompact(x.tokens)} (${Math.round((x.tokens / total) * 100)}%)`}
            />
          );
        })}
    </div>
  );
}

type LivePrompt = NonNullable<LiveRoute["prompt"]>;

export function dotClass(kind: string): string {
  switch (kind) {
    case "ok":
      return "ok-dot";
    case "error":
      return "err-dot";
    case "rejected":
      return "warn-dot";
    default:
      return "muted-dot";
  }
}

export function LiveTokCell({ route: r }: { route: LiveRoute }) {
  if (r.prompt) {
    return (
      <>
        <div>{t("{n} tok", { n: fmtCompact(r.prompt.tokens) })}</div>
        <PromptBar prompt={r.prompt} />
      </>
    );
  }
  if (r.estTok) return <div className="faint">{t("Est. {n}", { n: fmtCompact(r.estTok) })}</div>;
  return <span className="faint">—</span>;
}

export function LiveMsCell({ route: r }: { route: LiveRoute }) {
  if (r.ms) return <>{fmtMs(r.ms)}</>;
  if (!r.done) return <span className="faint">{t("Running")}</span>;
  return <>—</>;
}

export function LiveRouteDetail({
  route: r,
  onGo,
  onAskAi,
}: {
  route: LiveRoute;
  onGo: (changes: UrlChanges) => void;
  onAskAi: (prompt: string) => void;
}) {
  const promptTotal = r.prompt?.parts.length
    ? r.prompt.parts.reduce((s, x) => s + (x.tokens || 0), 0) || r.prompt.tokens || 1
    : 1;
  const promptTops = (r.prompt?.parts || []).filter((x) => x.topItems.length);
  const askPrompt = t(
    "Help me analyze this live-routed request: Key={key}, model={model}, folder={folder}, session={session}, status={status}. Use get_live_trace together with the local request records to explain whether the routing decision is reasonable and whether the prompt can be compressed.",
    {
      key: r.keyName || t("None"),
      model: r.model,
      folder: r.folder || t("None"),
      session: r.session || t("None"),
      status: r.done ? r.status || t("Done") : t("In progress"),
    },
  );
  let promptSummary = "";
  if (r.prompt) {
    const tokens = fmtCompact(r.prompt.tokens);
    const turns = fmtCount(r.prompt.turns);
    promptSummary = r.prompt.window
      ? t(" ({tokens} total / {window} window · turns: {turns})", {
          tokens,
          window: fmtCompact(r.prompt.window),
          turns,
        })
      : t(" ({tokens} total · turns: {turns})", { tokens, turns });
  }

  return (
    <div className="req-detail">
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <span className="mono">{r.model}</span>
        <span className="faint">
          {r.done
            ? `${t("Status {status}", { status: r.status || 200 })}${r.ms ? ` · ${fmtMs(r.ms)}` : ""}`
            : t("In progress")}
          {r.tries ? ` · ${t("Attempts: {n}", { n: r.tries })}` : ""}
        </span>
        {r.session && (
          <>
            <span>
              {t("Session")} <code className="mono">{String(r.session).slice(0, 12)}</code>
            </span>
            <button
              type="button"
              className="text"
              onClick={() => onGo({ session: r.session, mode: "records", page: null })}
            >
              {t("View all requests in this session")}
            </button>
          </>
        )}
        {r.movedTo && <span className="faint">{t("Rewritten to {model}", { model: r.movedTo })}</span>}
        <span className="grow" />
        <button
          type="button"
          className="text icon-btn"
          title={t("Ask AI to diagnose")}
          aria-label={t("Ask AI to diagnose")}
          onClick={() => onAskAi(askPrompt)}
        >
          <SparkleIcon />
        </button>
      </div>

      {r.error && <div className="req-detail-err">{r.error}</div>}

      <div className="live-grid">
        <div className="live-box">
          <b>{t("Selected account")}</b>
          <div className="live-list">
            {r.picked ? (
              <div className="live-item">
                <AccountName className="k" id={r.picked.accountId} raw={r.picked.account} />
                <span className="v">
                  {r.picked.used !== null ? t("{pct}% used", { pct: r.picked.used }) : ""}
                  {r.picked.pace !== null ? ` · ${t("Speed {pace}", { pace: r.picked.pace })}` : ""}
                  {r.picked.renews
                    ? ` · ${Date.parse(r.picked.renews) > Date.now() ? t("Resets {time}", { time: fmtUntil(r.picked.renews) }) : fmtUntil(r.picked.renews)}`
                    : ""}
                </span>
              </div>
            ) : (
              <span className="faint">{t("No routing decision recorded")}</span>
            )}
          </div>
        </div>

        <div className="live-box">
          <b>{t("Skipped candidate accounts ({n})", { n: fmtCount(r.skipped.length) })}</b>
          <div className="live-list">
            {r.skipped.length ? (
              r.skipped.map((l, idx) => (
                <div key={idx} className="live-item">
                  <AccountName className="k" id={l.accountId} raw={l.account} />
                  <span className="v">
                    {l.held ? t("In use") : ""}
                    {l.used !== null ? `${l.held ? " · " : ""}${t("{pct}% used", { pct: l.used })}` : ""}
                    {l.pace !== null ? ` · ${t("Speed {pace}", { pace: l.pace })}` : ""}
                  </span>
                </div>
              ))
            ) : (
              <span className="faint">{t("No skipped accounts")}</span>
            )}
          </div>
        </div>
      </div>

      <div className="live-box">
        <b>
          {t("Prompt token breakdown")}
          {promptSummary}
        </b>
        {r.prompt?.parts.length ? (
          <>
            <div className="prompt-legend">
              {r.prompt.parts
                .filter((x) => x.tokens > 0)
                .map((x, idx) => (
                  <span key={x.kind + idx}>
                    <i className="dot" style={{ background: PROMPT_PART_COLORS[x.kind] || "var(--other)" }} />
                    {x.kind} <b>{fmtCompact(x.tokens)}</b> ({Math.round((x.tokens / promptTotal) * 100)}%)
                  </span>
                ))}
            </div>
            {promptTops.length > 0 && (
              <div className="live-list" style={{ marginTop: 6 }}>
                {promptTops.map((x, idx) => (
                  <div key={x.kind + idx} className="live-item">
                    <span className="k">
                      <b>{x.kind}</b>
                      {t(": {items}", {
                        items: x.topItems
                          .slice(0, 4)
                          .map((it) => `${it.name}(${fmtCompact(it.tokens)})`)
                          .join(t(", ")),
                      })}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : (
          <span className="faint">{t("No detailed prompt breakdown captured for this request")}</span>
        )}
      </div>
    </div>
  );
}
