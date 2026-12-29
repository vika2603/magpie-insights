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
import { CheckAccounts } from "./CheckAccounts";
import { CheckModels } from "./CheckModels";
import { CheckSettings, type HowToCheck } from "./CheckSettings";
import { CheckTile, outcomeOf } from "./CheckTile";
import { PastChecks } from "./PastChecks";

const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
const POLL_MS = 400;
const AUTO_MOST = 5;
/** From this many requests a round, only one account is picked from the start. */
const MANY_REQUESTS = 20;

const EXPLAINED: Record<string, string> = {
  dubias: msg("Compares with a library of known models"),
  "one-word": msg("Compares with an account you trust"),
};

type Act = "start" | "stop" | "download" | "more" | "client";

/** What a chip tells of several checks: the first of these that any has. */
const TONES = ["running", "waiting", "differs", "suspect", "failed", "unusable", "unsure", "none", "match"];

function toneOf(checks: readonly Check[]): string {
  const tones = checks.map((c) => outcomeOf(c).tone);
  return TONES.find((x) => tones.includes(x)) ?? "";
}

function lastOf(checks: readonly Check[], detector: string, model: string): Check[] {
  const own = checks.filter((c) => c.detector === detector && c.model === model);
  return own.filter((c) => c.run === own[0].run);
}

