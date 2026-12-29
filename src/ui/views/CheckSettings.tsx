// How the accounts are checked; what is seldom changed is behind a button.
import { useState } from "react";
import {
  type AccountToCheck,
  AUTO_ROUNDS,
  CLIENT_NAMES,
  type ClientId,
  type ClientInfo,
  type DetectorInfo,
  PARALLEL,
} from "../../shared/fingerprint";
import { msg, t } from "../../shared/i18n";
import { accountLabel } from "../accountNames";
import { SegGroup } from "../components/Controls";
import { SettingsIcon } from "../components/Icons";
import { MenuPop } from "../components/Menu";
import { imeKey } from "../components/Primitives";
import { effortName } from "./CheckTile";

export interface HowToCheck {
  efforts: readonly string[];
  /** Whether in fast mode, or both ways. */
  speeds: readonly boolean[];
  rounds: number;
  parallel: number;
  api: boolean;
}

const ROUNDS = [AUTO_ROUNDS, 1, 3, 5, 10];

const EXPLAINED: Record<string, string> = {
  dubias: msg("Compares with a library of known models"),
  "one-word": msg("Compares with an account you trust"),
};

function ClientPath({ client, onSave }: { client: ClientInfo; onSave: (bin: string) => void }) {
  const [bin, setBin] = useState(client.bin);
  return (
    <div className="ck-path">
      <span>{CLIENT_NAMES[client.id]}</span>
      <input
        type="text"
        className="cfg-input"
        value={bin}
        placeholder={`/path/to/${client.id}`}
        aria-label={t("Path of {name}", { name: CLIENT_NAMES[client.id] })}
        spellCheck={false}
        onChange={(e) => setBin(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !imeKey(e.nativeEvent)) onSave(bin);
        }}
      />
      <button type="button" className="cfg-btn-pri" onClick={() => onSave(bin)}>
        {t("Save")}
      </button>
    </div>
  );
}

/** How hard and how fast the models are to answer. */
export function CheckWays({
  how,
  levels,
  fast,
  locked,
  onChange,
}: {
  how: HowToCheck;
  /** The efforts the models take. */
  levels: readonly string[];
  /** Whether any has a fast mode. */
  fast: boolean;
  locked: boolean;
  onChange: (patch: Partial<HowToCheck>) => void;
}) {
  const toggle = (effort: string) => {
    const next = how.efforts.includes(effort)
      ? how.efforts.filter((x) => x !== effort)
      : ["", ...levels].filter((x) => x === effort || how.efforts.includes(x));
    if (next.length) onChange({ efforts: next });
  };
  const chip = (key: string, name: string, on: boolean, onClick: () => void) => (
    <button key={key} type="button" className={on ? "ck-chip on" : "ck-chip"} aria-pressed={on} onClick={onClick}>
      {name}
    </button>
  );
  return (
    <fieldset className="ck-how" disabled={locked}>
      {levels.length > 0 && (
        <div className="ck-efforts" role="group" aria-label={t("Reasoning effort")}>
          {["", ...levels].map((x) => chip(x, effortName(x), how.efforts.includes(x), () => toggle(x)))}
        </div>
      )}
      {fast && (
        <div className="ck-set" role="group" aria-label={t("Speed")}>
          <span>{t("Speed")}</span>
          <div className="ck-efforts">
            {[false, true].map((x) =>
              chip(String(x), x ? t("Fast") : t("Default"), how.speeds.includes(x), () => {
                const next = [false, true].filter((y) => (y === x) !== how.speeds.includes(y));
                if (next.length) onChange({ speeds: next });
              }),
            )}
          </div>
        </div>
      )}
    </fieldset>
  );
}

