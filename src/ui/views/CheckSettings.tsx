// How the accounts are checked: at which reasoning efforts, how often, through what, and how many at once.
import { useState } from "react";
import { AUTO_ROUNDS, CLIENT_NAMES, type ClientId, type ClientInfo } from "../../shared/fingerprint";
import { t } from "../../shared/i18n";
import { SegGroup } from "../components/Controls";
import { SettingsIcon } from "../components/Icons";
import { MenuPop } from "../components/Menu";
import { imeKey } from "../components/Primitives";
import { effortName } from "./CheckTile";

export interface HowToCheck {
  efforts: readonly string[];
  rounds: number;
  parallel: number;
  api: boolean;
}

const ROUNDS = [AUTO_ROUNDS, 1, 3, 5, 10];
const PARALLEL = [1, 3, 6];

function ClientPath({ client, named, onSave }: { client: ClientInfo; named: boolean; onSave: (bin: string) => void }) {
  const [bin, setBin] = useState(client.bin);
  return (
    <div className="ck-path">
      {named && <span>{CLIENT_NAMES[client.id]}</span>}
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

export function CheckSettings({
  how,
  levels,
  clients,
  locked,
  onChange,
  onClient,
}: {
  how: HowToCheck;
  /** The efforts the models take. */
  levels: readonly string[];
  /** The agents the models are made for; none where only the interface can ask. */
  clients: readonly ClientInfo[];
  locked: boolean;
  onChange: (patch: Partial<HowToCheck>) => void;
  onClient: (id: ClientId, bin: string) => void;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const toggle = (effort: string) => {
    const next = how.efforts.includes(effort)
      ? how.efforts.filter((x) => x !== effort)
      : ["", ...levels].filter((x) => x === effort || how.efforts.includes(x));
    if (next.length) onChange({ efforts: next });
  };
  const name = clients.map((c) => CLIENT_NAMES[c.id]).join(" / ");
  const found = clients.some((c) => c.bin);
  const missing = clients.find((c) => !c.bin);
  return (
    <fieldset className="ck-how" disabled={locked}>
      {levels.length > 0 && (
        <div className="ck-set" role="group" aria-label={t("Reasoning effort")}>
          <span>{t("Effort")}</span>
          <div className="ck-efforts">
            {["", ...levels].map((x) => (
              <button key={x} type="button" aria-pressed={how.efforts.includes(x)} onClick={() => toggle(x)}>
                {effortName(x)}
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="ck-set">
        <span>{t("Rounds")}</span>
        <SegGroup
          items={ROUNDS.map((n) => [String(n), n === AUTO_ROUNDS ? t("Auto") : String(n)])}
          current={String(how.rounds)}
          label={t("Rounds")}
          onSelect={(n) => onChange({ rounds: Number(n) })}
        />
      </div>
      {clients.length > 0 && (
        <div className="ck-set">
          <span>{t("Through")}</span>
          <SegGroup
            items={[
              ["client", name],
              ["api", t("Interface")],
            ]}
            current={how.api || !found ? "api" : "client"}
            label={t("Through")}
            onSelect={(x) => {
              if (x === "api" || found) onChange({ api: x === "api" });
            }}
          />
          <button
            type="button"
            className={missing ? "ck-find missing" : "ck-find"}
            aria-haspopup="dialog"
            aria-label={t("Path of {name}", { name })}
            title={
              clients
                .map((c) => c.bin)
                .filter(Boolean)
                .join("\n") || undefined
            }
            onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
          >
            {missing ? t("{name} not found · Set up", { name: CLIENT_NAMES[missing.id] }) : <SettingsIcon />}
          </button>
        </div>
      )}
      <div className="ck-set">
        <span>{t("At once")}</span>
        <SegGroup
          items={PARALLEL.map((n) => [String(n), String(n)])}
          current={String(how.parallel)}
          label={t("At once")}
          onSelect={(n) => onChange({ parallel: Number(n) })}
        />
      </div>
      {anchor && (
        <MenuPop
          anchor={anchor}
          label={t("Path of {name}", { name })}
          role="dialog"
          width={380}
          onClose={() => setAnchor(null)}
        >
          {clients.map((c) => (
            <ClientPath
              key={c.id}
              client={c}
              named={clients.length > 1}
              onSave={(bin) => {
                onClient(c.id, bin);
                setAnchor(null);
              }}
            />
          ))}
        </MenuPop>
      )}
    </fieldset>
  );
}