const reached = (a: AccountToCheck): boolean => a.served || a.signedIn === true;
const rank = (a: AccountToCheck): number => (reached(a) ? 2 : 0) + (a.on ? 1 : 0);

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
  const lastRun = checks.filter((c) => c.run === last?.run);
  const [names, setNames] = useState<readonly string[]>([...new Set(lastRun.map((c) => c.model))]);
  const [how, setHow] = useState<HowToCheck>({
    efforts: lastRun.length ? lastRun.map((c) => c.effort) : [""],
    rounds: last?.plan ?? AUTO_ROUNDS,
    parallel: 3,
    api: false,
  });
  /** The accounts checked for every model; none stands for all. */
  const [only, setOnly] = useState<readonly string[]>(() => {
    const ran = [...new Set(lastRun.map((c) => c.account))];
    const asked = models.filter((m) => lastRun.some((c) => c.model === m.model));
    const usual = accounts.filter((a) => a.on && reached(a) && asked.some((m) => m.asked[a.pin]));
    return usual.every((a) => ran.includes(a.pin)) ? [] : ran;
  });
  /** By model; those picked from the start stand for a model that is not here. */
  const [picks, setPicks] = useState<Readonly<Record<string, readonly string[]>>>({});
  /** By model, too: the account it is compared with, and for one that is not here the last one chosen. */
  const [references, setReferences] = useState<Readonly<Record<string, string>>>(() =>
    Object.fromEntries(checks.flatMap((c) => (c.reference ? [[c.model, c.reference]] : [])).reverse()),
  );
  const [all, setAll] = useState(false);

  const detector = detectors.find((d) => d.id === by);
  const compares = detector?.needsReference ?? false;
  const noLibrary = detector?.libraryAt === null;
  const offered = useMemo(
    () => models.filter((m) => (noLibrary || m.known[by]) && (!compares || Object.keys(m.asked).length > 1)),
    [models, by, noLibrary, compares],
  );
  const chosen = names.flatMap((name) => offered.find((m) => m.model === name) ?? []);
  if (!chosen.length) chosen.push(...offered.slice(0, 1));
  const levels = [...new Set(chosen.flatMap((m) => m.efforts))].sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
  const efforts = effortsFor({ efforts: levels }, how.efforts);
  const agents = detector?.clients ? clients.filter((c) => chosen.some((m) => clientOf(m.model) === c.id)) : [];

  const each = detector?.requests ?? 0;
  const latest = (model: string, pin: string, effort: string) =>
    checks.find((c) => c.detector === by && c.model === model && c.account === pin && c.effort === effort);
  const usable = accounts
    .filter((a) => reached(a) && chosen.some((m) => m.asked[a.pin]))
    .sort((a, b) => rank(b) - rank(a));
  const named = only.filter((pin) => usable.some((a) => a.pin === pin));
  const groups = chosen.map((m) => {
    const having = accounts.filter((a) => m.asked[a.pin]).sort((a, b) => rank(b) - rank(a));
    const reference = references[m.model] ?? Object.values(references).at(-1);
    const trusted = compares ? having.find((a) => a.pin === reference) : undefined;
    const preset = having
      .filter((a) => a.on && reached(a) && a !== trusted)
      .slice(0, each > MANY_REQUESTS ? 1 : undefined);
    const picked = picks[m.model];
    const from = picked ?? (named.length ? named : preset.map((a) => a.pin));
    const asking = having.filter((a) => from.includes(a.pin) && a !== trusted);
    const own = effortsFor(m, efforts);
    const seen = having.filter((a) => reached(a) || asking.includes(a) || own.some((x) => latest(m.model, a.pin, x)));
    const mine = compares ? [] : having.filter((a) => named.includes(a.pin));
    const usual = seen.length ? seen : having;
    const rest = mine.length ? [] : having.filter((a) => !usual.includes(a));
    return { ...m, trusted, asking, efforts: own, seen: mine.length ? mine : usual, rest };
  });
  const away = new Set(groups.flatMap((g) => g.rest)).size;
  const ready = groups.filter((g) => g.asking.length > 0 && (!compares || g.trusted));
  const locked = running || busy === "start" || busy === "more";

  const fewest = ready.reduce(
    (n, g) => n + each * g.efforts.length * (g.asking.length * (how.rounds || 1) + (g.trusted ? 1 : 0)),
    0,
  );
  const requests =
    how.rounds === AUTO_ROUNDS && fewest ? `${fmtCount(fewest)}–${fmtCount(fewest * AUTO_MOST)}` : fmtCount(fewest);
  const start = () =>
    void run("start", {
      checkBy: by,
      checkTargets: ready
        .map((g) => [g.model, g.trusted?.pin ?? "", ...g.asking.map((a) => a.pin)].join("\t"))
        .join("\n"),
      checkEfforts: efforts.map((x) => x || "default").join(","),
      checkRounds: String(how.rounds),
      checkParallel: String(how.parallel),
      ...(how.api ? { checkVia: "api" } : {}),
    });
  let go = t("Check");
  if (busy === "start") go = noLibrary ? t("Downloading…") : t("Starting…");

  return (
    <>
      <Card className="ck">
        <div className="ck-top">
          {chosen.length > 0 && (
            <CheckModels
              models={offered}
              chosen={chosen.map((m) => m.model)}
              toneOf={(m) => toneOf(lastOf(checks, by, m))}
              onPick={(name) => {
                const now = chosen.map((m) => m.model);
                const next = now.includes(name) ? now.filter((x) => x !== name) : [...now, name];
                if (next.length) setNames(next);
              }}
            />
          )}
          <SegGroup
            items={detectors.map((d) => [d.id, t(d.name), undefined, t(EXPLAINED[d.id] ?? "")])}
            current={by}
            label={t("Detector")}
            onSelect={(id) => {
              setBy(id);
              setPicks({});
            }}
          />
        </div>
        {!chosen.length && <p className="ck-note">{t("No model to check.")}</p>}
        {chosen.length > 0 && (
          <>
            {usable.length > 1 && (
              <CheckAccounts
                accounts={usable}
                chosen={named}
                toneOf={(pin) => toneOf(groups.flatMap((g) => g.efforts.flatMap((x) => latest(g.model, pin, x) ?? [])))}
                onChange={(pins) => {
                  setOnly(pins);
                  setPicks({});
                }}
              />
            )}
            <div className="ck-tiles">
              {groups.flatMap((g) =>
                [...g.seen, ...(all ? g.rest : [])].flatMap((a) =>
                  g.efforts.map((effort) => {
                    const c = latest(g.model, a.pin, effort);
                    const fits = c?.reading?.verdict === "match" ? c.reading.candidates[0]?.model : undefined;
                    return (
                      <CheckTile
                        key={`${g.model}|${a.pin}|${effort}`}
                        model={groups.length > 1 ? g.model : undefined}
                        account={a}
                        check={c}
                        effort={efforts.length > 1 || effort ? effort : undefined}
                        habits={habits[fits ?? g.known[by] ?? ""]}
                        picked={g.asking.includes(a)}
                        trusted={a === g.trusted}
                        locked={locked}
                        onPick={(on) => {
                          const now = g.asking.map((x) => x.pin);
                          setPicks({
                            ...picks,
                            [g.model]: on ? [...now, a.pin] : now.filter((pin) => pin !== a.pin),
                          });
                        }}
                        onTrust={
                          compares
                            ? () => setReferences({ ...references, [g.model]: a === g.trusted ? "" : a.pin })
                            : undefined
                        }
                        onMore={() => c && void run("more", { checkId: c.id })}
                      />
                    );
                  }),
                ),
              )}
            </div>
            {away > 0 && (
              <button type="button" className="text ck-away" aria-expanded={all} onClick={() => setAll(!all)}>
                {t("{n} unavailable", { n: away })}
              </button>
            )}
            <div className="ck-bar">
              <CheckSettings
                how={{ ...how, efforts }}
                levels={levels}
                clients={agents}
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
                  <button type="button" className="cfg-btn-pri" disabled={!ready.length || busy !== ""} onClick={start}>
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
