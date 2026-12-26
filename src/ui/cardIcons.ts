// The report card's icons, drawn in the accent of its ground rather than as emoji, whose look and colours are each
// system's own. Each is on a grid of 48: a soft body, lines over it, and a few solid spots.
import type { CardIcon } from "../shared/cardIcons";

interface Shape {
  soft: string;
  line: string;
  solid?: string;
}

const GRID = 48;
const dot = (x: number, y: number, r: number): string =>
  `M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0Z`;

function star(x: number, y: number, r: number): string {
  const at = (i: number) => {
    const reach = i % 2 ? r * 0.45 : r;
    const angle = (i * Math.PI) / 5 - Math.PI / 2;
    return `${(x + Math.cos(angle) * reach).toFixed(2)} ${(y + Math.sin(angle) * reach).toFixed(2)}`;
  };
  return `M${Array.from({ length: 10 }, (_, i) => at(i)).join("L")}Z`;
}

/** The edge of a postage stamp, 32 by 32: five notches a side. */
const PERFORATED = `M8 8${["h", "v", "h-", "v-"]
  .map((way) => {
    const notch = { h: "3.8 0", v: "0 3.8", "h-": "-3.8 0", "v-": "0 -3.8" }[way];
    return `${`${way}2.16a1.9 1.9 0 0 0 ${notch}`.repeat(5)}${way}2.2`;
  })
  .join("")}Z`;

/** A shape whose body has its own outline among the lines. */
const outlined = (soft: string, line: string, solid?: string): Shape => ({ soft, line: soft + line, solid });

