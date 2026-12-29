// The numbers a model is naming, as a line that runs on with each; a heartbeat until the first.
import { useRef } from "react";
import { HABIT_BINS, HABIT_STEP } from "../../shared/fingerprint";
import { useCanvas } from "../checkLines";

const MOST = HABIT_BINS * HABIT_STEP;
const SHOWN = 24;
/** Numbers a second the line catches up by, of those it is behind. */
const CATCH_UP = 3.2;

const BEAT_PX = 96;
const BEATS_A_SECOND = 0.9;
/** Height, place in the beat and width of each wave of a heartbeat. */
const WAVES = [
  [0.14, 0.2, 0.03],
  [-0.16, 0.355, 0.012],
  [1, 0.4, 0.015],
  [-0.34, 0.445, 0.014],
  [0.24, 0.64, 0.045],
];

const beat = (at: number): number => {
  const p = at - Math.floor(at);
  return WAVES.reduce((sum, [high, place, wide]) => sum + high * Math.exp(-((p - place) ** 2) / (2 * wide ** 2)), 0);
};

const numbersIn = (said: string): number[] =>
  // The first may be cut at its start, and the last is still being written.
  (said.match(/\d+/g) ?? []).slice(1, /\d$/.test(said) ? -1 : undefined).map(Number);

/** How many numbers `next` has more than `last`, both the ends of one row. */
function grown(last: readonly number[], next: readonly number[]): number {
  for (let k = 0; k < next.length; k++) {
    const same = next.length - k;
    const from = last.length - same;
    if (from >= -k && next.slice(Math.max(0, -from), same).every((n, i) => n === last[Math.max(0, from) + i])) return k;
  }
  return next.length;
}

export function NumberLine({ said }: { said: string }) {
  const numbers = numbersIn(said);
  const now = useRef({ numbers, behind: 0, time: 0 });
  const s = now.current;
  if (numbers.join() !== s.numbers.join()) {
    s.behind = Math.min(SHOWN, s.behind + grown(s.numbers, numbers));
    s.numbers = numbers;
  }
  const { ref } = useCanvas((g, w, h, dt) => {
    s.time += dt;
    s.behind = dt ? s.behind * Math.exp(-dt * CATCH_UP) : 0;
    const step = w / (SHOWN - 2);
    const y = (n: number) => h - 4 - (Math.min(MOST, n) / MOST) * (h - 8);
    const points = s.numbers.map((n, i) => [w - 5 - (s.numbers.length - 1 - i - s.behind) * step, y(n)]);
    if (points.length < 2) {
      points.length = 0;
      for (let x = 0; x <= w - 5; x += 1.5)
        points.push([x, h * 0.68 - h * 0.56 * beat(x / BEAT_PX + s.time * BEATS_A_SECOND)]);
    }
    g.strokeStyle = getComputedStyle(g.canvas).color;
    g.fillStyle = g.strokeStyle;
    g.lineWidth = 1.8;
    g.lineJoin = "round";
    g.beginPath();
    g.moveTo(points[0][0], points[0][1]);
    for (let i = 1; i < points.length; i++) {
      const [px, py] = points[i - 1];
      const [x, yy] = points[i];
      const mid = (px + x) / 2;
      g.bezierCurveTo(mid, py, mid, yy, x, yy);
    }
    g.stroke();
    const end = points.filter(([x]) => x <= w - 4).at(-1) ?? points[0];
    g.beginPath();
    g.arc(end[0], end[1], 3 + 0.8 * Math.sin(6 * s.time), 0, 2 * Math.PI);
    g.fill();
    return true;
  });
  return (
    <span className="ck-heard" data-n={numbers.length} aria-hidden="true">
      <canvas ref={ref} />
    </span>
  );
}
