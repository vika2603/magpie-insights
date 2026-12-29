// What a check came to: the models it is most like, its numbers beside those of the model it is held against, its rounds.
import { type Check, type ChecksAnswer, HABIT_BINS, HABIT_STEP } from "../../shared/fingerprint";
import { t } from "../../shared/i18n";
import { deviations } from "../checkLines";
import { fmtCompact, fmtPct } from "../format";
import { firstOf } from "./CheckTile";

const HEIGHT = 72;
const WIDTH = 8;
/** The least that the height stands for, of times as often as even either way. */
const LEAST = 0.2;

function Spread({ habits, reference }: { habits: readonly number[]; reference?: readonly number[] }) {
  const lines = [deviations(habits), ...(reference ? [deviations(reference)] : [])];
  const full = 1.1 * Math.max(LEAST, ...lines.flat().map(Math.abs));
  const [own, like] = lines.map((values) =>
    values.map((d, i) => `${(i + 0.5) * WIDTH} ${(0.5 - d / full / 2) * HEIGHT}`).join("L"),
  );
  const wide = HABIT_BINS * WIDTH;
  return (
    <div className="ck-spread">
      <svg viewBox={`0 0 ${wide} ${HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
        <path className="under" d={`M${WIDTH / 2} ${HEIGHT}L${own}L${wide - WIDTH / 2} ${HEIGHT}Z`} />
        {like && <path d={`M${like}`} />}
        <path className="own" d={`M${own}`} />
        {habits.map((n, i) => (
          <rect key={i} x={i * WIDTH} width={WIDTH} height={HEIGHT}>
            <title>{`${i * HABIT_STEP + 1}–${(i + 1) * HABIT_STEP}: ${n}`}</title>
          </rect>
        ))}
      </svg>
      <div className="ck-axis">
        <span>1</span>
        <span>{HABIT_BINS * HABIT_STEP}</span>
      </div>
    </div>
  );
}

export function CheckDetails({ check: c, answer }: { check: Check; answer: ChecksAnswer }) {
  const known = answer.models.find((m) => m.model === c.model)?.known[c.detector] ?? "";
  const like = c.reading?.verdict === "match" ? (c.reading.candidates[0]?.model ?? known) : known;
  /** The rounds, those without a result that say the same as one. */
  const told: { text: string; tone: string; n: number }[] = [];
  for (const r of c.rounds) {
    const text = r.error || firstOf(r.reading) || t("Stopped");
    const same = r.reading ? undefined : told.find((x) => x.text === text);
    if (same) same.n += 1;
    else told.push({ text, tone: r.reading?.verdict ?? r.state, n: 1 });
  }
  const tokens = c.rounds.reduce((n, r) => n + r.tokens, 0);
  const { others = {}, tiers = {}, elsewhere = 0 } = c.recorded ?? {};
  return (
    <div className="ck-details">
      {c.reading && (
        <div>
          {c.reading.candidates.map((x) => (
            <span key={x.model} className="ck-candidate">
              <span className="ck-name">
                {x.name}
                {x.close && <span className="ck-close">{t("Similar")}</span>}
              </span>
              <span className="n">{fmtPct(x.confidence, 0)}</span>
              <i aria-hidden="true">
                <b style={{ width: `${(x.confidence ?? 0) * 100}%` }} />
              </i>
            </span>
          ))}
        </div>
      )}
      {c.habits && (
        <div>
          <div className="ck-legend">
            <span className="own">{t("This account")}</span>
            {answer.habits[like] && <span className="ref">{like}</span>}
          </div>
          <Spread habits={c.habits} reference={answer.habits[like]} />
        </div>
      )}
      <ol className="ck-each">
        {told.map((r, i) => (
          <li key={i}>
            <i className={`ck-dot ${r.tone}`} />
            <span title={r.text}>{r.n > 1 ? `${r.text} ×${r.n}` : r.text}</span>
          </li>
        ))}
        {Object.entries(others).map(([model, n]) => (
          <li key={model} className="ck-error">
            {`${t("Upstream names {model}", { model })} · ${n}/${c.recorded?.requests}`}
          </li>
        ))}
        {elsewhere > 0 && (
          <li className="ck-error">{t("{n} {n:request|requests} went to another account", { n: elsewhere })}</li>
        )}
        {c.fast && Object.keys(tiers).length > 0 && (
          <li className="ck-note">{t("Speed served: {tier}", { tier: Object.keys(tiers).join(", ") })}</li>
        )}
        {tokens > 0 && <li className="ck-note">{t("{n} tokens", { n: fmtCompact(tokens) })}</li>}
      </ol>
    </div>
  );
}
