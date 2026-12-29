// The numbers an account named, as rays around its score; those of the model it is held against point inward.
import type React from "react";
import { HABIT_BINS } from "../../shared/fingerprint";

const RADIUS = 40;
const OUT = 24;
const IN = 11;
/** Times as often as even that a full ray stands for. */
const FULL = 2.2;
const ROUND_NUMBERS = 900;

const turn = (i: number): number => 180 + (i * 360) / HABIT_BINS;

export function CheckDial({
  habits,
  reference,
  tone,
  children,
}: {
  habits?: readonly number[];
  reference?: readonly number[];
  tone: string;
  children: React.ReactNode;
}) {
  const named = habits?.reduce((sum, n) => sum + n, 0) ?? 0;
  const even = Math.max(named, ROUND_NUMBERS) / HABIT_BINS;
  const waits = tone === "running" && !named;
  return (
    <span className={`ck-dial ${tone}${waits ? " waits" : ""}`}>
      <svg viewBox="-66 -66 132 132" aria-hidden="true">
        <circle r={RADIUS - 2} />
        {Array.from({ length: HABIT_BINS }, (_, i) => (
          <g key={i} transform={`rotate(${turn(i)})`}>
            {reference && (
              <rect
                className="ref"
                x="-0.8"
                y={RADIUS - 5 - IN}
                width="1.6"
                height={IN}
                style={{ transform: `scaleY(${Math.min(1, (reference[i] ?? 0) / FULL)})` }}
              />
            )}
            <rect
              className="own"
              x="-1.1"
              y={RADIUS}
              width="2.2"
              height={OUT}
              rx="1.1"
              style={{
                transform: `scaleY(${Math.min(1, (habits?.[i] ?? 0) / even / FULL)})`,
                ...(waits ? { animationDelay: `${(i / HABIT_BINS) * 3.6 - 3.6}s` } : {}),
              }}
            />
          </g>
        ))}
      </svg>
      <span className="ck-score">{children}</span>
    </span>
  );
}
