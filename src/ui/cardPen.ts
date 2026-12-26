// A pen to write and paint the report card's pictures with, and what all of them hold: the ground, the head and the foot.
import icon from "../../assets/icon.svg";
import type { CardIcon } from "../shared/cardIcons";
import { t } from "../shared/i18n";
import type { ReportCard } from "../shared/reportCard";
import { drawIcon } from "./cardIcons";
import { CARD_H, CARD_W, paintGround, type Skin } from "./cardSkins";
import type { Spot } from "./cardSpots";
import { CARD_LINK, headText, type Owner } from "./reportCardText";

export const PAD = 72;
export const INNER = CARD_W - 2 * PAD;
export const GAP = 20;
/** A picture behind the words comes to rest in this time. */
const GROUND_MS = 2800;
const INK = "#fff";
export const SOFT = "rgba(255,255,255,0.76)";
const PANEL = "rgba(255,255,255,0.1)";

/** The plugin's icon once it is loaded; null leaves the pictures without it. */
let iconImage: HTMLImageElement | null = null;
let loading: Promise<void> | null = null;
let settled = false;
/** Settled once the pictures can be drawn whole. */
export function penReady(): Promise<void> {
  loading ??= new Promise((resolve) => {
    const img = new Image();
    const done = (found: HTMLImageElement | null) => {
      iconImage = found;
      settled = true;
      resolve();
    };
    img.onload = () => done(img);
    img.onerror = () => done(null);
    img.src = icon;
  });
  return loading;
}
export const penIsReady = (): boolean => settled;

/** `text` with its first number at `p` (0–1) of the way up from nothing, written as it will be. */
export function rolled(text: string, p: number): string {
  if (p >= 1) return text;
  return text.replace(/\d[\d,]*(?:\.\d+)?/, (n) => {
    const digits = n.split(".")[1]?.length ?? 0;
    return (Number(n.replaceAll(",", "")) * p).toLocaleString("en-US", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
      useGrouping: n.includes(","),
    });
  });
}

/** How a part comes in: from a size, around a point, and from below. */
interface Entrance {
  ms?: number;
  rise?: number;
  from?: number;
  x?: number;
  y?: number;
  /** Goes a little past its size and back. */
  spring?: boolean;
}

