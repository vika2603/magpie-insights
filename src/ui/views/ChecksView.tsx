// Model checks: which model an account really answers with. A model and accounts are picked from the start, so that one
// click checks them; each account's tile then shows its answers coming in and what the detector made of them.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { AccountToCheck, Check, ChecksAnswer } from "../../shared/fingerprint";
import { msg, t } from "../../shared/i18n";
import type { LoadedPage } from "../../shared/types";
import { accountLabel } from "../accountNames";
import { SegGroup } from "../components/Controls";
import { ExpandCaret } from "../components/Icons";
import { Card } from "../components/Primitives";
import { fmtAgo, fmtCompact, fmtCount, fmtPct } from "../format";
import { usePoll } from "../poll";
import "../styles/checks.css";
import { call, failureMessage, mode, pageToken } from "../transport";
import type { UrlChanges } from "../urlState";
import type { ShowToast } from "../useToast";
import { CheckModels } from "./CheckModels";
import { Candidates, CheckTile, outcomeOf, Verdict } from "./CheckTile";

/** Often enough that what a model says is seen coming. */
const POLL_MS = 500;
/** Past checks shown before "Show all". */
const PAST = 8;
/** From this many requests an account, only one account is picked for the reader. */
const MANY_REQUESTS = 20;

/** What each detector does, by id. */
const EXPLAINED: Record<string, string> = {
  dubias: msg(
    "Has the model name some 300 numbers at random and looks up whose habits they are in a library of known models.",
  ),
  "one-word": msg(
    "Asks many one-word questions and compares the answers with those of an account you trust. For models no library has.",
  ),
};

type Act = { act: "start" | "stop" | "download"; by?: string; model?: string; accounts?: string[]; reference?: string };

/** Those magpie serves first, and of these the ones it routes to. */
const rank = (a: AccountToCheck): number => (a.served ? 2 : 0) + (a.on ? 1 : 0);

const libraryDay = (iso: string): string => iso.slice(0, 10);

/** An account by its provider and name; one magpie no longer has by its pin. */
const nameOf = (a: AccountToCheck | undefined, pin = ""): string =>
  a ? `${a.provider} · ${accountLabel(a.account, a.name, true)}` : pin;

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

/** What the answers look like, in a few words. */
function told({ reading: r, error }: Check): string {
  if (error) return error;
  if (!r) return "";
  if (r.distance !== null) return t("Distance {d} from the trusted account", { d: r.distance.toFixed(2) });
  const [first] = r.candidates;
  return first ? `${first.name} · ${fmtPct(first.confidence, 0)}` : "";
}

