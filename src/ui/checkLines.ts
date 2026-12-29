// The numbers of a model check as lines: their spread around a circle or along an axis, and one after another.
import { useEffect, useRef } from "react";
import { HABIT_BINS } from "../shared/fingerprint";

const SPREAD = 1.7;
const REACH = 5;
const KERNEL = Array.from({ length: 2 * REACH + 1 }, (_, i) => Math.exp(-((i - REACH) ** 2) / (2 * SPREAD ** 2)));
const KERNEL_SUM = KERNEL.reduce((a, b) => a + b, 0);

/** How far each bin is from even, softened over its neighbours. */
export function deviations(values: readonly number[] | undefined): number[] {
  const total = values?.reduce((a, b) => a + b, 0) ?? 0;
  if (!values || !total) return Array<number>(HABIT_BINS).fill(0);
  const even = total / HABIT_BINS;
  return values.map(
    (_, i) =>
      KERNEL.reduce((sum, w, k) => sum + w * values[(i + k - REACH + HABIT_BINS) % HABIT_BINS], 0) / KERNEL_SUM / even -
      1,
  );
}

const still = (): boolean => Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);

/**
 * Draws a canvas at its own size, each frame while `draw` says there is more to move; `draw` gets the seconds since the
 * frame before, or 0 where the reader wants no motion.
 */
export function useCanvas(draw: (g: CanvasRenderingContext2D, w: number, h: number, dt: number) => boolean) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const drawRef = useRef(draw);
  drawRef.current = draw;
  const wakeRef = useRef(() => {});
  useEffect(() => {
    const canvas = ref.current;
    const g = canvas?.getContext("2d");
    if (!canvas || !g) return;
    let frame = 0;
    let last = 0;
    const tick = (now: number) => {
      frame = 0;
      const { clientWidth: w, clientHeight: h } = canvas;
      const scale = window.devicePixelRatio || 1;
      if (canvas.width !== Math.round(w * scale) || canvas.height !== Math.round(h * scale)) {
        canvas.width = Math.round(w * scale);
        canvas.height = Math.round(h * scale);
      }
      g.setTransform(scale, 0, 0, scale, 0, 0);
      g.clearRect(0, 0, w, h);
      const quiet = still();
      const more = drawRef.current(g, w, h, quiet ? 0 : Math.min(0.05, last ? (now - last) / 1000 : 0.016));
      last = now;
      if (more && !quiet) frame = requestAnimationFrame(tick);
      else last = 0;
    };
    const wake = () => {
      if (!frame) frame = requestAnimationFrame(tick);
    };
    wakeRef.current = wake;
    const sized = new ResizeObserver(wake);
    sized.observe(canvas);
    // A theme changes the colours the lines are drawn in.
    const themed = new MutationObserver(wake);
    themed.observe(document.documentElement, { attributes: true });
    wake();
    return () => {
      cancelAnimationFrame(frame);
      sized.disconnect();
      themed.disconnect();
    };
  }, []);
  useEffect(() => wakeRef.current());
  return { ref, wake: () => wakeRef.current() };
}