const SHAPES: Record<CardIcon, Shape> = {
  owl: outlined(
    "M12 6C14 9 18 10 24 10C30 10 34 9 36 6C37 9 36.5 11.5 35 13.5C37 16 37 20 35.5 22.5C39.5 26 40 32 37 38C35 36.5 34 35 33.5 33C32 38 28.5 41 24 41C19.5 41 16 38 14.5 33C14 35 13 36.5 11 38C8 32 8.5 26 12.5 22.5C11 20 11 16 13 13.5C11.5 11.5 11 9 12 6Z",
    `${dot(18.5, 18.5, 4.6)}${dot(29.5, 18.5, 4.6)}M12.5 22.5C16 26 16 30 14.5 33M35.5 22.5C32 26 32 30 33.5 33M18.5 40.5V44M21.5 41V44.5M26.5 41V44.5M29.5 40.5V44`,
    `${dot(18.5, 18.5, 2.1)}${dot(29.5, 18.5, 2.1)}M22.2 23.5H25.8L24 27.5Z`,
  ),
  sunrise: outlined(
    "M13.5 34A10.5 10.5 0 0 1 34.5 34Z",
    "M5 34H43M13 40H35M24 18.5V13M32.9 21.6L36.3 17.2M15.1 21.6L11.7 17.2M37.6 28L42.6 26.2M10.4 28L5.4 26.2",
  ),
  helmet: outlined(
    "M9 31C9 21 14.5 14 20 12.5V11A2 2 0 0 1 22 9H26A2 2 0 0 1 28 11V12.5C33.5 14 39 21 39 31ZM7.5 31H40.5A2.5 2.5 0 0 1 43 33.5V34.5C43 36 42 37 40.5 37.2C30 39 18 39 7.5 37.2C6 37 5 36 5 34.5V33.5A2.5 2.5 0 0 1 7.5 31Z",
    "M20 12.5L21 25M28 12.5L27 25M14.5 18L16.2 24M33.5 18L31.8 24",
  ),
  loop: outlined(
    "M24 19.5C21 15.5 17.5 13 13.5 13A11 11 0 0 0 13.5 35C17.5 35 21 32.5 24 28.5C27 32.5 30.5 35 34.5 35A11 11 0 0 0 34.5 13C30.5 13 27 15.5 24 19.5ZM13.5 18.5A5.5 5.5 0 0 0 13.5 29.5C16 29.5 18.5 27.5 20.8 24C18.5 20.5 16 18.5 13.5 18.5ZM34.5 18.5A5.5 5.5 0 0 1 34.5 29.5C32 29.5 29.5 27.5 27.2 24C29.5 20.5 32 18.5 34.5 18.5Z",
    "M20.8 24L24 19.5M24 28.5L27.2 24",
  ),
  umbrella: outlined(
    "M5.8 20.6C8.5 9.9 17.9 5 27.6 7.4C37.3 9.9 43.4 18.6 40.7 29.3C38.7 25.1 33.8 23.9 30.1 26.6C28.5 22.6 19.8 20.4 16.5 23.2C14.4 19.1 9.6 17.9 5.8 20.6ZM6 43.5C10 38.5 29 38.5 33 43.5Z",
    "M27.6 7.4C21.8 10.1 18.4 15.5 16.5 23.2M27.6 7.4C31.5 12.5 32 18.8 30.1 26.6M27.6 7.4L28.2 5M23.8 23L19.6 39.5",
  ),
  chat: outlined(
    "M19 8C27.5 8 33.5 12.8 33.5 19C33.5 25.2 27.5 30 19 30C17.5 30 16 29.8 14.6 29.5C12.5 31.5 10.5 32.5 8 33C9.2 31 9.6 29 9.4 27.2C6.4 25.2 4.5 22.3 4.5 19C4.5 12.8 10.5 8 19 8ZM37 17C41.3 18.6 44 22 44 26C44 28.8 42.6 31.2 40.3 33C40.3 35 40.9 36.8 42 38.5C39.3 38.2 37 37 35 35.2C29.5 36.2 25 35.3 22 33C31 32.3 37.5 26.8 37 17Z",
    "",
    `${dot(12.5, 19, 1.9)}${dot(19, 19, 1.9)}${dot(25.5, 19, 1.9)}`,
  ),
  gauge: outlined(
    "M6 33A18 18 0 0 1 42 33V34.5A1.5 1.5 0 0 1 40.5 36H7.5A1.5 1.5 0 0 1 6 34.5Z",
    "M24 31.5L35.8 26M24 19.5V22.5M17 21.4L18.5 24M31 21.4L29.5 24M11.9 26.5L14.5 28",
    dot(24, 31.5, 2.9),
  ),
  medal: outlined(
    `M10 5H18L25.5 18.2C22.5 17.8 20 18.6 18 19.8ZM30 5H38L30 19.8C28.6 18.9 27.2 18.4 25.5 18.2L24 15.6Z${dot(24, 31, 11.5)}`,
    "",
    star(24, 31, 6.4),
  ),
  diamond: outlined("M14 9H34L43 20L24 42L5 20Z", "M5 20H43M14 9L17.5 20L24 42L30.5 20L34 9M17.5 20L24 9L30.5 20"),
  shredder: outlined(
    "M9 19H39A3 3 0 0 1 42 22V29A3 3 0 0 1 39 32H9A3 3 0 0 1 6 29V22A3 3 0 0 1 9 19ZM14 19V7A1.5 1.5 0 0 1 15.5 5.5H28L34 11.5V19Z",
    "M28 5.5V11.5H34M14 32V39M19 32V43M24 32V38M29 32V43M34 32V39",
    `${dot(36.5, 25.5, 1.7)}${dot(31.5, 25.5, 1.7)}`,
  ),
  stamp: outlined(PERFORATED, "M14 14H34V34H14ZM14 30L20.5 23L26 28.5L29 25.5L34 30", dot(28.5, 19.3, 2.2)),
  piggy: outlined(
    "M8.5 27C8.5 20 15 16 23.5 16C27 16 30 16.6 32 17.6L37.5 14V21C39.2 22.5 40 24 40.5 25.5H43.5V32H40C39 34 37.3 35.5 35 36.6V42H29V38.4C26 38.8 22 38.8 19 38.4V42H13V36C10 34 8.5 31 8.5 27Z",
    `M18.5 21.5H27M8.5 26C5 26 4 22.5 6.5 21.5`,
    `${dot(34, 24.5, 1.8)}${dot(22.5, 8, 3.6)}`,
  ),
  sprout: outlined(
    "M24 28C24 19 18 14 7 14C7 24 13 29 24 28ZM24 23C24 13 30 7 41 7C41 18 35 24 24 23Z",
    "M24 42V23M14 42H34",
  ),
  moon: outlined("M39 29A17 17 0 1 1 20 8A14 14 0 0 0 39 29Z", "", `${star(33, 12, 4.6)}${star(41, 20, 2.6)}`),
  crown: outlined(
    "M6 16L15 25L24 10L33 25L42 16L38 36H10Z",
    "M10 41.5H38",
    `${dot(24, 6.5, 2.2)}${dot(5, 12.5, 2)}${dot(43, 12.5, 2)}`,
  ),
  flame: outlined(
    "M25 4C27 13 37 17 37 28.5C37 37 31 43 24 43C17 43 11 37 11 29.5C11 23 15.5 20 16.5 14.5C20 16.5 21.5 19 21.5 22.5C25.5 18 26.5 11.5 25 4Z",
    "",
    "M24 38.5C20.5 38.5 18.5 36.3 18.5 33.5C18.5 30 22.5 28.5 23.5 24.5C27 27.5 29.5 30 29.5 33.5C29.5 36.3 27.5 38.5 24 38.5Z",
  ),
  calendar: outlined(
    "M9 10H39A3 3 0 0 1 42 13V38A3 3 0 0 1 39 41H9A3 3 0 0 1 6 38V13A3 3 0 0 1 9 10Z",
    "M15 5V14M33 5V14M6 19H42M16 29.5L22 35L33 24.5",
  ),
  quill: outlined(
    "M42 5C27 6 14 16 12 34C25 33 39 25 42 5Z",
    "M6 43C12 31 20 21 31 14M17 43H37M21 24.5L30 26M27 18L35.5 18.5",
  ),
  rocket: outlined(
    "M24 4C31 9 34 17 34 25V32H14V25C14 17 17 9 24 4Z",
    `${dot(24, 19, 4)}M14 24L7 32V39L14 35M34 24L41 32V39L34 35M20 37V41M28 37V41M24 37V44`,
  ),
  trophy: outlined(
    "M14 7H34V19C34 26 30 30.5 24 30.5C18 30.5 14 26 14 19ZM15 42C15 38 18 36.5 24 36.5C30 36.5 33 38 33 42Z",
    "M14 11H6.5C6.5 19 9.5 22.5 14.5 22.5M34 11H41.5C41.5 19 38.5 22.5 33.5 22.5M24 30.5V36.5",
  ),
  bolt: outlined("M28 4L9 27H22L19 44L39 20H26Z", ""),
  sword: outlined(
    "M42 6L40 16.5L20.5 36L12 27.5L31.5 8Z",
    "M8 24.5L23.5 40M16 32L8.5 39.5M35.5 12.5L18 30",
    dot(7, 41, 2.8),
  ),
  teacup: outlined(
    "M8 18H35V27C35 34.5 30 38 21.5 38C13 38 8 34.5 8 27Z",
    "M35 21H37.5C41 21 43 23 43 26C43 29.5 40 31.5 34 31.5M16 12.5C13.5 10 18.5 7.5 16 5M26 12.5C23.5 10 28.5 7.5 26 5M8 43H35",
  ),
  folder: outlined(
    "M6 13A3 3 0 0 1 9 10H18L22 14.5H39A3 3 0 0 1 42 17.5V36A3 3 0 0 1 39 39H9A3 3 0 0 1 6 36Z",
    "M6 20.5H42",
    star(24, 30, 5.6),
  ),
  disc: outlined(
    `${dot(24, 24, 18.5)}${dot(24, 24, 6.5)}`,
    "M11.5 24A12.5 12.5 0 0 1 24 11.5M36.5 24A12.5 12.5 0 0 1 24 36.5",
    dot(24, 24, 1.9),
  ),
  robot: outlined(
    "M14 14H34A5 5 0 0 1 39 19V32A5 5 0 0 1 34 37H14A5 5 0 0 1 9 32V19A5 5 0 0 1 14 14Z",
    `M24 14V8.5M5 22V29M43 22V29M18.5 31H29.5M17 37V42M31 37V42`,
    `${dot(24, 6.5, 2.4)}${dot(17.8, 23.5, 2.6)}${dot(30.2, 23.5, 2.6)}`,
  ),
  train: outlined(
    "M14 5H34A5 5 0 0 1 39 10V31A5 5 0 0 1 34 36H14A5 5 0 0 1 9 31V10A5 5 0 0 1 14 5Z",
    "M14 12H34V22H14ZM24 12V22M17 36L12 43M31 36L36 43M14.5 40H33.5",
    `${dot(16.5, 29, 2.1)}${dot(31.5, 29, 2.1)}`,
  ),
};

