// Model checks: which model an account really answers with.
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  type AccountToCheck,
  AUTO_ROUNDS,
  type Check,
  type ChecksAnswer,
  clientOf,
  effortsFor,
  type LiveChecks,
  sameWay,
  USUAL_PARALLEL,
  waysFor,
} from "../../shared/fingerprint";
import { fmtTokens } from "../../shared/format";
import { t } from "../../shared/i18n";
import type { LoadedPage } from "../../shared/types";
import { type Column, canAsk } from "../checkCells";
import { Card } from "../components/Primitives";
import { fmtCount } from "../format";
import { usePoll } from "../poll";
import "../styles/checks.css";
import { call, failureMessage, mode, pageToken } from "../transport";
import type { UrlChanges } from "../urlState";
import type { ShowToast } from "../useToast";
import { CheckAccounts } from "./CheckAccounts";
import { CheckModels } from "./CheckModels";
import { CheckResults } from "./CheckResults";
import { CheckReference, CheckSettings, CheckWays, type HowToCheck } from "./CheckSettings";
import { outcomeOf, worstOf } from "./CheckTile";
import { PastChecks } from "./PastChecks";

const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
const POLL_MS = 400;
const UNDO_MS = 8000;
const AUTO_MOST = 5;
/** A detector with more requests a round starts with one account. */
const MANY_REQUESTS = 20;
/** A run of more requests has its cost stand out. */
const PLENTY = 500;

type Act =
  | "start"
  | "stop"
  | "download"
  | "more"
  | "client"
  | "delete"
  | "restore"
  | "pause"
  | "pause-run"
  | "pause-cancel"
  | "pause-undo";

/** What a check takes, from its fewest rounds to its most; `tokens` a request's, 0 when unknown. */
function costText(requests: readonly [number, number], tokens: number): string {
  const range = (text: (n: number) => string): string => [...new Set(requests.map(text))].join("–");
  const n = range(fmtCount);
  if (!tokens) return t("{n} requests", { n });
  return t("{n} requests · about {tokens} tokens", { n, tokens: range((x) => fmtTokens(x * tokens)) });
}

/** The outcomes a chip has a dot for. */
const SAYING = new Set(["running", "match", "differs", "suspect", "failed"]);

const toneOf = (checks: readonly Check[]): string => {
  const worst = worstOf(checks);
  const { tone } = worst ? outcomeOf(worst) : { tone: "" };
  return SAYING.has(tone) ? tone : "";
};

function lastOf(checks: readonly Check[], detector: string, model: string): Check[] {
  const own = checks.filter((c) => c.detector === detector && c.model === model);
  return own.filter((c) => c.run === own[0].run);
}

/** What a request of the detector took on average, of the checks kept, at the models given if any of them was checked. */
function tokensEach(checks: readonly Check[], detector: string, models: readonly string[]): number {
  const own = checks.filter((c) => c.detector === detector && c.reading);
  const same = own.filter((c) => models.includes(c.model));
  const rounds = (same.length ? same : own).flatMap((c) => c.rounds).filter((r) => r.tokens > 0);
  const ended = rounds.reduce((n, r) => n + r.ended, 0);
  return ended ? rounds.reduce((n, r) => n + r.tokens, 0) / ended : 0;
}

const reached = (a: AccountToCheck): boolean => a.served || a.signedIn === true;

