// Pausing an account whose answers do not fit, confirmed on the card its change has in the chat.
import type { AccountToCheck, Check, ChecksAnswer } from "../../shared/fingerprint";
import { t } from "../../shared/i18n";
import { ActionCard } from "../components/ActionCard";

export interface Pause {
  busy: boolean;
  onAsk: (check: Check) => void;
  onConfirm: (actionId: string) => void;
  onCancel: () => void;
}

const nothing = () => {};

export function CheckPause({
  check,
  account,
  answer,
  locked,
  pause,
}: {
  check: Check;
  account: AccountToCheck;
  answer: ChecksAnswer;
  locked: boolean;
  pause: Pause;
}) {
  const { pausing, canPause } = answer;
  if (pausing?.checkId === check.id)
    return (
      <div className="ck-pause">
        <ActionCard
          item={pausing.item}
          running={false}
          busy={pause.busy}
          disabled={locked}
          onConfirm={() => pause.onConfirm(pausing.item.actionId)}
          onCancel={pause.onCancel}
          onUndo={nothing}
          onCopyKey={nothing}
          loadTraffic={async () => null}
          onReview={nothing}
          onCheck={nothing}
        />
      </div>
    );
  if (!canPause || !account.subscription || !account.on || check.reading?.verdict !== "differs") return null;
  return (
    <div className="ck-pause">
      <button type="button" className="cfg-btn-sec" disabled={locked || pause.busy} onClick={() => pause.onAsk(check)}>
        {t("Pause this account")}
      </button>
    </div>
  );
}