const paths = new Map<string, Path2D>();
function pathOf(d: string): Path2D {
  let p = paths.get(d);
  if (!p) paths.set(d, (p = new Path2D(d)));
  return p;
}

/** Draws an icon in a square of `size` whose upper left corner is at `x`, `y`. */
export function drawIcon(
  ctx: CanvasRenderingContext2D,
  icon: CardIcon,
  x: number,
  y: number,
  size: number,
  accent: string,
): void {
  const { soft, line, solid } = SHAPES[icon];
  const alpha = ctx.globalAlpha;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(size / GRID, size / GRID);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  // A large icon takes a finer line, as a large letter does.
  ctx.lineWidth = size > 100 ? 1.7 : 2.3;
  ctx.fillStyle = accent;
  ctx.globalAlpha = alpha * 0.24;
  ctx.fill(pathOf(soft), "evenodd");
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = accent;
  ctx.stroke(pathOf(line));
  if (solid) ctx.fill(pathOf(solid));
  // Light from the upper left.
  const light = ctx.createLinearGradient(6, 4, 36, 42);
  light.addColorStop(0, "rgba(255,255,255,0.6)");
  light.addColorStop(0.7, "rgba(255,255,255,0)");
  ctx.strokeStyle = light;
  ctx.stroke(pathOf(line));
  ctx.restore();
}