function useChecks(given: ChecksAnswer, onGo: (c: UrlChanges) => void, onNotice: ShowToast) {
  const [answer, setAnswer] = useState(given);
  const [busy, setBusy] = useState<Act | "">("");
  useEffect(() => setAnswer(given), [given]);

  const refresh = useCallback(async () => {
    if ((await mode()) === "fetch") setAnswer(await call<ChecksAnswer>("model-checks"));
  }, []);
  useEffect(() => void refresh().catch(() => {}), [refresh]);
  usePoll(answer.running, POLL_MS, async () => {
    if ((await mode()) !== "fetch") return;
    const live = await call<LiveChecks>("model-checks", { live: 1 });
    if (!live.running) return refresh();
    const now = new Map(live.checks.map((c) => [c.id, c]));
    setAnswer((was) => ({ ...was, checks: was.checks.map((c) => now.get(c.id) ?? c) }));
  });

  const run = async (act: Act, params: Record<string, string> = {}) => {
    const body = { checkAct: act, ...params };
    if ((await mode()) === "navigate") {
      onGo({ ...body, token: pageToken() });
      return;
    }
    setBusy(act);
    try {
      setAnswer(await call<ChecksAnswer>("model-check", {}, { body }));
      if (act === "delete")
        onNotice(t("Past checks deleted"), { label: t("Undo"), run: () => void run("restore") }, UNDO_MS);
    } catch (e) {
      const message = failureMessage(e);
      if (message) onNotice(message);
    } finally {
      setBusy("");
    }
  };
  return { answer, busy, run };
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
  const { detectors, clients, accounts, models, checks, running } = answer;
  const [last] = checks;
  const lastRun = checks.filter((c) => c.run === last?.run);
  const [by, setBy] = useState(last?.detector ?? detectors[0]?.id ?? "");
  /** The models picked, in that order; the first offered until any was. */
  const [names, setNames] = useState<readonly string[] | null>(
    lastRun.length ? [...new Set(lastRun.map((c) => c.model))] : null,
  );
  const [how, setHow] = useState<HowToCheck>({
    efforts: lastRun.length ? lastRun.map((c) => c.effort) : [""],
    speeds: lastRun.length ? [...new Set(lastRun.map((c) => Boolean(c.fast)))] : [false],
    rounds: last?.plan ?? AUTO_ROUNDS,
    parallel: last?.parallel ?? USUAL_PARALLEL,
    api: false,
  });
  /** The accounts picked; none stands for all that are on. */
  const [only, setOnly] = useState<readonly string[]>(() => {
    const ran = [...new Set(lastRun.map((c) => c.account))];
    const asked = models.filter((m) => lastRun.some((c) => c.model === m.model));
    const usual = accounts.filter((a) => a.on && reached(a) && asked.some((m) => m.asked[a.pin]));
    return usual.every((a) => ran.includes(a.pin)) ? [] : ran;
  });
  const [reference, setReference] = useState(checks.find((c) => c.reference)?.reference ?? "");

  const detector = detectors.find((d) => d.id === by);
  const compares = detector?.needsReference ?? false;
  const noLibrary = detector?.libraryAt === null;
  const offered = useMemo(
    () => models.filter((m) => (noLibrary || m.known[by]) && (!compares || Object.keys(m.asked).length > 1)),
    [models, by, noLibrary, compares],
  );
  const known = (names ?? []).filter((name) => offered.some((m) => m.model === name));
  const cleared = names?.length === 0;
  const picked = known.length || cleared ? known : offered.slice(0, 1).map((m) => m.model);
  const chosen = offered.filter((m) => picked.includes(m.model));
  const levels = [...new Set(chosen.flatMap((m) => m.efforts))].sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
  const efforts = effortsFor({ efforts: levels }, how.efforts);
  const agents = detector?.clients ? clients.filter((c) => chosen.some((m) => clientOf(m.model) === c.id)) : [];

  const usable = accounts
    .filter((a) => reached(a) && chosen.some((m) => m.asked[a.pin]))
    .sort((a, b) => Number(b.on) - Number(a.on));
  const trusted = compares ? usable.find((a) => a.pin === reference) : undefined;
  const open = usable.filter((a) => a !== trusted);
  const named = only.filter((pin) => open.some((a) => a.pin === pin));
  const asking = open.filter((a) => (named.length ? named.includes(a.pin) : a.on));
  const fast = chosen.some((m) => m.fast.length > 0);
  const columns = chosen.flatMap((model) => waysFor(model, efforts, how.speeds).map((way) => ({ ...way, model })));
  const targets = chosen.flatMap((m) => {
    const pins = asking.filter((a) => m.asked[a.pin]).map((a) => a.pin);
    return pins.length && (!compares || (trusted && m.asked[trusted.pin])) ? [{ ...m, pins }] : [];
  });
  const locked = running || busy === "start" || busy === "more";
  const latest = (pin: string, col: Column) =>
    checks.find((c) => c.detector === by && c.model === col.model.model && c.account === pin && sameWay(c, col));

  const roundsOf = (each: number) =>
    targets.reduce(
      (n, m) =>
        columns
          .filter((x) => x.model.model === m.model)
          .map((x) => m.pins.filter((pin) => canAsk(x, pin)).length)
          .reduce((sum, pins) => sum + pins * each + (trusted && pins ? 1 : 0), n),
      0,
    );
  const tokens = tokensEach(checks, by, picked);
  const each = detector?.requests ?? 0;
  const requests = [each * roundsOf(how.rounds || 1), each * roundsOf(how.rounds || AUTO_MOST)] as const;
  const start = () =>
    void run("start", {
      checkBy: by,
      checkTargets: targets.map((m) => [m.model, trusted?.pin ?? "", ...m.pins].join("\t")).join("\n"),
      checkEfforts: efforts.map((x) => x || "default").join(","),
      checkSpeeds: how.speeds.map((x) => (x ? "fast" : "default")).join(","),
      checkRounds: String(how.rounds),
      checkParallel: String(how.parallel),
      ...(how.api ? { checkVia: "api" } : {}),
    });
  let go = t("Check");
  if (busy === "start") go = noLibrary ? t("Downloading…") : t("Starting…");

  if (!offered.length)
    return (
      <Card className="ck">
        <p className="ck-note">{t("No model to check.")}</p>
      </Card>
    );
  return (
    <>
      <Card className="ck">
        <div className="ck-form">
          <span>{t("Model")}</span>
          <CheckModels
            models={offered}
            chosen={picked}
            toneOf={(m) => toneOf(lastOf(checks, by, m))}
            onPick={(name) => setNames(picked.includes(name) ? picked.filter((x) => x !== name) : [...picked, name])}
            onSet={setNames}
          />
          {open.length > 1 && (
            <>
              <span>{t("Account")}</span>
              <CheckAccounts
                accounts={open}
                chosen={named}
                toneOf={(pin) => toneOf(columns.flatMap((x) => latest(pin, x) ?? []))}
                onChange={setOnly}
              />
            </>
          )}
          {compares && usable.length > 0 && (
            <>
              <span>{t("Compared with")}</span>
              <CheckReference
                accounts={usable}
                reference={trusted?.pin ?? ""}
                locked={locked}
                onReference={setReference}
              />
            </>
          )}
          {levels.length > 0 && (
            <>
              <span>{t("Effort")}</span>
              <CheckWays
                how={{ ...how, efforts, speeds: fast ? how.speeds : [false] }}
                levels={levels}
                fast={fast}
                locked={locked}
                onChange={(patch) => setHow({ ...how, ...patch })}
              />
            </>
          )}
        </div>
        <div className="ck-bar">
          <CheckSettings
            how={how}
            several={columns.length * asking.length > 1}
            clients={agents}
            detectors={detectors}
            detector={by}
            locked={locked}
            onChange={(patch) => setHow({ ...how, ...patch })}
            onClient={(id, bin) => void run("client", { checkClient: id, checkPath: bin })}
            onDetector={(id) => {
              setBy(id);
              const many = (detectors.find((d) => d.id === id)?.requests ?? 0) > MANY_REQUESTS;
              if (many && !named.length) setOnly(asking.slice(0, 1).map((a) => a.pin));
            }}
          />
          <div className="ck-go">
            {running ? (
              <button type="button" className="cfg-btn-sec" onClick={() => void run("stop")}>
                {t("Stop")}
              </button>
            ) : (
              <button type="button" className="cfg-btn-pri" disabled={!targets.length || busy !== ""} onClick={start}>
                {go}
              </button>
            )}
            {!running && (
              <span className={requests[1] > PLENTY ? "ck-note much" : "ck-note"}>{costText(requests, tokens)}</span>
            )}
          </div>
        </div>
      </Card>
      {answer.paused && (
        <p className="ck-paused" role="status">
          {t("Paused {account}", { account: answer.paused })}
          <button
            type="button"
            className="text"
            disabled={busy !== "" || running}
            onClick={() => void run("pause-undo")}
          >
            {t("Undo")}
          </button>
        </p>
      )}
      {chosen.length > 0 && (
        <CheckResults
          answer={answer}
          detector={by}
          columns={columns}
          accounts={asking}
          locked={locked}
          onMore={(c) => void run("more", { checkId: c.id })}
          pause={{
            busy: busy.startsWith("pause"),
            onAsk: (c) => void run("pause", { checkId: c.id }),
            onConfirm: (id) => void run("pause-run", { checkId: id }),
            onCancel: () => void run("pause-cancel"),
          }}
        />
      )}
      <PastChecks answer={answer} onDelete={(id = "") => void run("delete", { checkRun: id })} />
      {detector?.libraryAt && (
        <p className="ck-note ck-library">
          {t("Library of {date}", { date: detector.libraryAt.slice(0, 10) })}
          <button
            type="button"
            className="text"
            disabled={busy !== "" || running}
            onClick={() => void run("download", { checkBy: by })}
          >
            {busy === "download" ? t("Downloading…") : t("Update")}
          </button>
        </p>
      )}
    </>
  );
}
