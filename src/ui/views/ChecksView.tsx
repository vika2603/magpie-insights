// Model checks: which model an account really answers with. The reader picks a model and the accounts to ask; each
// round lists the accounts side by side, with what the detector made of their answers.
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  type AccountToCheck,
  type Check,
  type ChecksAnswer,
  type DetectorInfo,
  VERDICT_NAMES,
} from "../../shared/fingerprint";
import { msg, t } from "../../shared/i18n";
import type { LoadedPage } from "../../shared/types";
import { accountLabel, accountTip } from "../accountNames";
import { SegGroup } from "../components/Controls";
import { ExpandCaret } from "../components/Icons";
import { Card, CardNote } from "../components/Primitives";
import { fmtAgo, fmtCompact, fmtCount, fmtPct } from "../format";
import { usePoll } from "../poll";
import "../styles/checks.css";
import { call, failureMessage, mode, pageToken } from "../transport";
import type { UrlChanges } from "../urlState";
import type { ShowToast } from "../useToast";

const POLL_MS = 1000;
/** Rounds shown before "Show all". */
const ROUNDS = 6;

/** What each detector does, by id. */
const EXPLAINED: Record<string, string> = {
  dubias: msg(
    "Asks for 300 random numbers three times and compares the model's habits with a library of known models.",
  ),
  "one-word": msg(
    "Asks many one-word questions and compares the answers with those of an account you trust. Works for models no library has.",
  ),
};

type Act = { act: "start" | "stop" | "download"; by?: string; model?: string; accounts?: string[]; reference?: string };

const libraryDay = (iso: string): string => iso.slice(0, 10);

/** An account by its provider and name; one magpie no longer has by its pin. */
const nameOf = (a: AccountToCheck | undefined, pin = ""): string =>
  a ? `${a.provider} · ${accountLabel(a.account, a.name, true)}` : pin;

function Account({ account: a, pin }: { account?: AccountToCheck; pin?: string }) {
  return (
    <span className="ck-account" title={a && `${a.provider} · ${accountTip(a.account, a.name, true)}`}>
      {nameOf(a, pin)}
    </span>
  );
}

function useChecks(given: ChecksAnswer, onGo: (c: UrlChanges) => void, onNotice: ShowToast) {
  const [answer, setAnswer] = useState(given);
  const [busy, setBusy] = useState<Act["act"] | "">("");
  useEffect(() => setAnswer(given), [given]);

  const refresh = useCallback(async () => {
    if ((await mode()) === "fetch") setAnswer(await call<ChecksAnswer>("model-checks"));
  }, []);
  // The page may show this view from its cache, from before a check moved on.
  useEffect(() => void refresh().catch(() => {}), [refresh]);
  usePoll(answer.running, POLL_MS, refresh);

  const run = async ({ act, by, model, accounts, reference }: Act) => {
    const body = {
      checkAct: act,
      ...(by ? { checkBy: by } : {}),
      ...(model ? { checkModel: model } : {}),
      ...(accounts ? { checkAccount: accounts.join("\n") } : {}),
      ...(reference ? { checkRef: reference } : {}),
    };
    if ((await mode()) === "navigate") {
      onGo({ ...body, token: pageToken() });
      return;
    }
    setBusy(act);
    try {
      setAnswer(await call<ChecksAnswer>("model-check", {}, { body }));
    } catch (e) {
      const message = failureMessage(e);
      if (message) onNotice(message);
    } finally {
      setBusy("");
    }
  };
  return { answer, busy, run };
}

function LibraryLine({ detector: d, busy, onDownload }: { detector: DetectorInfo; busy: boolean; onDownload(): void }) {
  if (d.libraryAt === undefined) return null;
  return (
    <div className="ck-library">
      <span>
        {d.libraryAt
          ? t("Library of {date}", { date: libraryDay(d.libraryAt) })
          : t("{name} needs its library of known models first: about 8 MB, from its project's site or a mirror.", {
              name: d.name,
            })}
      </span>
      <button
        type="button"
        className={d.libraryAt ? "text ck-update" : "cfg-btn-sec"}
        disabled={busy}
        onClick={onDownload}
      >
        {busy && t("Downloading…")}
        {!busy && (d.libraryAt ? t("Update") : t("Download"))}
      </button>
    </div>
  );
}

