// An account's numbers as the ridges of a fingerprint: the innermost line is the model it is held against, the outermost
// the account, those between go from one to the other.
import type React from "react";
import { useMemo, useRef } from "react";
import { HABIT_BINS } from "../../shared/fingerprint";
import { deviations, useCanvas } from "../checkLines";

const LINES = 9;
const FEWER_LINES = 6;
/** Pixels; a smaller dial has fewer lines. */
const SMALL = 110;
const STEPS = 2 * HABIT_BINS;
/** Of half the canvas. */
const INNER = 0.4;
const OUTER = 0.86;
const HEIGHT = 0.3;
const RIPPLE = 0.035;
const TURN = 2 * Math.PI;

const between = (values: readonly number[], at: number): number => {
  const i = Math.floor(at);
  return values[i % HABIT_BINS] * (1 - at + i) + values[(i + 1) % HABIT_BINS] * (at - i);
};

export function CheckDial({
  habits,
  reference,
  tone,
  progress,
  children,
}: {
  habits?: readonly number[];
  reference?: readonly number[];
  tone: string;
  /** Of the requests, 0 to 1. */
  progress: number;
  children: React.ReactNode;
}) {
  const running = tone === "running";
  const like = useMemo(() => deviations(reference), [reference]);
  const own = useMemo(() => (habits ? deviations(habits) : like), [habits, like]);
  const now = useRef({
    own: [...own],
    like: [...like],
    ripple: running ? 1 : 0,
    done: progress,
    time: 0,
    hover: false,
  });

  const { ref, wake } = useCanvas((g, w, h, dt) => {
    const s = now.current;
    const pull = dt ? 1 - Math.exp(-dt * 4) : 1;
    let far = 0;
    const go = (from: number, to: number) => {
      far = Math.max(far, Math.abs(to - from));
      return from + (to - from) * pull;
    };
    for (let i = 0; i < HABIT_BINS; i++) {
      s.own[i] = go(s.own[i], own[i]);
      s.like[i] = go(s.like[i], like[i]);
    }
    const calm = s.hover ? 0.5 : 0;
    s.ripple = go(s.ripple, running ? 1 : calm);
    s.done = go(s.done, progress);
    s.time += dt;

    const half = Math.min(w, h) / 2;
    const { color, outlineColor } = getComputedStyle(g.canvas);
    g.translate(w / 2, h / 2);
    g.lineJoin = "round";
    g.lineCap = "round";
    const lines = w < SMALL ? FEWER_LINES : LINES;
    for (let k = 0; k < lines; k++) {
      const u = k / (lines - 1);
      const path = (share: number) => {
        g.beginPath();
        const last = Math.round(STEPS * share);
        for (let i = 0; i <= last; i++) {
          const angle = (i / STEPS) * TURN;
          const bin = (i / STEPS) * HABIT_BINS;
          const shape = (1 - u) * between(s.like, bin) + u * between(s.own, bin);
          const wave = Math.sin(3 * angle + 1.7 * s.time + 0.55 * k) * Math.cos(2 * angle - 1.1 * s.time);
          const r =
            half *
            (INNER + (OUTER - INNER) * u + HEIGHT * Math.max(-0.45, Math.min(0.45, shape)) + s.ripple * RIPPLE * wave);
          g.lineTo(r * Math.sin(angle), -r * Math.cos(angle));
        }
        g.stroke();
      };
      g.lineWidth = 1.1 + 0.7 * u;
      g.strokeStyle = u < 0.3 ? outlineColor : color;
      const alpha = u < 0.3 ? 0.55 : 0.4 + 0.6 * u;
      g.globalAlpha = running ? 0.3 * alpha : alpha;
      path(1);
      if (running && s.done > 0.01) {
        g.globalAlpha = alpha;
        path(s.done);
      }
    }
    g.globalAlpha = 1;
    return running || s.hover || far > 0.002;
  });

  const hover = (on: boolean) => {
    now.current.hover = on;
    wake();
  };
  return (
    <span className={`ck-dial ${tone}`} onPointerEnter={() => hover(true)} onPointerLeave={() => hover(false)}>
      <span className="ck-ridges" aria-hidden="true">
        <canvas ref={ref} />
      </span>
      <span className="ck-score">{children}</span>
    </span>
  );
}
