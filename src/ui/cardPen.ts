// What the report card's pictures share: their size, their colours, which are the same in a light and a dark theme, and
// a pen to write and paint with.
import icon from "../../assets/icon.svg";
import { msg, t } from "../shared/i18n";
import type { ReportCard } from "../shared/reportCard";
import { CARD_LINK, headText } from "./reportCardText";

export const CARD_W = 1080;
export const CARD_H = 1440;
export const PAD = 72;
export const INNER = CARD_W - 2 * PAD;
export const GAP = 20;
const INK = "#fff";
export const SOFT = "rgba(255,255,255,0.76)";
const PANEL = "rgba(255,255,255,0.1)";
const EMOJI = '"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji"';

export type SkinId = "night" | "sunset" | "aurora" | "ink";

interface Skin {
  /** Marked with msg(); pass through t() where shown. */
  name: string;
  from: string;
  to: string;
  glow: string;
  accent: string;
}

export const SKINS: Record<SkinId, Skin> = {
  night: { name: msg("Starry night"), from: "#5b5cf0", to: "#241f73", glow: "165,180,252,0.5", accent: "#fde68a" },
  sunset: { name: msg("Sunset"), from: "#d9482f", to: "#5b1a63", glow: "255,206,150,0.4", accent: "#ffe9a3" },
  aurora: { name: msg("Aurora"), from: "#0a7d7a", to: "#0a2350", glow: "134,239,172,0.35", accent: "#d9f99d" },
  ink: { name: msg("Black gold"), from: "#2c2c35", to: "#0a0a0d", glow: "245,196,81,0.2", accent: "#f5c451" },
};

let iconImage: Promise<HTMLImageElement | null> | null = null;
/** The plugin's icon; null when it cannot be drawn, which leaves the picture without it. */
function loadIcon(): Promise<HTMLImageElement | null> {
  iconImage ??= new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = icon;
  });
  return iconImage;
}

/** Text in pieces a line may break between: words of Latin letters or figures, else single characters. */
const PIECES = /[\p{Script=Latin}\p{N}.,:%$'’-]+\p{P}*|\s+|\P{Z}\p{P}*/gu;

export class Pen {
  readonly ctx: CanvasRenderingContext2D;
  readonly accent: string;
  private readonly family: string;

  constructor(ctx: CanvasRenderingContext2D, accent: string) {
    this.ctx = ctx;
    this.accent = accent;
    this.family = getComputedStyle(document.body).fontFamily;
  }

  /** Writes `s` in one line, smaller where it is wider than `max`; its width. */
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
    }: { weight?: number; color?: string; max?: number; align?: CanvasTextAlign } = {},
  ): number {
    const { ctx } = this;
    ctx.font = `${weight} ${size}px ${this.family}`;
    let { width } = ctx.measureText(s);
    if (width > max) {
      ctx.font = `${weight} ${Math.floor((size * max) / width)}px ${this.family}`;
      width = max;
    }
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.fillText(s, x, y);
    return width;
  }

  /** Writes `s` over at most two lines, the last of them on `bottom`, smaller where it needs more. */
  lines(s: string, x: number, bottom: number, size: number, max: number): void {
    const { ctx } = this;
    const pieces = s.match(PIECES) ?? [];
    for (let px = size; ; px--) {
      ctx.font = `400 ${px}px ${this.family}`;
      const out = [""];
      for (const piece of pieces) {
        const last = out.length - 1;
        if (!out[last] || ctx.measureText(out[last] + piece.trimEnd()).width <= max) out[last] += piece;
        else out.push(piece.trimStart());
      }
      if (out.length > 2 && px > 16) continue;
      ctx.fillStyle = INK;
      ctx.textAlign = "left";
      out.forEach((text, i) => {
        ctx.fillText(text, x, bottom - (out.length - 1 - i) * px * 1.3);
      });
      return;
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

  badge(s: string, x: number, y: number, size: number, align: CanvasTextAlign = "left"): void {
    this.ctx.font = `${size}px ${EMOJI}`;
    this.ctx.fillStyle = INK;
    this.ctx.textAlign = align;
    this.ctx.fillText(s, x, y);
  }
}

/** The ground of a picture with its head and foot; null when the canvas cannot be drawn on. */
export async function startPicture(
  canvas: HTMLCanvasElement,
  card: ReportCard,
  skinId: SkinId,
  byAi: boolean,
): Promise<Pen | null> {
  const img = await loadIcon();
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  canvas.width = CARD_W;
  canvas.height = CARD_H;
  const skin = SKINS[skinId];
  const pen = new Pen(ctx, skin.accent);

  const sky = ctx.createLinearGradient(0, 0, CARD_W * 0.5, CARD_H);
  sky.addColorStop(0, skin.from);
  sky.addColorStop(1, skin.to);
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, CARD_W, CARD_H);
  const glow = ctx.createRadialGradient(CARD_W * 0.86, 130, 0, CARD_W * 0.86, 130, 760);
  glow.addColorStop(0, `rgba(${skin.glow})`);
  glow.addColorStop(1, `rgba(${skin.glow.replace(/[\d.]+$/, "0")})`);
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, CARD_W, CARD_H);

  const head = headText(card);
  pen.write(head.title, PAD, 116, 38, { weight: 600, max: 540 });
  pen.write(head.dates, CARD_W - PAD, 114, 27, { color: SOFT, align: "right", max: 380 });
  if (img) ctx.drawImage(img, PAD, 1334, 60, 60);
  const made = byAi ? t("Made with Insights for magpie, words by AI") : t("Made with Insights for magpie");
  pen.write(made, img ? PAD + 78 : PAD, 1373, 27, { weight: 600, max: 420 });
  pen.write(CARD_LINK, CARD_W - PAD, 1373, 27, { color: SOFT, align: "right", max: 400 });
  return pen;
}
