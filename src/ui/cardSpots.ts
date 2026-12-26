// The parts of a report card's picture that answer to a pointer: a bar tells its day, an achievement becomes the title.
// They lie over the canvas on the page alone, so a picture that leaves the page has none of it.
import type { AchievementId } from "./achievements";

export type SpotAct = { to: "line" } | { to: "wall" } | { to: "title"; id: AchievementId };

export interface Spot {
  /** Whether a point is on it. All sizes are the picture's own pixels. */
  hit(x: number, y: number): boolean;
  /** Its outline as an SVG path. */
  shape: string;
  /** What its note points at. */
  x: number;
  top: number;
  bottom: number;
  title?: string;
  text?: string;
  /** What a click does. */
  hint?: string;
  act?: SpotAct;
  /** 0–1: how much it stands for, which is how high it sounds. */
  level?: number;
}

type Box = readonly [x: number, y: number, w: number, h: number];

const inBox =
  ([x, y, w, h]: Box) =>
  (px: number, py: number): boolean =>
    px >= x && px <= x + w && py >= y && py <= y + h;

function outline([x, y, w, h]: Box, radius: number): string {
  const r = Math.min(radius, w / 2, h / 2);
  const turn = (dx: number, dy: number) => `a${r} ${r} 0 0 1 ${dx} ${dy}`;
  return `M${x + r} ${y}h${w - 2 * r}${turn(r, r)}v${h - 2 * r}${turn(-r, r)}h${2 * r - w}${turn(-r, -r)}v${2 * r - h}${turn(r, -r)}Z`;
}

type Said = Pick<Spot, "title" | "text" | "hint" | "act" | "level">;

/** A box with round corners. `reach`: a larger box that answers for it, as for a bar too low or thin to point at. */
export const boxSpot = (box: Box, radius: number, said: Said, reach: Box = box): Spot => ({
  ...said,
  hit: inBox(reach),
  shape: outline(box, radius),
  x: box[0] + box[2] / 2,
  top: box[1],
  bottom: box[1] + box[3],
});

/** A part of a ring from `inner` to `outer` around a centre, between two angles in radians. */
export function ringPart(cx: number, cy: number, inner: number, outer: number, from: number, to: number): string {
  const at = (r: number, a: number) => `${cx + r * Math.cos(a)} ${cy + r * Math.sin(a)}`;
  return `M${at(outer, from)}A${outer} ${outer} 0 0 1 ${at(outer, to)}L${at(inner, to)}A${inner} ${inner} 0 0 0 ${at(inner, from)}Z`;
}

/** Hour `h` of a clock of 24 hours with midnight at the top; it answers as far out as `reach`. */
export function hourSpot(
  cx: number,
  cy: number,
  inner: number,
  reach: number,
  h: number,
  shape: string,
  said: Said,
): Spot {
  const middle = ((h + 0.5) / 24) * 2 * Math.PI - Math.PI / 2;
  return {
    ...said,
    hit: (x, y) => {
      const far = Math.hypot(x - cx, y - cy);
      const turned = (Math.atan2(x - cx, cy - y) / (2 * Math.PI) + 1) % 1;
      return far >= inner && far <= reach && Math.floor(turned * 24) === h;
    },
    shape,
    x: cx + Math.cos(middle) * reach * 0.8,
    top: cy + Math.sin(middle) * reach * 0.8 - 40,
    bottom: cy + Math.sin(middle) * reach * 0.8 + 40,
  };
}