function PastCheck({ check: c, answer }: { check: Check; answer: ChecksAnswer }) {
  const [open, setOpen] = useState(false);
  const account = (pin: string) =>
    nameOf(
      answer.accounts.find((a) => a.pin === pin),
      pin,
    );
  const says = told(c);
  const detector = answer.detectors.find((d) => d.id === c.detector)?.name ?? c.detector;
  return (
    <li>
      <button type="button" className="ck-line" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Verdict check={c} />
        <b>{c.model}</b>
        <span className="ck-what">
          <span className="ck-by">{account(c.account)}</span>
          <span className="ck-told" title={says}>
            {says}
          </span>
        </span>
        <span className="ck-note">{fmtAgo(c.at)}</span>
        <ExpandCaret open={open} />
      </button>
      {open && (
        <div className="ck-more">
          <Candidates check={c} />
          <span className="ck-note">
            {[
              t(detector),
              c.reference && t("compared with {account}", { account: account(c.reference) }),
              c.reading && t("{n} answers used", { n: fmtCount(c.reading.used) }),
              t("{n} tokens", { n: fmtCompact(c.tokens) }),
              c.libraryAt && t("Library of {date}", { date: libraryDay(c.libraryAt) }),
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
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
  /** The accounts picked by hand; null while those picked for the reader stand. */
  const [picks, setPicks] = useState<readonly string[] | null>(null);
  const [reference, setReference] = useState(checks.find((c) => c.reference)?.reference ?? "");
  const [all, setAll] = useState(false);

  const detector = detectors.find((d) => d.id === by);
  const compares = detector?.needsReference ?? false;
  const noLibrary = detector?.libraryAt === null;
  const offered = useMemo(
    () =>
      models.filter(
        (m) =>
          // What a library knows shows once it is here.
          (noLibrary || m.detectors.includes(by)) && (!compares || Object.keys(m.asked).length > 1),
      ),
    [models, by, noLibrary, compares],
  );
  const chosen = offered.find((m) => m.model === model) ?? offered[0];
  const having = chosen ? accounts.filter((a) => chosen.asked[a.pin]).sort((a, b) => rank(b) - rank(a)) : [];
  const trusted = compares ? having.find((a) => a.pin === reference) : undefined;
  const requestsEach = detector?.requests ?? 0;
  const preset = having
    .filter((a) => a.on && a.served && a !== trusted)
    .slice(0, requestsEach > MANY_REQUESTS ? 1 : undefined);
  const asking = picks ? having.filter((a) => picks.includes(a.pin) && a !== trusted) : preset;
  const requests = requestsEach * (asking.length + (trusted ? 1 : 0));
  const latest = (pin: string) =>
    checks.find((c) => c.detector === by && c.model === chosen?.model && c.account === pin);
  const shown = having.map((a) => latest(a.pin));
  // One that was stopped came to nothing.
  const past = checks.filter((c) => c.state === "done" || c.state === "failed");

  let missing = "";
  if (compares && !trusted) missing = t("Choose an account to compare with");
  else if (!asking.length) missing = t("Pick an account");

  const start = () =>
    void run({
      act: "start",
      by,
      model: chosen?.model,
      accounts: asking.map((a) => a.pin),
      reference: trusted?.pin,
    });
  let go = asking.some((a) => latest(a.pin)) ? t("Check again@@model check") : t("Check");
  if (busy === "start") go = noLibrary ? t("Downloading the library…") : t("Starting…");

  return (
    <>
      <Card className="ck">
        <div className="ck-top">
          <div>
            <h2>{t("Which model does an account really answer with?")}</h2>
            <p>{t(EXPLAINED[by] ?? "")}</p>
          </div>
          <SegGroup
            items={detectors.map((d) => [d.id, t(d.name)])}
            current={by}
            label={t("Detector")}
            onSelect={(id) => {
              setBy(id);
              setPicks(null);
            }}
          />
        </div>
        {!chosen && (
          <p className="ck-none">
            {compares ? t("No model is at two accounts, so there is nothing to compare.") : t("No model to check.")}
          </p>
        )}
        {chosen && (
          <>
            <CheckModels
              models={offered}
              current={chosen.model}
              toneOf={(m) => {
                const last = checks.find((c) => c.detector === by && c.model === m);
                return last ? outcomeOf(last).tone : "";
              }}
              onPick={(m) => {
                setModel(m);
                setPicks(null);
              }}
            />
            <div className="ck-tiles">
              {having.map((a, i) => (
                <CheckTile
                  key={`${chosen.model}|${a.pin}`}
                  account={a}
                  check={shown[i]}
                  picked={asking.includes(a)}
                  trusted={a === trusted}
                  locked={running || busy === "start"}
                  onPick={(on) => {
                    const now = asking.map((x) => x.pin);
                    setPicks(on ? [...now, a.pin] : now.filter((pin) => pin !== a.pin));
                  }}
                  onTrust={compares ? () => setReference(a === trusted ? "" : a.pin) : undefined}
                />
              ))}
            </div>
            {shown.some((c) => c?.reading?.verdict === "differs") && (
              <p className="ck-advice">
                {t(
                  "One result is no proof: detectors do mistake models. Check again at another time, and the vendor's own API too if you can.",
                )}
              </p>
            )}
            <div className="ck-go">
              {running ? (
                <button type="button" className="cfg-btn-sec" onClick={() => void run({ act: "stop" })}>
                  {t("Stop")}
                </button>
              ) : (
                <button type="button" className="cfg-btn-pri" disabled={missing !== "" || busy !== ""} onClick={start}>
                  {go}
                </button>
              )}
              <span className="ck-note">
                {!running &&
                  (missing ||
                    t("{n} real requests, which count towards the quota", { n: fmtCount(requests) }) +
                      (noLibrary ? ` · ${t("downloads the library of known models first, about 8 MB")}` : ""))}
              </span>
              {detector?.libraryAt && (
                <span className="ck-note ck-library">
                  {t("Library of {date}", { date: libraryDay(detector.libraryAt) })}
                  <button
                    type="button"
                    className="text"
                    disabled={busy !== "" || running}
                    onClick={() => void run({ act: "download", by })}
                  >
                    {busy === "download" ? t("Downloading…") : t("Update")}
                  </button>
                </span>
              )}
            </div>
          </>
        )}
      </Card>
      {past.length > 0 && (
        <Card head={<b>{t("Past checks")}</b>}>
          <ul className="ck-past">
            {past.slice(0, all ? undefined : PAST).map((c) => (
              <PastCheck key={c.id} check={c} answer={answer} />
            ))}
          </ul>
          {past.length > PAST && !all && (
            <button type="button" className="text" onClick={() => setAll(true)}>
              {t("Show all")}
            </button>
          )}
        </Card>
      )}
    </>
  );
}
