// The requests under way, at the top of the request log, and what a request's prompt was made of.
import { t } from "../../shared/i18n";
import type { LivePrompt, LiveRoute } from "../../shared/views";
import { AccountName } from "../components/AccountName";
import { ExpandCaret, SparkleIcon } from "../components/Icons";
import { pressable } from "../components/Primitives";
import { PROMPT_PART_COLORS } from "../constants";
import { fmtClock, fmtCompact, fmtCount, fmtMs, fmtUntil } from "../format";
import { useTicking } from "../ticker";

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

const totalOf = (prompt: LivePrompt): number =>
  prompt.parts.reduce((s, x) => s + (x.tokens || 0), 0) || prompt.tokens || 1;

export function PromptBreakdown({ prompt }: { prompt: LivePrompt }) {
  const total = totalOf(prompt);
  const parts = prompt.parts.filter((x) => x.tokens > 0);
  const tops = prompt.parts.filter((x) => x.topItems.length);
  const [tokens, turns] = [fmtCompact(prompt.tokens), fmtCount(prompt.turns)];
  return (
    <div className="live-box">
      <b>
        {t("Prompt token breakdown")}
        {prompt.window
          ? t(" ({tokens} total / {window} window · turns: {turns})", {
              tokens,
              window: fmtCompact(prompt.window),
              turns,
            })
          : t(" ({tokens} total · turns: {turns})", { tokens, turns })}
      </b>
      <div className="prompt-bar">
        {parts.map((x) => (
          <i
            key={x.kind}
            style={{
              width: `${Math.max(1, (x.tokens / total) * 100).toFixed(1)}%`,
              background: PROMPT_PART_COLORS[x.kind] || "var(--other)",
            }}
          />
        ))}
      </div>
      <div className="prompt-legend">
        {parts.map((x) => (
          <span key={x.kind}>
            <i className="dot" style={{ background: PROMPT_PART_COLORS[x.kind] || "var(--other)" }} />
            {x.kind} <b>{fmtCompact(x.tokens)}</b> ({Math.round((x.tokens / total) * 100)}%)
          </span>
        ))}
      </div>
      {tops.length > 0 && (
        <div className="live-list">
          {tops.map((x) => (
            <div key={x.kind} className="live-item">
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
    </div>
  );
}

function Elapsed({ since }: { since: string }) {
  const text = useTicking((now) => fmtMs(Math.max(0, now - Date.parse(since))));
  return <>{text}</>;
}

const COLS = 10;

export function RunningRow({
  route: r,
  keyName,
  open,
  onToggle,
  onOpenSession,
  onAskAi,
}: {
  route: LiveRoute;
  keyName: string;
  open: boolean;
  onToggle: () => void;
  onOpenSession: () => void;
  onAskAi: (prompt: string) => void;
}) {
  const tokens = r.prompt?.tokens || r.estTok;
  return (
    <>
      <tr className={`req-row running${open ? " picked" : ""}`} aria-expanded={open} {...pressable(onToggle)}>
        <td className="n faint time-col">
          <ExpandCaret open={open} />
          {fmtClock(r.time)}
        </td>
        <td className="n phone-keep">
          <i className="live-pulse" role="img" aria-label={t("In progress")} title={t("In progress")} />
        </td>
        <td className="cell-name phone-keep">
          <span className="cut">
            <span className="clip" title={keyName}>
              {keyName}
            </span>
          </span>
        </td>
        <td className="mono">
          <span className="cut">
            <span className="clip" title={r.model}>
              {r.model}
            </span>
          </span>
          {r.picked && (
            <div className="narrow-only">
              <AccountName className="faint clip" id={r.picked.accountId} raw={r.picked.account} />
            </div>
          )}
        </td>
        <td className="opt-col">
          <div className="provider-account">
            {r.provider || <span className="faint">—</span>}
            {r.picked && (
              <AccountName className="faint clip" id={r.picked.accountId} raw={r.picked.account} beside block />
            )}
          </div>
        </td>
        <td className="n tok-cell">{tokens ? t("in {input}", { input: fmtCompact(tokens) }) : "—"}</td>
        <td className="n faint">
          —
          <div className="tok-sub narrow-only">
            <Elapsed since={r.time} />
          </div>
        </td>
        <td className="n tok-cell opt-col">
          <Elapsed since={r.time} />
        </td>
        <td>
          <span className="faint">{t("In progress")}</span>
          {r.session && (
            <div>
              <span className="cut">
                <button
                  type="button"
                  className={r.title ? "sess-name inline-link" : "sess-id inline-link"}
                  title={[r.title, r.session].filter(Boolean).join("\n")}
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenSession();
                  }}
                >
                  {r.title || r.session}
                </button>
              </span>
            </div>
          )}
        </td>
        <td className="n phone-keep phone-rank">
          <Elapsed since={r.time} />
        </td>
      </tr>
      {open && (
        <tr className="sub">
          <td colSpan={COLS}>
            <RunningDetail route={r} keyName={keyName} onAskAi={onAskAi} />
          </td>
        </tr>
      )}
    </>
  );
}

function RunningDetail({
  route: r,
  keyName,
  onAskAi,
}: {
  route: LiveRoute;
  keyName: string;
  onAskAi: (prompt: string) => void;
}) {
  const ask = t(
    "Help me analyze this live-routed request: Key={key}, model={model}, folder={folder}, session={session}, status={status}. Use get_live_trace together with the local request records to explain whether the routing decision is reasonable and whether the prompt can be compressed.",
    {
      key: keyName,
      model: r.model,
      folder: r.folder || t("None"),
      session: r.session || t("None"),
      status: t("In progress"),
    },
  );
  return (
    <div className="req-detail">
      <div className="req-facts">
        {r.id > 0 && (
          <span>
            <b>{t("Route number")}</b> {r.id}
          </span>
        )}
        <span>
          <b>{t("Agent")}</b> {r.agent || "—"}
        </span>
        {r.folder && (
          <span>
            <b>{t("Folder")}</b> {r.folder}
          </span>
        )}
        {r.tries > 1 && <span>{t("Attempts: {n}", { n: r.tries })}</span>}
        {r.movedTo && <span>{t("Rewritten to {model}", { model: r.movedTo })}</span>}
        <span className="grow" />
        <button
          type="button"
          className="text icon-btn"
          title={t("Ask AI to diagnose")}
          aria-label={t("Ask AI to diagnose")}
          onClick={() => onAskAi(ask)}
        >
          <SparkleIcon />
        </button>
      </div>
      <div className="live-grid">
        <div className="live-box">
          <b>{t("Selected account")}</b>
          <div className="live-list">
            {r.picked ? (
              <div className="live-item">
                <AccountName className="k" id={r.picked.accountId} raw={r.picked.account} />
                <span className="v">
                  {[
                    r.picked.used !== null && t("{pct}% used", { pct: r.picked.used }),
                    r.picked.pace !== null && t("Speed {pace}", { pace: r.picked.pace }),
                    r.picked.renews &&
                      (Date.parse(r.picked.renews) > Date.now()
                        ? t("Resets {time}", { time: fmtUntil(r.picked.renews) })
                        : fmtUntil(r.picked.renews)),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </div>
            ) : (
              <span className="faint">{t("No routing decision recorded")}</span>
            )}
          </div>
        </div>
        {r.skipped.length > 0 && (
          <div className="live-box">
            <b>{t("Skipped candidate accounts ({n})", { n: fmtCount(r.skipped.length) })}</b>
            <div className="live-list">
              {r.skipped.map((l, i) => (
                <div key={`${i}:${l.accountId}`} className="live-item">
                  <AccountName className="k" id={l.accountId} raw={l.account} />
                  <span className="v">
                    {[
                      l.held && t("In use"),
                      l.used !== null && t("{pct}% used", { pct: l.used }),
                      l.pace !== null && t("Speed {pace}", { pace: l.pace }),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
      {r.prompt && <PromptBreakdown prompt={r.prompt} />}
    </div>
  );
}
