// The grounds of the report card's pictures: ready ones, one of any hue, and a picture of the reader's or the AI's. White
// words go over all of them, so each is kept dark enough, and they are the same in a light and a dark theme.
import { msg } from "../shared/i18n";

export const CARD_W = 1080;
export const CARD_H = 1440;

export interface Skin {
  id: string;
  /** Marked with msg(); pass through t() where shown. */
  name: string;
  /** Colours a stylesheet can take too: the ground's, from its upper left to its lower right. */
  from: string;
  to: string;
  /** Red, green, blue and alpha of the light in the upper right. */
  glow: string;
  accent: string;
  /** What the sky behind the words holds. */
  art?: (ctx: CanvasRenderingContext2D) => void;
  /** A picture in place of the colours, `shade` (0–1) of black over it, and a small one as a data URL. */
  picture?: HTMLCanvasElement;
  shade?: number;
  thumb?: string;
}

type Ctx = CanvasRenderingContext2D;

/** A number from 0 to 1 that is always the same for the same place in a picture. */
const chance = (i: number, k: number): number => {
  const x = Math.sin(i * 127.1 + k * 311.7) * 43758.5453;
  return x - Math.floor(x);
};

function disc(ctx: Ctx, x: number, y: number, r: number, color: string): void {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, 2 * Math.PI);
  ctx.fill();
}

function stars(ctx: Ctx): void {
  for (let i = 0; i < 110; i++) {
    const alpha = 0.12 + 0.5 * chance(i, 4) ** 2;
    disc(
      ctx,
      chance(i, 1) * CARD_W,
      chance(i, 2) * CARD_H * 0.75,
      0.8 + 2.2 * chance(i, 3),
      `rgba(255,255,255,${alpha})`,
    );
  }
}

function sun(ctx: Ctx): void {
  for (const r of [620, 470, 330, 200]) disc(ctx, CARD_W * 0.84, 230, r, "rgba(255,205,140,0.09)");
}