function outcome(c: Check): { text: string; tone: string } {
  if (c.state === "running")
    return {
      text: t("{n} of {total} requests done", { n: fmtCount(c.ended), total: fmtCount(c.requests) }),
      tone: "running",
    };
  if (c.state === "stopped") return { text: t("Stopped"), tone: "none" };
  if (!c.reading) return { text: t("Failed"), tone: "none" };
  return { text: t(VERDICT_NAMES[c.reading.verdict]), tone: c.reading.verdict };
}

/** What the answers look like, in a few words. */
function told({ reading: r, error }: Check): string {
  if (error) return error;
  if (!r) return "";
  if (r.distance !== null) return t("Distance {d} from the trusted account", { d: r.distance.toFixed(2) });
  const [first, second] = r.candidates;
  if (!first || first.confidence === null) return "";
  if (r.verdict === "unsure" && second)
    return t("Between {a} and {b}", {
      a: `${first.name} (${fmtPct(first.confidence, 0)})`,
      b: `${second.name} (${fmtPct(second.confidence, 0)})`,
    });
  return `${first.name} · ${fmtPct(first.confidence, 0)}`;
}

function CheckRow({ check: c, account }: { check: Check; account?: AccountToCheck }) {
  const [open, setOpen] = useState(false);
  const { text, tone } = outcome(c);
  const candidates = c.reading?.candidates ?? [];
  const says = told(c);
  return (
    <li className="ck-row">
      <button
        type="button"
        className="ck-line"
        aria-expanded={candidates.length ? open : undefined}
        disabled={!candidates.length}
        onClick={() => setOpen(!open)}
      >
        <Account account={account} pin={c.account} />
        <span className={`ck-verdict ${tone}`}>{text}</span>
        <span className="ck-told" title={says}>
          {says}
        </span>
        {candidates.length > 0 && <ExpandCaret open={open} />}
      </button>
      {open && (
        <div className="ck-more">
          {candidates.map((x) => (
            <div key={x.model} className="ck-candidate">
              <span>{x.name}</span>
              <i aria-hidden="true">
                <b style={{ width: `${(x.confidence ?? 0) * 100}%` }} />
              </i>
              <span className="n">{fmtPct(x.confidence, 1)}</span>
            </div>
          ))}
          <div className="faint">
            {t("{n} answers used · {tokens} tokens", {
              n: fmtCount(c.reading?.used),
              tokens: fmtCompact(c.tokens),
            })}
            {c.libraryAt && ` · ${t("Library of {date}", { date: libraryDay(c.libraryAt) })}`}
          </div>
        </div>
      )}
    </li>
  );
}

