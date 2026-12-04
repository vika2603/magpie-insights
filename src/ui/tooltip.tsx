// The hover tooltip has its own store, so a mousemove over a chart re-renders only the tooltip,
// not the page and its views.
import type React from "react";
import { useSyncExternalStore } from "react";
import { TooltipLayer, type TooltipState } from "./components/Primitives";

let tip: TooltipState | null = null;
const listeners = new Set<() => void>();

function setTip(next: TooltipState | null): void {
  if (next === tip) return;
  tip = next;
  for (const fn of listeners) fn();
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

export const showTip = (content: React.ReactNode, e: React.MouseEvent): void =>
  setTip({ x: e.clientX, y: e.clientY, content });

export const hideTip = (): void => setTip(null);

export function TooltipHost() {
  const current = useSyncExternalStore(subscribe, () => tip);
  return <TooltipLayer tip={current} />;
}
