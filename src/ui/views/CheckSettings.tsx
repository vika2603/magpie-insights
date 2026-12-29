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

function ClientPath({ client, onSave }: { client: ClientInfo; onSave: (bin: string) => void }) {
  const [bin, setBin] = useState(client.bin);
  return (
    <div className="ck-path">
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
  client,
  locked,
  onChange,
  onClient,
}: {
  how: HowToCheck;
  /** The efforts the model takes. */
  levels: readonly string[];
  /** The agent the model is made for; absent where only the interface can ask. */
  client?: ClientInfo;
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
  const name = client ? CLIENT_NAMES[client.id] : "";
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
      {client && (
        <div className="ck-set">
          <span>{t("Through")}</span>
          <SegGroup
            items={[
              ["client", name],
              ["api", t("Interface")],
            ]}
            current={how.api || !client.bin ? "api" : "client"}
            label={t("Through")}
            onSelect={(x) => {
              if (x === "api" || client.bin) onChange({ api: x === "api" });
            }}
          />
          <button
            type="button"
            className={client.bin ? "ck-find" : "ck-find missing"}
            aria-haspopup="dialog"
            aria-label={t("Path of {name}", { name })}
            title={client.bin || undefined}
            onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
          >
            {client.bin ? <SettingsIcon /> : t("{name} not found · Set up", { name })}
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
      {anchor && client && (
        <MenuPop
          anchor={anchor}
          label={t("Path of {name}", { name })}
          role="dialog"
          width={380}
          onClose={() => setAnchor(null)}
        >
          <ClientPath
            client={client}
            onSave={(bin) => {
              onClient(client.id, bin);
              setAnchor(null);
            }}
          />
        </MenuPop>
      )}
    </fieldset>
  );
}