export function ChecksView({
  state,
  onGo,
  onNotice,
}: {
  state: LoadedPage<"checks">;
  onGo: (changes: UrlChanges) => void;
  onNotice: ShowToast;
}) {
  const { answer, busy, run } = useChecks(state.data, onGo, onNotice);
  const { detectors, accounts, models, checks, running } = answer;
  const [by, setBy] = useState(checks[0]?.detector ?? detectors[0]?.id ?? "");
  const [model, setModel] = useState(checks[0]?.model ?? "");
  const [picked, setPicked] = useState<readonly string[]>([]);
  const [reference, setReference] = useState("");
  const [all, setAll] = useState(false);

  const detector = detectors.find((d) => d.id === by);
  const offered = useMemo(() => models.filter((m) => m.detectors.includes(by)), [models, by]);
  const chosen = offered.find((m) => m.model === model);
  const having = chosen ? accounts.filter((a) => chosen.asked[a.pin]) : [];
  const trusted = detector?.needsReference ? having.find((a) => a.pin === reference) : undefined;
  const asking = having.filter((a) => picked.includes(a.pin) && a !== trusted);
  const ready = asking.length > 0 && (!detector?.needsReference || Boolean(trusted));
  const requests = (detector?.requests ?? 0) * (asking.length + (trusted ? 1 : 0));
  const accountOf = (pin: string) => accounts.find((a) => a.pin === pin);

  const rounds = useMemo(() => {
    const byRun = new Map<string, Check[]>();
    for (const c of checks) byRun.set(c.run, [...(byRun.get(c.run) ?? []), c]);
    return [...byRun.values()];
  }, [checks]);

  return (
    <>
      <Card
        head={
          <>
            <b>{t("Which model does an account really answer with?")}</b>
            <CardNote text={t("Sends real requests, which count towards the account's quota")} />
          </>
        }
      >
        <div className="ck-form">
          <SegGroup items={detectors.map((d) => [d.id, t(d.name)])} current={by} onSelect={setBy} />
          <p className="ck-explained">{t(EXPLAINED[by] ?? "")}</p>
          {detector && (
            <LibraryLine
              detector={detector}
              busy={busy === "download"}
              onDownload={() => void run({ act: "download", by })}
            />
          )}
          {offered.length > 0 && (
            <label className="ck-field">
              <span>{t("Model")}</span>
              <select
                value={chosen?.model ?? ""}
                onChange={(e) => {
                  setModel(e.target.value);
                  setPicked([]);
                }}
              >
                <option value="" disabled>
                  {t("Choose a model")}
                </option>
                {offered.map((m) => (
                  <option key={m.model} value={m.model}>
                    {m.model}
                  </option>
                ))}
              </select>
            </label>
          )}
          {chosen && detector?.needsReference && (
            <label className="ck-field">
              <span>{t("Account you trust")}</span>
              <select value={trusted?.pin ?? ""} onChange={(e) => setReference(e.target.value)}>
                <option value="" disabled>
                  {t("Choose an account")}
                </option>
                {having.map((a) => (
                  <option key={a.pin} value={a.pin}>
                    {nameOf(a)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {chosen && (
            <fieldset className="ck-accounts">
              <legend>{t("Accounts to check")}</legend>
              {having.map((a) => (
                <label key={a.pin}>
                  <input
                    type="checkbox"
                    checked={asking.includes(a)}
                    disabled={a === trusted}
                    onChange={(e) =>
                      setPicked(e.target.checked ? [...picked, a.pin] : picked.filter((pin) => pin !== a.pin))
                    }
                  />
                  <Account account={a} />
                  {!a.on && <span className="faint">{t("off in magpie")}</span>}
                </label>
              ))}
            </fieldset>
          )}
          <div className="ck-go">
            {running ? (
              <button type="button" className="cfg-btn-sec" onClick={() => void run({ act: "stop" })}>
                {t("Stop")}
              </button>
            ) : (
              <button
                type="button"
                className="cfg-btn-pri"
                disabled={!ready || busy !== ""}
                onClick={() =>
                  void run({
                    act: "start",
                    by,
                    model: chosen?.model,
                    accounts: asking.map((a) => a.pin),
                    reference: trusted?.pin,
                  })
                }
              >
                {ready ? t("Check with {n} requests", { n: fmtCount(requests) }) : t("Check")}
              </button>
            )}
          </div>
        </div>
      </Card>
      {rounds.length > 0 && (
        <Card head={<b>{t("Results")}</b>}>
          {rounds.slice(0, all ? undefined : ROUNDS).map((round) => {
            const [first] = round;
            return (
              <section key={first.run} className="ck-round">
                <header>
                  <b>{first.model}</b>
                  <span className="faint">
                    {t(detectors.find((d) => d.id === first.detector)?.name ?? first.detector)}
                    {first.reference &&
                      ` · ${t("compared with {account}", { account: nameOf(accountOf(first.reference), first.reference) })}`}
                    {` · ${fmtAgo(first.at)}`}
                  </span>
                </header>
                <ul>
                  {round.map((c) => (
                    <CheckRow key={c.id} check={c} account={accountOf(c.account)} />
                  ))}
                </ul>
                {round.some((c) => c.reading?.verdict === "differs") && (
                  <p className="ck-advice">
                    {t(
                      "One result is no proof: detectors do mistake models. Check again at another time, and the vendor's own API too if you can.",
                    )}
                  </p>
                )}
              </section>
            );
          })}
          {rounds.length > ROUNDS && !all && (
            <button type="button" className="text" onClick={() => setAll(true)}>
              {t("Show all")}
            </button>
          )}
        </Card>
      )}
    </>
  );
}
