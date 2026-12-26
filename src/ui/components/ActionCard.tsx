// The confirmation card of a write action: what it changes, from what to what, what that does to traffic, what recent
// traffic says about it, how risky it is and whether it can be undone, so the user can tell what will run from the card
// alone; the exact command stays folded. Once decided, a card collapses to one line that opens on click. A card
// planned before actions described their change shows its title, reason and command as cards did then.
import { useEffect, useId, useState } from "react";
import { DAY } from "../../shared/constants";
import { fmtCount, fmtMoney } from "../../shared/format";
import { msg, t } from "../../shared/i18n";
import type {
  ActionAsk,
  ActionChange,
  ActionNote,
  ActionRisk,
  ActionSubjectKind,
  ActionTone,
  AiActionItem,
  AiActionStatus,
  ChangeTraffic,
  TrafficFigures,
} from "../../shared/types";
import { fmtClock, fmtDuration } from "../format";
import { useTicking } from "../ticker";
import { reasonAddsTo } from "./actionReason";
import { CheckIcon, ExpandCaret } from "./Icons";

export interface ActionCardProps {
  item: AiActionItem;
  /** A turn runs: what would start another one (asking the AI, planning an undo) waits for it. */
  running: boolean;
  /** This card's confirmation is on its way to the service. */
  busy: boolean;
  /** Another confirmation is on its way, so this card cannot be decided yet. */
  disabled: boolean;
  /** The status of the card planned to undo this one, if any. */
  undoStatus?: AiActionStatus;
  onConfirm: (typed?: string) => void;
  onCancel: () => void;
  onUndo: () => void;
  onCopyKey: (btn: HTMLElement) => void;
  /** Reads what the traffic of a done change came to since; null where there is nothing to compare. */
  loadTraffic: (actionId: string) => Promise<ChangeTraffic | null>;
  /** Asks the AI to check a done change. */
  onReview: () => void;
  /** Asks the AI whether a change a restart interrupted took effect. */
  onCheck: () => void;
  /** An address points at this card: it shows unfolded and marked for a moment. */
  focus?: boolean;
}

const SUBJECTS: Record<ActionSubjectKind, string> = {
  key: msg("Gateway key"),
  accountGroup: msg("Account group"),
  routingGroup: msg("Routing group"),
  account: msg("Account"),
  provider: msg("Provider"),
  model: msg("Model"),
  agent: msg("Agent"),
  setting: msg("magpie setting"),
  magpie: msg("magpie"),
  plugin: msg("Plugin"),
};

const RISKS: Record<ActionRisk, { label: string; badge: string }> = {
  low: { label: msg("Low risk"), badge: "ok" },
  medium: { label: msg("Medium risk"), badge: "warn" },
  high: { label: msg("High risk"), badge: "danger" },
};

const STATUS: Record<AiActionStatus, { label: string; badge: string }> = {
  pending: { label: msg("Pending confirmation"), badge: "warn" },
  queued: { label: msg("Queued"), badge: "warn" },
  running: { label: msg("Executing…"), badge: "warn" },
  done: { label: msg("Executed"), badge: "ok" },
  failed: { label: msg("Execution failed"), badge: "danger" },
  canceled: { label: msg("Cancelled"), badge: "off" },
  interrupted: { label: msg("Interrupted"), badge: "danger" },
};

/** An open card whose change cannot run as planned. */
const BLOCKED = { label: msg("Can't run"), badge: "off" };

/** Decided cards collapse to one line; an interrupted one stays open, as its outcome is unknown. */
const RESOLVED: ReadonlySet<AiActionStatus> = new Set(["done", "failed", "canceled"]);

const TONE_NAMES: Record<ActionTone, string> = { ok: msg("Fine"), warn: msg("Caution"), danger: msg("Warning") };

function ToneIcon({ tone }: { tone: ActionTone }) {
  if (tone === "ok") return <CheckIcon />;
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      {tone === "warn" ? (
        <path d="M8 2.2 14.3 13.3H1.7Z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      ) : (
        <circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" strokeWidth="1.5" />
      )}
      <path d="M8 6.2v3.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      <circle cx="8" cy={tone === "warn" ? 11.4 : 11.2} r="0.9" fill="currentColor" />
    </svg>
  );
}

function UndoIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="M5.5 4.5 2.5 7.5l3 3M2.8 7.5h6.7a3.5 3.5 0 0 1 0 7H8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** A value before the change: struck through, or marked unread. */
function Before({ value }: { value: string | null }) {
  if (value === null)
    return (
      <span className="ac-unread" title={t("magpie's current value could not be read")}>
        {t("Unknown")}
      </span>
    );
  return (
    <s className="ac-before">
      <span className="sr-only">{t("Before:")} </span>
      {value}
    </s>
  );
}

function ChangeRows({ rows }: { rows: ActionChange["rows"] }) {
  if (!rows.length) return null;
  return (
    <dl className="ac-rows">
      {rows.map((r) => (
        <div className="ac-row" key={r.label}>
          <dt>{r.label}</dt>
          <dd>
            {r.before !== "" && (
              <>
                <Before value={r.before} />
                <span className="ac-arrow" aria-hidden="true">
                  →
                </span>
              </>
            )}
            <b className="ac-after">
              <span className="sr-only">{t("After:")} </span>
              {r.after}
            </b>
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** A change only magpie can explain: the command itself, what magpie printed before it, and magpie's help on it. */
function RawChange({ raw }: { raw: NonNullable<ActionChange["raw"]> }) {
  return (
    <>
      <code className="ac-code">{raw.command}</code>
      {raw.now && (
        <>
          <p className="ac-says">{t("Before, {command} says:", { command: raw.now.command })}</p>
          <code className="ac-code">{raw.now.output || t("(empty)")}</code>
        </>
      )}
      {raw.help && (
        <details className="ac-cmd">
          <summary>
            <ExpandCaret />
            {t("magpie's help on this command")}
          </summary>
          <code className="ac-code">{raw.help}</code>
        </details>
      )}
    </>
  );
}

function Stale({ item }: { item: AiActionItem }) {
  if (!item.stale || item.status !== "pending") return null;
  return (
    <div className="ac-notice" role="status">
      <p>{t("magpie changed after this was planned, so nothing ran. The card now shows magpie's current values.")}</p>
      {item.stale.some((f) => f.shown !== null || f.now !== null) && (
        <ul className="ac-stale">
          {item.stale.map((f) => (
            <li key={f.label}>
              {t("{field}: the card showed {shown}, magpie has {now}", {
                field: f.label,
                shown: f.shown ?? t("Unknown"),
                now: f.now ?? t("Unknown"),
              })}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Impact({ lines }: { lines: ActionChange["impact"] }) {
  if (!lines.length) return null;
  return (
    <ul className="ac-impact" aria-label={t("Recent traffic")}>
      {lines.map((l) => (
        <li key={l.text} className={l.tone}>
          <span className="ac-tone" role="img" aria-label={t(TONE_NAMES[l.tone])}>
            <ToneIcon tone={l.tone} />
          </span>
          <span>{l.text}</span>
        </li>
      ))}
    </ul>
  );
}

/** What the change does beyond its rows that the user may not expect. */
function Notes({ lines }: { lines: ActionNote[] | undefined }) {
  if (!lines?.length) return null;
  return (
    <ul className="ac-impact ac-notes" aria-label={t("Before you confirm")}>
      {lines.map((n) => (
        <li key={n.text} className="warn">
          <span className="ac-tone" role="img" aria-label={t(TONE_NAMES.warn)}>
            <ToneIcon tone="warn" />
          </span>
          <span>{n.time ? n.text.replace("{time}", fmtClock(n.time)) : n.text}</span>
        </li>
      ))}
    </ul>
  );
}

/** Whether the change can be undone, said until it has run; an interrupted one offers no Undo, its outcome unknown. */
function UndoLine({ item, change }: { item: AiActionItem; change: ActionChange }) {
  const { status } = item;
  // An undo card is not undone in turn, so it says nothing of undoing.
  if (item.undoOf || change.blocked) return null;
  if (status !== "pending" && status !== "queued" && status !== "running") return null;
  if (change.undo)
    return (
      <p className="ac-undo">
        <UndoIcon />
        <span>{t("Can be undone from this card once it has run.")}</span>
      </p>
    );
  if (!change.noUndo) return null;
  return (
    <p className="ac-undo no">
      <UndoIcon />
      <span>{t("Can't be undone: {reason}", { reason: change.noUndo })}</span>
    </p>
  );
}

const FIGURES: readonly { label: string; of: (f: TrafficFigures) => string }[] = [
  { label: msg("Requests"), of: (f) => fmtCount(f.requests) },
  { label: msg("Failed"), of: (f) => fmtCount(f.failed) },
  { label: msg("Blocked"), of: (f) => fmtCount(f.blocked) },
  { label: msg("Cost"), of: (f) => fmtMoney(f.cost) },
];

/** What the traffic of a done change came to since it ran, each figure beside that of the same hours before. */
function Since({ item, loadTraffic }: Pick<ActionCardProps, "item" | "loadTraffic">) {
  const [traffic, setTraffic] = useState<ChangeTraffic | null>(null);
  useEffect(() => {
    let left = false;
    void loadTraffic(item.actionId).then((x) => {
      if (!left) setTraffic(x);
    });
    return () => {
      left = true;
    };
  }, [item.actionId, item.undoneBy, loadTraffic]);
  if (!traffic) return null;
  const { after, before, spanMs, daysEarlier: n } = traffic;
  const days = Math.round(spanMs / DAY);
  const span = days >= 2 ? t("{n} {n:day|days}", { n: days }) : fmtDuration(spanMs);
  return (
    <div className="ac-since">
      <dl>
        {FIGURES.map(({ label, of }) => (
          <div key={label}>
            <dt>{t(label)}</dt>
            <dd>
              {of(after)}
              {before && <span>{t("was {value}", { value: of(before) })}</span>}
            </dd>
          </div>
        ))}
      </dl>
      <p>
        {before
          ? t("Traffic in the {span} since the change, and as it was in the same hours {n} {n:day|days} earlier", {
              span,
              n,
            })
          : t("Traffic in the {span} since the change", { span })}
      </p>
    </div>
  );
}

const ASKS: Record<ActionAsk, string> = {
  key: msg("Key"),
  password: msg("Password or secret"),
  passphrase: msg("Passphrase"),
};

/** The secrets a card asks for, typed unseen unless the user wants to check them. */
function Asked({
  asks,
  typed,
  busy,
  onType,
}: {
  asks: readonly ActionAsk[];
  typed: Partial<Record<ActionAsk, string>>;
  busy: boolean;
  onType: (typed: Partial<Record<ActionAsk, string>>) => void;
}) {
  const [seen, setSeen] = useState(false);
  return (
    <div className="ac-asks">
      {asks.map((ask) => (
        <label key={ask}>
          <span>{t(ASKS[ask])}</span>
          <input
            className="cfg-input mono"
            type={seen ? "text" : "password"}
            autoComplete="new-password"
            spellCheck={false}
            disabled={busy}
            value={typed[ask] ?? ""}
            onChange={(e) => onType({ ...typed, [ask]: e.target.value })}
          />
        </label>
      ))}
      <label className="ac-seen">
        <input type="checkbox" checked={seen} onChange={(e) => setSeen(e.target.checked)} />
        {t("Show what I type")}
      </label>
      <small>
        {t("It goes to magpie alone: the AI doesn't see it and the chat doesn't keep it.")}
        {asks.includes("passphrase") && ` ${t("Nothing sealed with the passphrase opens without it, so keep it.")}`}
      </small>
    </div>
  );
}

function Buttons(props: ActionCardProps) {
  const { item, running, busy, disabled, undoStatus } = props;
  const [typed, setTyped] = useState<Partial<Record<ActionAsk, string>>>({});
  const asks = item.change?.asks ?? [];
  // A key is pasted, often with a space or a line end; a passphrase is what was typed.
  const secrets = asks.map((ask) => (ask === "key" ? (typed.key ?? "").trim() : (typed[ask] ?? "")));
  if (item.status === "pending") {
    let confirm = t("Confirm");
    if (busy) confirm = t("Executing…");
    else if (item.stale) confirm = t("Confirm with current values");
    return (
      <>
        {asks.length > 0 && <Asked asks={asks} typed={typed} busy={busy} onType={setTyped} />}
        <div className="ai-action-btns ac-btns">
          {!item.change?.blocked && (
            <button
              type="button"
              className="btn-primary"
              disabled={busy || disabled || secrets.some((x) => !x)}
              onClick={() => props.onConfirm(secrets.join("\n"))}
            >
              {confirm}
            </button>
          )}
          <button type="button" className="text action" disabled={busy || disabled} onClick={props.onCancel}>
            {t("Cancel")}
          </button>
        </div>
      </>
    );
  }
  if (item.status === "interrupted")
    return running ? null : (
      <div className="ai-action-btns ac-btns">
        <button type="button" className="text" onClick={props.onCheck}>
          {t("Ask AI to check")}
        </button>
      </div>
    );
  if (item.status !== "done" || running) return null;
  const undone = undoStatus && undoStatus !== "canceled";
  return (
    <div className="ai-action-btns ac-btns">
      {item.change?.undo && !item.undoOf && !undone && (
        <button type="button" className="text action" disabled={busy || disabled} onClick={props.onUndo}>
          <UndoIcon />
          {t("Undo")}
        </button>
      )}
      <button type="button" className="text" onClick={props.onReview}>
        {t("Ask AI to review results")}
      </button>
    </div>
  );
}

/** Copies the key the card made or printed, while the service holds it; on the card's one line, folded or not. */
function CopyKey({ item, onCopyKey }: Pick<ActionCardProps, "item" | "onCopyKey">) {
  const { keyUntil = 0 } = item;
  const held = useTicking((now) => now < keyUntil);
  if (!held) return null;
  return (
    <button type="button" className="text action ac-line-undo" onClick={(e) => onCopyKey(e.currentTarget)}>
      {item.tool === "change_magpie" ? t("Copy what it printed") : t("Copy the key")}
    </button>
  );
}

/** What became of the card that undoes this one. */
function UndoneNote({ status }: { status: AiActionStatus | undefined }) {
  if (!status || status === "canceled") return null;
  if (status === "done") return <p className="ac-undone">{t("Undone by the card below.")}</p>;
  if (status === "failed") return <p className="ac-undone">{t("The undo below failed.")}</p>;
  return <p className="ac-undone">{t("An undo card is open below.")}</p>;
}

/** What a command that waits for the user prints: the address to open or the code to confirm there. */
function Live({ text }: { text: string }) {
  return (
    <div className="ac-out ac-live">
      {text.split(/(https?:\/\/\S+)/).map((part, i) =>
        i % 2 ? (
          <a key={i} href={part} target="_blank" rel="noreferrer">
            {part}
          </a>
        ) : (
          part
        ),
      )}
    </div>
  );
}

function Output({ item }: { item: AiActionItem }) {
  if (item.status === "running" && item.live) return <Live text={item.live.trim()} />;
  if (item.status === "interrupted")
    return (
      <div className="ac-out">
        {item.change?.endsTurn && !item.change.endsTurn.cutOff
          ? t("magpie or Insights restarted while this ran, as an update does: check magpie's version.")
          : t("The service restarted while this ran; magpie's state was not checked.")}
      </div>
    );
  if (item.status !== "done" && item.status !== "failed") return null;
  const text = item.output || item.error || "";
  return text ? <div className="ac-out">{text}</div> : null;
}

/** The card's body: what the change does, then the buttons for its status. */
function Body(props: ActionCardProps) {
  const { item } = props;
  const change = item.change;
  if (!change)
    return (
      <>
        {item.reason && <p className="ac-reason">{item.reason}</p>}
        <code className="ac-code">{item.commandPreview}</code>
        <Buttons {...props} />
        <Output item={item} />
      </>
    );
  const shown = [
    item.title,
    change.subject.name,
    change.effect,
    ...change.rows.flatMap((r) => [r.label, r.before || "", r.after]),
  ].join(" ");
  const reason = reasonAddsTo(item.reason, shown) && (
    <p className="ac-reason">
      <span className="ac-label">{t("AI's reason")}</span> {item.reason}
    </p>
  );
  const { raw } = change;
  return (
    <>
      <Stale item={item} />
      {change.blocked && item.status === "pending" && (
        <div className="ac-notice" role="status">
          <p>{change.blocked}</p>
        </div>
      )}
      {/* Before a command, the only plain words on what it changes. */}
      {raw && reason}
      <ChangeRows rows={change.rows} />
      {raw && <RawChange raw={raw} />}
      {change.effect && <p className="ac-effect">{change.effect}</p>}
      <Notes lines={change.notes} />
      <Impact lines={change.impact} />
      <UndoLine item={item} change={change} />
      {!raw && reason}
      {/* A blocked card runs nothing, so it has no route or command. */}
      {!change.blocked && (
        <div className="ac-foot">
          <span className="ac-route" title={t("How the change reaches magpie")}>
            {change.route === "api" ? t("Management API") : t("Local magpie CLI")}
          </span>
          {!raw && (
            <details className="ac-cmd">
              <summary>
                <ExpandCaret />
                {t("Show the exact command")}
              </summary>
              <code className="ac-code">{item.commandPreview}</code>
            </details>
          )}
        </div>
      )}
      <Buttons {...props} />
      <UndoneNote status={props.undoStatus} />
      <Output item={item} />
    </>
  );
}

export function ActionCard(props: ActionCardProps) {
  const { item } = props;
  const change = item.change;
  const [open, setOpen] = useState(Boolean(props.focus));
  const bodyId = useId();
  const status = change?.blocked && item.status === "pending" ? BLOCKED : STATUS[item.status] || STATUS.pending;
  // A blocked card runs nothing, so it has no risk to show.
  const risk = change && !change.blocked ? RISKS[change.risk] : undefined;
  let kind = " legacy";
  if (change) kind = change.blocked ? " blocked" : ` ${change.risk}`;
  const cls = `ai-action ac ${item.status}${kind}${props.focus ? " is-focus" : ""}`;
  const undoOf = item.undoOf && (
    <p className="ac-undoes">
      <UndoIcon />
      <span>{t("Undoes: {title}", { title: item.undoOf.title })}</span>
    </p>
  );

  if (RESOLVED.has(item.status)) {
    const undo =
      item.status === "done" &&
      change?.undo &&
      !item.undoOf &&
      !props.running &&
      (!props.undoStatus || props.undoStatus === "canceled");
    return (
      <section className={`${cls} folded${open ? " open" : ""}`} aria-label={item.title}>
        <div className="ac-line">
          <button
            type="button"
            className="ac-toggle"
            aria-expanded={open}
            aria-controls={bodyId}
            onClick={() => setOpen((v) => !v)}
          >
            <ExpandCaret open={open} />
            <span className={`badge ${status.badge}`}>{t(status.label)}</span>
            <span className="ac-line-title">{item.title}</span>
          </button>
          <CopyKey item={item} onCopyKey={props.onCopyKey} />
          {undo && !open && (
            <button
              type="button"
              className="text action ac-line-undo"
              disabled={props.busy || props.disabled}
              onClick={props.onUndo}
            >
              <UndoIcon />
              {t("Undo")}
            </button>
          )}
        </div>
        {open && (
          <div id={bodyId} className="ac-folded-body">
            {undoOf}
            {change && (
              <div className="ac-head">
                <span className="ac-subject">
                  {t(SUBJECTS[change.subject.kind])} · <span className="ac-name">{change.subject.name}</span>
                </span>
              </div>
            )}
            {item.status === "done" && <Since item={item} loadTraffic={props.loadTraffic} />}
            <Body {...props} />
          </div>
        )}
      </section>
    );
  }

  return (
    <section className={cls} aria-label={item.title}>
      <div className="ac-head">
        {(item.status !== "pending" || !risk) && <span className={`badge ${status.badge}`}>{t(status.label)}</span>}
        {item.stale && item.status === "pending" && <span className="badge warn">{t("magpie changed")}</span>}
        {risk && <span className={`badge ${risk.badge}`}>{t(risk.label)}</span>}
        {change && (
          <span className="ac-subject">
            {t(SUBJECTS[change.subject.kind])} · <span className="ac-name">{change.subject.name}</span>
          </span>
        )}
      </div>
      <b className="ac-title">{item.title}</b>
      {undoOf}
      <Body {...props} />
    </section>
  );
}