function lights(ctx: Ctx): void {
  ctx.lineCap = "round";
  for (let band = 0; band < 5; band++) {
    ctx.strokeStyle = band % 2 ? "rgba(94,234,212,0.07)" : "rgba(190,242,100,0.06)";
    ctx.lineWidth = 150 - band * 22;
    ctx.beginPath();
    for (let x = -100; x <= CARD_W + 100; x += 40) {
      const y = 200 + band * 74 + Math.sin(x / 190 + band * 0.9) * 74 - x * 0.12;
      if (x === -100) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}

function rings(ctx: Ctx): void {
  ctx.lineWidth = 1.5;
  for (let r = 130; r < 1300; r += 62) {
    ctx.strokeStyle = `rgba(245,196,81,${0.24 * (1 - r / 1300)})`;
    ctx.beginPath();
    ctx.arc(CARD_W, 0, r, 0, 2 * Math.PI);
    ctx.stroke();
  }
}

/** A floor of lines that run to the horizon. */
function grid(ctx: Ctx): void {
  const horizon = 820;
  ctx.lineWidth = 2;
  for (let i = 0; i < 13; i++) {
    const y = horizon + (CARD_H - horizon) * (i / 12) ** 2;
    ctx.strokeStyle = `rgba(34,211,238,${0.04 + 0.13 * (i / 12)})`;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(CARD_W, y);
    ctx.stroke();
  }
  ctx.strokeStyle = "rgba(244,114,182,0.12)";
  for (let i = -14; i <= 14; i++) {
    ctx.beginPath();
    ctx.moveTo(CARD_W / 2 + i * 34, horizon);
    ctx.lineTo(CARD_W / 2 + i * 260, CARD_H);
    ctx.stroke();
  }
}

/** Shafts of light from above and bubbles. */
function depths(ctx: Ctx): void {
  for (let i = 0; i < 6; i++) {
    const x = 260 + i * 170;
    ctx.fillStyle = "rgba(186,230,253,0.035)";
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x + 90 + i * 12, 0);
    ctx.lineTo(x - 210 + i * 30, 1100);
    ctx.lineTo(x - 420 + i * 30, 1100);
    ctx.fill();
  }
  ctx.lineWidth = 2;
  for (let i = 0; i < 46; i++) {
    ctx.strokeStyle = `rgba(224,242,254,${0.08 + 0.2 * chance(i, 6)})`;
    ctx.beginPath();
    ctx.arc(chance(i, 7) * CARD_W, chance(i, 8) * CARD_H, 3 + 13 * chance(i, 9) ** 2, 0, 2 * Math.PI);
    ctx.stroke();
  }
}

function petals(ctx: Ctx): void {
  for (let i = 0; i < 44; i++) {
    ctx.fillStyle = `rgba(255,214,232,${0.1 + 0.26 * chance(i, 13)})`;
    ctx.beginPath();
    const size = 6 + 11 * chance(i, 12);
    const x = CARD_W * (0.15 + 0.85 * Math.sqrt(chance(i, 10)));
    ctx.ellipse(x, chance(i, 11) * CARD_H * 0.9, size, size * 0.52, chance(i, 14) * Math.PI, 0, 2 * Math.PI);
    ctx.fill();
  }
}

const skin = (id: string, name: string, colors: string, glow: string, art: Skin["art"]): Skin => {
  const [from, to, accent] = colors.split(" ");
  return { id, name, from, to, accent, glow, art };
};

export const SKINS: readonly Skin[] = [
  skin("night", msg("Starry night"), "#5b5cf0 #241f73 #fde68a", "165,180,252,0.5", stars),
  skin("sunset", msg("Sunset"), "#d9482f #5b1a63 #ffe9a3", "255,206,150,0.4", sun),
  skin("aurora", msg("Aurora"), "#0a7d7a #0a2350 #d9f99d", "134,239,172,0.35", lights),
  skin("cyber", msg("Cyber"), "#6d1fb0 #0b0a2e #67e8f9", "244,114,182,0.45", grid),
  skin("sea", msg("Deep sea"), "#0f6a9e #041433 #a5f3fc", "125,211,252,0.4", depths),
  skin("sakura", msg("Cherry blossom"), "#b83a72 #3b1447 #ffd9e8", "255,190,215,0.45", petals),
  skin("ink", msg("Black gold"), "#2c2c35 #0a0a0d #f5c451", "245,196,81,0.2", rings),
];

type Rgb = [number, number, number];

/** A colour of the hue circle; saturation and lightness 0–1. */
function rgbOf(hue: number, s: number, l: number): Rgb {
  const at = (n: number) => {
    const k = (n + hue / 30) % 12;
    return Math.round(255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [at(0), at(8), at(4)];
}

function hueOf([r, g, b]: Rgb): number {
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (!d) return 230;
  let sixth = (r - g) / d + 4;
  if (max === r) sixth = ((g - b) / d + 6) % 6;
  else if (max === g) sixth = (b - r) / d + 2;
  return sixth * 60;
}

const luminance = (c: Rgb): number => {
  const [r, g, b] = c.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
/** White words over a ground of this luminance have a contrast of 5 to 1. */
const DARK = 0.16;

const css = (c: Rgb): string => `rgb(${c.join(",")})`;

/** The strongest colour of a hue that white words can be read on. */
function deep(hue: number, s: number): Rgb {
  let l = 0.5;
  while (l > 0.1 && luminance(rgbOf(hue, s, l)) > DARK) l -= 0.01;
  return rgbOf(hue, s, l);
}

/** A skin of one hue, 0–360. */
export function hueSkin(hue: number): Skin {
  return {
    id: "hue",
    name: msg("Your colour"),
    from: css(deep(hue, 0.62)),
    to: css(rgbOf((hue + 24) % 360, 0.6, 0.13)),
    glow: `${rgbOf(hue, 0.8, 0.8).join(",")},0.35`,
    accent: css(rgbOf((hue + 165) % 360, 0.95, 0.83)),
    art: stars,
  };
}

const canvasOf = (w: number, h: number): [HTMLCanvasElement, Ctx | null] => {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  return [canvas, canvas.getContext("2d")];
};

/** Draws all of the canvas full of a picture of `w` by `h`, whose edges fall outside where the shapes differ. */
function cover(ctx: Ctx, image: CanvasImageSource, w: number, h: number): void {
  const { width, height } = ctx.canvas;
  const scale = Math.max(width / w, height / h);
  ctx.drawImage(image, (width - w * scale) / 2, (height - h * scale) / 2, w * scale, h * scale);
}

/** A skin of a picture, shaded where it is too light for white words; null when it cannot be drawn. */
export function pictureSkin(id: string, name: string, image: CanvasImageSource, w: number, h: number): Skin | null {
  const [picture, ctx] = canvasOf(CARD_W, CARD_H);
  const [small, sctx] = canvasOf(48, 64);
  if (!ctx || !sctx || !w || !h) return null;
  cover(ctx, image, w, h);
  cover(sctx, image, w, h);
  const { data } = sctx.getImageData(0, 0, small.width, small.height);
  const lights: number[] = [];
  const sum: Rgb = [0, 0, 0];
  for (let i = 0; i < data.length; i += 4) {
    const c: Rgb = [data[i], data[i + 1], data[i + 2]];
    lights.push(luminance(c));
    c.forEach((v, k) => {
      sum[k] += v;
    });
  }
  lights.sort((x, y) => x - y);
  // All but the brightest spots come to DARK. Black over a colour scales it before the gamma of 2.2.
  const bright = lights[Math.floor(lights.length * 0.95)];
  const shade = Math.min(0.85, Math.max(0.12, 1 - (DARK / Math.max(DARK, bright)) ** (1 / 2.2)));
  const hue = hueOf(sum);
  return {
    id,
    name,
    from: css(deep(hue, 0.6)),
    to: css(rgbOf(hue, 0.6, 0.14)),
    glow: "0,0,0,0",
    accent: css(rgbOf((hue + 165) % 360, 0.95, 0.83)),
    picture,
    shade,
    thumb: small.toDataURL("image/jpeg", 0.8),
  };
}

/** Paints a skin; `p` (0–1): how far a picture has come to rest from a little closer. */
export function paintGround(ctx: Ctx, s: Skin, p: number): void {
  if (s.picture) {
    const scale = 1 + 0.08 * (1 - p);
    const w = CARD_W * scale;
    const h = CARD_H * scale;
    ctx.drawImage(s.picture, (CARD_W - w) / 2, (CARD_H - h) / 2, w, h);
    ctx.fillStyle = `rgba(0,0,0,${s.shade ?? 0})`;
    ctx.fillRect(0, 0, CARD_W, CARD_H);
    return;
  }
  const sky = ctx.createLinearGradient(0, 0, CARD_W * 0.5, CARD_H);
  sky.addColorStop(0, s.from);
  sky.addColorStop(1, s.to);
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, CARD_W, CARD_H);
  const glow = ctx.createRadialGradient(CARD_W * 0.86, 130, 0, CARD_W * 0.86, 130, 760);
  glow.addColorStop(0, `rgba(${s.glow})`);
  glow.addColorStop(1, `rgba(${s.glow.replace(/[\d.]+$/, "0")})`);
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, CARD_W, CARD_H);
  s.art?.(ctx);
}