/** The account to compare with, for a detector without a library. */
export function CheckReference({
  accounts,
  reference,
  locked,
  onReference,
}: {
  accounts: readonly AccountToCheck[];
  reference: string;
  locked: boolean;
  onReference: (pin: string) => void;
}) {
  return (
    <select
      className="ck-ref"
      aria-label={t("Compared with")}
      value={reference}
      disabled={locked}
      onChange={(e) => onReference(e.target.value)}
    >
      <option value="">{t("Pick an account")}</option>
      {accounts.map((a) => (
        <option key={a.pin} value={a.pin}>
          {`${a.provider} · ${accountLabel(a.account, a.name, true)}`}
        </option>
      ))}
    </select>
  );
}

export function CheckSettings({
  how,
  several,
  clients,
  detectors,
  detector,
  locked,
  onChange,
  onClient,
  onDetector,
}: {
  how: HowToCheck;
  /** Whether more than one check is to run. */
  several: boolean;
  /** The agents the models are made for; none where only the interface can ask. */
  clients: readonly ClientInfo[];
  detectors: readonly DetectorInfo[];
  detector: string;
  locked: boolean;
  onChange: (patch: Partial<HowToCheck>) => void;
  onClient: (id: ClientId, bin: string) => void;
  onDetector: (id: string) => void;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const found = clients.some((c) => c.bin);
  const missing = clients.find((c) => !c.bin);
  const now = [
    how.rounds === AUTO_ROUNDS ? t("Auto rounds") : t("{n} rounds", { n: how.rounds }),
    several && t("{n} at once", { n: how.parallel }),
    t(detectors.find((d) => d.id === detector)?.name ?? ""),
    how.api && clients.length > 0 && t("Interface"),
  ];
  const paths = clients.map((c) => (
    <ClientPath
      key={c.id}
      client={c}
      onSave={(bin) => {
        onClient(c.id, bin);
        setAnchor(null);
      }}
    />
  ));
  return (
    <>
      <button
        type="button"
        className={missing ? "cfg-btn-sec ck-find missing" : "cfg-btn-sec ck-find"}
        aria-haspopup="dialog"
        aria-expanded={anchor !== null}
        title={t("More settings")}
        disabled={locked}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      >
        <SettingsIcon />
        <span>
          {missing
            ? t("{name} not found · Set up", { name: CLIENT_NAMES[missing.id] })
            : now.filter(Boolean).join(" · ")}
        </span>
      </button>
      {anchor && (
        <MenuPop anchor={anchor} label={t("More settings")} role="dialog" width={400} onClose={() => setAnchor(null)}>
          <div className="ck-extra">
            {missing && paths}
            <div className="ck-set">
              <span>{t("Detector")}</span>
              <SegGroup
                items={detectors.map((d) => [d.id, t(d.name)])}
                current={detector}
                label={t("Detector")}
                onSelect={onDetector}
              />
            </div>
            <p className="ck-note">{t(EXPLAINED[detector] ?? "")}</p>
            <div className="ck-set">
              <span>{t("Rounds")}</span>
              <SegGroup
                items={ROUNDS.map((n) => [String(n), n === AUTO_ROUNDS ? t("Auto") : String(n)])}
                current={String(how.rounds)}
                label={t("Rounds")}
                onSelect={(n) => onChange({ rounds: Number(n) })}
              />
            </div>
            {several && (
              <div className="ck-set">
                <span>{t("At once")}</span>
                <SegGroup
                  items={PARALLEL.map((n) => [String(n), String(n)])}
                  current={String(how.parallel)}
                  label={t("At once")}
                  onSelect={(n) => onChange({ parallel: Number(n) })}
                />
              </div>
            )}
            {clients.length > 0 && (
              <div className="ck-set">
                <span>{t("Through")}</span>
                <SegGroup
                  items={[
                    ["client", clients.map((c) => CLIENT_NAMES[c.id]).join(" / ")],
                    ["api", t("Interface")],
                  ]}
                  current={how.api || !found ? "api" : "client"}
                  label={t("Through")}
                  onSelect={(x) => {
                    if (x === "api" || found) onChange({ api: x === "api" });
                  }}
                />
              </div>
            )}
            {!missing && paths}
          </div>
        </MenuPop>
      )}
    </>
  );
}
