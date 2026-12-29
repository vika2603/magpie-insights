// Model checks: which model an account really answers with.
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  type AccountToCheck,
  AUTO_ROUNDS,
  type ChecksAnswer,
  clientOf,
  type LiveChecks,
} from "../../shared/fingerprint";
import { msg, t } from "../../shared/i18n";
import type { LoadedPage } from "../../shared/types";
import { SegGroup } from "../components/Controls";
import { Card } from "../components/Primitives";
import { fmtCount } from "../format";
import { usePoll } from "../poll";
import "../styles/checks.css";
import { call, failureMessage, mode, pageToken } from "../transport";
import type { UrlChanges } from "../urlState";
import type { ShowToast } from "../useToast";
import { CheckModels } from "./CheckModels";
import { CheckSettings, type HowToCheck } from "./CheckSettings";
import { CheckTile, outcomeOf } from "./CheckTile";
import { PastChecks } from "./PastChecks";

const POLL_MS = 400;
const AUTO_MOST = 5;
/** From this many requests a round, only one account is picked from the start. */
const MANY_REQUESTS = 20;

const EXPLAINED: Record<string, string> = {
  dubias: msg("Compares with a library of known models"),
  "one-word": msg("Compares with an account you trust"),
};

type Act = "start" | "stop" | "download" | "more" | "client";

const rank = (a: AccountToCheck): number => (a.served || a.signedIn ? 2 : 0) + (a.on ? 1 : 0);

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
  const { detectors, clients, accounts, models, habits, checks, running } = answer;
  const [last] = checks;
  const [by, setBy] = useState(last?.detector ?? detectors[0]?.id ?? "");
  const [model, setModel] = useState(last?.model ?? "");
  const [how, setHow] = useState<HowToCheck>({
    efforts: last ? checks.filter((c) => c.run === last.run).map((c) => c.effort) : [""],
    rounds: last?.plan ?? AUTO_ROUNDS,
    parallel: 3,
    api: false,
  });
  /** Null while those picked from the start stand. */
  const [picks, setPicks] = useState<readonly string[] | null>(null);
  const [reference, setReference] = useState(checks.find((c) => c.reference)?.reference ?? "");

  const detector = detectors.find((d) => d.id === by);
  const compares = detector?.needsReference ?? false;
  const noLibrary = detector?.libraryAt === null;
  const offered = useMemo(
    () => models.filter((m) => (noLibrary || m.known[by]) && (!compares || Object.keys(m.asked).length > 1)),
    [models, by, noLibrary, compares],
  );
  const chosen = offered.find((m) => m.model === model) ?? offered[0];
  const levels = chosen?.efforts ?? [];
  const efforts = how.efforts.filter((x, i, all) => all.indexOf(x) === i && (!x || levels.includes(x)));
  if (!efforts.length) efforts.push("");
  const client = detector?.clients && chosen ? clients.find((c) => c.id === clientOf(chosen.model)) : undefined;

  const having = chosen ? accounts.filter((a) => chosen.asked[a.pin]).sort((a, b) => rank(b) - rank(a)) : [];
  const trusted = compares ? having.find((a) => a.pin === reference) : undefined;
  const each = detector?.requests ?? 0;
  const preset = having
    .filter((a) => a.on && (a.served || a.signedIn) && a !== trusted)
    .slice(0, each > MANY_REQUESTS ? 1 : undefined);
  const asking = picks ? having.filter((a) => picks.includes(a.pin) && a !== trusted) : preset;
  const locked = running || busy === "start" || busy === "more";
  const latest = (pin: string, effort: string) =>
    checks.find((c) => c.detector === by && c.model === chosen?.model && c.account === pin && c.effort === effort);

  const fewest = each * asking.length * efforts.length * (how.rounds || 1) + (trusted ? each * efforts.length : 0);
  const requests =
    how.rounds === AUTO_ROUNDS && fewest ? `${fmtCount(fewest)}–${fmtCount(fewest * AUTO_MOST)}` : fmtCount(fewest);
  const start = () =>
    void run("start", {
      checkBy: by,
      checkModel: chosen?.model ?? "",
      checkAccount: asking.map((a) => a.pin).join("\n"),
      checkEfforts: efforts.map((x) => x || "default").join(","),
      checkRounds: String(how.rounds),
      checkParallel: String(how.parallel),
      ...(how.api ? { checkVia: "api" } : {}),
      ...(trusted ? { checkRef: trusted.pin } : {}),
    });
  let go = t("Check");
  if (busy === "start") go = noLibrary ? t("Downloading…") : t("Starting…");

  return (
    <>
      <Card className="ck">
        <div className="ck-top">
          {chosen && (
            <CheckModels
              models={offered}
              current={chosen.model}
              toneOf={(m) => {
                const c = checks.find((x) => x.detector === by && x.model === m);
                return c ? outcomeOf(c).tone : "";
              }}
              onPick={(m) => {
                setModel(m);
                setPicks(null);
              }}
            />
          )}
          <SegGroup
            items={detectors.map((d) => [d.id, t(d.name), undefined, t(EXPLAINED[d.id] ?? "")])}
            current={by}
            label={t("Detector")}
            onSelect={(id) => {
              setBy(id);
              setPicks(null);
            }}
          />
        </div>
        {!chosen && <p className="ck-note">{t("No model to check.")}</p>}
        {chosen && (
          <>
            <div className="ck-tiles">
              {having.flatMap((a) =>
                efforts.map((effort) => {
                  const c = latest(a.pin, effort);
                  const fits = c?.reading?.verdict === "match" ? c.reading.candidates[0]?.model : undefined;
                  return (
                    <CheckTile
                      key={`${chosen.model}|${a.pin}|${effort}`}
                      account={a}
                      check={c}
                      effort={efforts.length > 1 || effort ? effort : undefined}
                      habits={habits[fits ?? chosen.known[by] ?? ""]}
                      picked={asking.includes(a)}
                      trusted={a === trusted}
                      locked={locked}
                      onPick={(on) => {
                        const now = asking.map((x) => x.pin);
                        setPicks(on ? [...now, a.pin] : now.filter((pin) => pin !== a.pin));
                      }}
                      onTrust={compares ? () => setReference(a === trusted ? "" : a.pin) : undefined}
                      onMore={() => c && void run("more", { checkId: c.id })}
                    />
                  );
                }),
              )}
            </div>
            <div className="ck-bar">
              <CheckSettings
                how={{ ...how, efforts }}
                levels={levels}
                client={client}
                locked={locked}
                onChange={(patch) => setHow({ ...how, ...patch })}
                onClient={(id, bin) => void run("client", { checkClient: id, checkPath: bin })}
              />
              <div className="ck-go">
                {running ? (
                  <button type="button" className="cfg-btn-sec" onClick={() => void run("stop")}>
                    {t("Stop")}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="cfg-btn-pri"
                    disabled={!asking.length || (compares && !trusted) || busy !== ""}
                    onClick={start}
                  >
                    {go}
                  </button>
                )}
                {!running && <span className="ck-note">{t("{n} requests", { n: requests })}</span>}
              </div>
            </div>
          </>
        )}
      </Card>
      <PastChecks checks={checks.filter((c) => c.state === "done" || c.state === "failed")} answer={answer} />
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
