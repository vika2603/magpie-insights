// The accounts to check, for all the models picked.
import type { AccountToCheck } from "../../shared/fingerprint";
import { t } from "../../shared/i18n";
import { accountLabel, accountTip } from "../accountNames";

export function CheckAccounts({
  accounts,
  chosen,
  toneOf,
  onChange,
}: {
  accounts: readonly AccountToCheck[];
  /** By pin; none stands for all. */
  chosen: readonly string[];
  toneOf: (pin: string) => string;
  onChange: (pins: string[]) => void;
}) {
  const several = new Set(accounts.map((a) => a.provider)).size > 1;
  return (
    <div className="ck-accounts" role="group" aria-label={t("Account")}>
      <button
        type="button"
        className={`ck-chip${chosen.length ? "" : " on"}`}
        aria-pressed={!chosen.length}
        onClick={() => onChange([])}
      >
        {t("All accounts")}
      </button>
      {accounts.map((a) => {
        const on = chosen.includes(a.pin);
        const tone = toneOf(a.pin);
        const name = accountLabel(a.account, a.name, true);
        return (
          <button
            key={a.pin}
            type="button"
            className={`ck-chip${on ? " on" : ""}${a.on ? "" : " off"}`}
            aria-pressed={on}
            title={`${a.provider} · ${accountTip(a.account, a.name, true)}`}
            onClick={() => onChange(on ? chosen.filter((pin) => pin !== a.pin) : [...chosen, a.pin])}
          >
            {tone && <i className={`ck-dot ${tone}`} aria-hidden="true" />}
            <span>{several ? `${a.provider} · ${name}` : name}</span>
          </button>
        );
      })}
    </div>
  );
}
