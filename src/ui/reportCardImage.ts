// The report card as a picture: drawn on a canvas in colours of its own, the same in a light and a dark theme.
import icon from "../../assets/icon.svg";
import type { ReportCard } from "../shared/reportCard";
import { CARD_LINK, type CardFigure, cardText } from "./reportCardText";

export const CARD_W = 1080;
export const CARD_H = 1440;
const PAD = 72;
const INNER = CARD_W - 2 * PAD;
const GAP = 20;
const INK = "#fff";
const SOFT = "rgba(255,255,255,0.74)";
const PANEL = "rgba(255,255,255,0.1)";
const GOLD = "#fde68a";

let iconImage: Promise<HTMLImageElement | null> | null = null;
/** The plugin's icon; null when it cannot be drawn, which leaves the card without it. */
function loadIcon(): Promise<HTMLImageElement | null> {
  iconImage ??= new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = icon;
  });
  return iconImage;
}

/** Draws the card on `canvas`; `money`: with its costs. */
export async function drawCard(canvas: HTMLCanvasElement, card: ReportCard, money: boolean): Promise<void> {
  const img = await loadIcon();
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  canvas.width = CARD_W;
  canvas.height = CARD_H;
  const family = getComputedStyle(document.body).fontFamily;
  const text = cardText(card, money);

  /** Writes `s` in one line, smaller where it is wider than `max`. */
  const write = (
    s: string,
    x: number,
    y: number,
    size: number,
    { weight = 400, color = INK, max = INNER, right = false } = {},
  ): void => {
    ctx.font = `${weight} ${size}px ${family}`;
    const width = ctx.measureText(s).width;
    if (width > max) ctx.font = `${weight} ${Math.floor((size * max) / width)}px ${family}`;
    ctx.fillStyle = color;
    ctx.textAlign = right ? "right" : "left";
    ctx.fillText(s, x, y);
  };
  const panel = (x: number, y: number, w: number, h: number): void => {
    ctx.fillStyle = PANEL;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 28);
    ctx.fill();
  };

  const sky = ctx.createLinearGradient(0, 0, CARD_W * 0.5, CARD_H);
  sky.addColorStop(0, "#5b5cf0");
  sky.addColorStop(1, "#241f73");
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, CARD_W, CARD_H);
  const glow = ctx.createRadialGradient(CARD_W * 0.86, 130, 0, CARD_W * 0.86, 130, 760);
  glow.addColorStop(0, "rgba(165,180,252,0.5)");
  glow.addColorStop(1, "rgba(165,180,252,0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, CARD_W, CARD_H);
  ctx.textBaseline = "alphabetic";

  write(text.title, PAD, 116, 38, { weight: 600, max: 520 });
  write(text.dates, CARD_W - PAD, 114, 27, { color: SOFT, right: true, max: 400 });
  write(text.persona, PAD, 268, 118, { weight: 800, color: GOLD });
  write(text.why, PAD, 336, 35);

  const beside = 372;
  panel(PAD, 384, INNER, 212);
  write(text.main.label, PAD + 36, 440, 27, { color: SOFT, max: INNER - beside - 72 });
  write(text.main.value, PAD + 36, 550, 104, { weight: 800, max: INNER - beside - 72 });
  text.beside.forEach((f, i) => {
    const x = CARD_W - PAD - beside + 12;
    const y = 430 + i * 92;
    write(f.label, x, y, 24, { color: SOFT, max: beside - 48 });
    write(f.value, x, y + 44, 42, { weight: 700, max: beside - 48 });
  });

  const top = 616;
  panel(PAD, top, INNER, 236);
  write(text.hours.title, PAD + 36, top + 50, 27, { color: SOFT, max: 480 });
  write(text.hours.peak, CARD_W - PAD - 36, top + 50, 27, { weight: 600, color: GOLD, right: true, max: 340 });
  const most = Math.max(1, ...card.hours);
  const step = (INNER - 72) / 24;
  card.hours.forEach((n, h) => {
    const height = Math.max(4, (n / most) * 112);
    ctx.fillStyle = h === card.peakHour ? GOLD : "rgba(255,255,255,0.55)";
    ctx.beginPath();
    ctx.roundRect(PAD + 36 + h * step + 4, top + 188 - height, step - 8, height, 5);
    ctx.fill();
    if (h % 6 === 0) write(String(h), PAD + 36 + h * step + 4, top + 217, 20, { color: SOFT });
  });

  const width = (INNER - GAP) / 2;
  const height = 132;
  const tile = (f: CardFigure, i: number): void => {
    const x = PAD + (i % 2) * (width + GAP);
    const y = 872 + Math.floor(i / 2) * (height + 16);
    panel(x, y, width, height);
    const room = width - 56;
    write(f.label, x + 28, y + 42, 24, { color: SOFT, max: room });
    ctx.font = `400 23px ${family}`;
    const note = f.note ? Math.min(ctx.measureText(f.note).width, room * 0.5) : 0;
    write(f.value, x + 28, y + 100, 46, { weight: 700, max: room - (note ? note + 16 : 0) });
    if (f.note) write(f.note, x + width - 28, y + 98, 23, { color: SOFT, right: true, max: room * 0.5 });
  };
  text.tiles.slice(0, 6).forEach(tile);

  if (img) ctx.drawImage(img, PAD, 1334, 60, 60);
  const at = img ? PAD + 78 : PAD;
  write(text.foot, at, 1373, 27, { weight: 600, max: 400 });
  write(CARD_LINK, CARD_W - PAD, 1373, 27, { color: SOFT, right: true, max: 440 });
}

export function cardPng(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
}