/** Text in pieces a line may break between: words of Latin letters or figures, else single characters. */
const PIECES = /[\p{Script=Latin}\p{N}.,:%$'’-]+\p{P}*|\s+|\P{Z}\p{P}*/gu;

export class Pen {
  readonly ctx: CanvasRenderingContext2D;
  readonly accent: string;
  /** Milliseconds since the picture began to come in; Infinity for the whole picture. */
  readonly time: number;
  /** What of the whole picture answers to a pointer. */
  readonly spots: Spot[] = [];
  private readonly family: string;

  constructor(ctx: CanvasRenderingContext2D, accent: string, time: number) {
    this.ctx = ctx;
    this.accent = accent;
    this.time = time;
    this.family = getComputedStyle(document.body).fontFamily;
  }

  /** 0–1: how far a part that starts at `delay` has come, fast at first. */
  at(delay: number, ms = 600): number {
    const p = Math.min(1, Math.max(0, (this.time - delay) / ms));
    return 1 - (1 - p) ** 3;
  }

  /** Draws a part that comes in at `delay`. */
  enter(delay: number, draw: () => void, { ms = 600, rise = 36, from = 1, x = 0, y = 0, spring }: Entrance = {}): void {
    const p = this.at(delay, ms);
    if (p === 0) return;
    if (p === 1) {
      draw();
      return;
    }
    const { ctx } = this;
    const size = from + (1 - from) * (spring ? 1 + 2.7 * (p - 1) ** 3 + 1.7 * (p - 1) ** 2 : p);
    ctx.save();
    ctx.globalAlpha *= p;
    ctx.translate(x, y + (1 - p) * rise);
    ctx.scale(size, size);
    ctx.translate(-x, -y);
    draw();
    ctx.restore();
  }

  /** Draws at `alpha` of what is around it. */
  faded(alpha: number, draw: () => void): void {
    const { ctx } = this;
    const before = ctx.globalAlpha;
    ctx.globalAlpha = before * alpha;
    draw();
    ctx.globalAlpha = before;
  }

  /** Writes `s` in one line, smaller where it, or `like` in its place, is wider than `max`; its width. */
  write(
    s: string,
    x: number,
    y: number,
    size: number,
    {
      weight = 400,
      color = INK,
      max = INNER,
      align = "left",
      like = s,
    }: { weight?: number; color?: string; max?: number; align?: CanvasTextAlign; like?: string } = {},
  ): number {
    const { ctx } = this;
    ctx.font = `${weight} ${size}px ${this.family}`;
    let { width } = ctx.measureText(like);
    if (width > max) {
      ctx.font = `${weight} ${Math.floor((size * max) / width)}px ${this.family}`;
      width = max;
    }
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.fillText(s, x, y);
    return width;
  }

  /** Notes a part that answers to a pointer, which it does once all of the picture is in. */
  spot(s: Spot): void {
    if (this.time === Number.POSITIVE_INFINITY) this.spots.push(s);
  }

  /** `s` as far as it fits in `max` at its full size, for names, which may be of any length. */
  cut(s: string, size: number, weight: number, max: number): string {
    const { ctx } = this;
    ctx.font = `${weight} ${size}px ${this.family}`;
    if (ctx.measureText(s).width <= max) return s;
    const signs = [...s];
    while (signs.length > 1 && ctx.measureText(`${signs.join("")}…`).width > max) signs.pop();
    return `${signs.join("").trimEnd()}…`;
  }

  /** Writes `s` over at most two lines, the last of them on `bottom`, smaller where it needs more; the room it took. */
  lines(
    s: string,
    x: number,
    bottom: number,
    size: number,
    max: number,
    { weight = 400, color = INK }: { weight?: number; color?: string } = {},
  ): { width: number; height: number } {
    const { ctx } = this;
    const pieces = s.match(PIECES) ?? [];
    for (let px = size; ; px--) {
      ctx.font = `${weight} ${px}px ${this.family}`;
      const out = [""];
      for (const piece of pieces) {
        const last = out.length - 1;
        if (!out[last] || ctx.measureText(out[last] + piece.trimEnd()).width <= max) out[last] += piece;
        else out.push(piece.trimStart());
      }
      if (out.length > 2 && px > 16) continue;
      ctx.fillStyle = color;
      ctx.textAlign = "left";
      out.forEach((text, i) => {
        ctx.fillText(text, x, bottom - (out.length - 1 - i) * px * 1.3);
      });
      return { width: Math.max(...out.map((text) => ctx.measureText(text).width)), height: out.length * px * 1.3 };
    }
  }

  panel(x: number, y: number, w: number, h: number, color = PANEL, radius = 28): void {
    const { ctx } = this;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, radius);
    ctx.fill();
  }

  /** A panel with a small label over a large value. */
  tile(label: string, value: string, x: number, y: number, w: number, h = 150): void {
    this.panel(x, y, w, h);
    this.write(label, x + 32, y + 52, 26, { color: SOFT, max: w - 64 });
    this.write(value, x + 32, y + 112, 48, { weight: 700, max: w - 64 });
  }

  badge(icon: CardIcon, x: number, y: number, size: number, color = this.accent): void {
    drawIcon(this.ctx, icon, x, y, size, color);
  }
}

/** What of a picture to draw. */
export interface Moment {
  /** As Pen has it. */
  time: number;
  /** Whether it says what made it, which a picture that leaves the page does. */
  signed: boolean;
}

/** The ground of a picture with its head and foot; null when the canvas cannot be drawn on. */
export function startPicture(
  canvas: HTMLCanvasElement,
  card: ReportCard,
  skin: Skin,
  owner: Owner,
  byAi: boolean,
  { time, signed }: Moment,
): Pen | null {
  const img = iconImage;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  // A new size gives a canvas new memory, which a picture that comes in would ask for at every frame.
  if (canvas.width !== CARD_W) canvas.width = CARD_W;
  if (canvas.height !== CARD_H) canvas.height = CARD_H;
  const pen = new Pen(ctx, skin.accent, time);

  paintGround(ctx, skin, pen.at(0, GROUND_MS));

  const head = headText(card, owner);
  pen.write(head.title, PAD, 116, 38, { weight: 600, max: 540 });
  pen.write(head.dates, CARD_W - PAD, 114, 27, { color: SOFT, align: "right", max: 380 });
  if (!signed) return pen;
  // Who made it, small and faint: the picture is the reader's.
  if (img) pen.faded(0.75, () => ctx.drawImage(img, PAD, 1351, 34, 34));
  const made = byAi ? t("Made with Insights for magpie, words by AI") : t("Made with Insights for magpie");
  pen.write(made, img ? PAD + 46 : PAD, 1375, 20, { color: "rgba(255,255,255,0.55)", max: 460 });
  pen.write(CARD_LINK, CARD_W - PAD, 1375, 20, { color: "rgba(255,255,255,0.38)", align: "right", max: 400 });
  return pen;
}
