// A chart drawn as a PNG for magpie to copy or save (magpie.image.copy and magpie.image.save): its SVG with the
// colours and fonts the stylesheet gives it written into it, on the card's background, under a title and over a
// legend. An SVG drawn as an image sees no stylesheet and no CSS variable, and one with HTML inside it would leave
// the canvas unreadable in WebKit, so the legend is drawn on the canvas.
import { t } from "../shared/i18n";
import { callMagpie } from "./magpieBridge";

export interface LegendItem {
  name: string;
  /** Any CSS colour, a variable such as var(--s1) included. */
  color: string;
}

/** What a stylesheet sets on a chart's parts that the drawn image would otherwise lose. */
const STYLED = [
  "fill",
  "fill-opacity",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-dasharray",
  "opacity",
  "font-family",
  "font-size",
  "font-weight",
  "text-anchor",
  "dominant-baseline",
  "visibility",
  "display",
];
/** Pixels per CSS pixel, so the picture stays sharp on a Retina screen. */
const SCALE = 2;
const PAD = 16;
const TITLE_H = 26;
const LEGEND_ROW = 20;
/**
 * `s` without the characters XML 1.0 cannot hold. XMLSerializer writes them as they are, and one of them, such as the
 * U+0000 that starts the "Other" series' id in a `data-series` attribute, leaves the whole SVG unreadable as an image.
 */
function xmlSafe(s: string): string {
  let out = "";
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 9 || c === 10 || c === 13 || (c >= 0x20 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd) || c >= 0x10000)
      out += ch;
  }
  return out;
}

/** `color` as the browser computes it where `within` is, so variables resolve as on the page. */
function computedColor(color: string, within: Element): string {
  const probe = document.createElement("i");
  probe.style.color = color;
  within.append(probe);
  const out = getComputedStyle(probe).color;
  probe.remove();
  return out;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(t("The chart could not be drawn as an image")));
    img.src = src;
  });
}

/** The legend's items placed in rows no wider than `width`, as [x offset, item] pairs per row. */
function legendRows(ctx: CanvasRenderingContext2D, legend: LegendItem[], width: number): [number, LegendItem][][] {
  const rows: [number, LegendItem][][] = [];
  let row: [number, LegendItem][] = [];
  let x = 0;
  for (const item of legend) {
    const w = 14 + ctx.measureText(item.name).width + 16;
    if (row.length && x + w > width) {
      rows.push(row);
      row = [];
      x = 0;
    }
    row.push([x, item]);
    x += w;
  }
  if (row.length) rows.push(row);
  return rows;
}

/** The chart `svg` as it is on screen, as a PNG. */
export async function chartPng(
  svg: SVGSVGElement,
  { title, legend = [] }: { title: string; legend?: LegendItem[] },
): Promise<Blob> {
  const rect = svg.getBoundingClientRect();
  const w = Math.max(1, Math.round(rect.width));
  const h = Math.max(1, Math.round(rect.height));
  const copy = svg.cloneNode(true) as SVGSVGElement;
  const live = [svg, ...svg.querySelectorAll("*")];
  const copies = [copy, ...copy.querySelectorAll("*")];
  live.forEach((el, i) => {
    const cs = getComputedStyle(el);
    copies[i].setAttribute("style", STYLED.map((p) => `${p}:${cs.getPropertyValue(p)}`).join(";"));
  });
  copy.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  copy.setAttribute("width", String(w));
  copy.setAttribute("height", String(h));
  const img = await loadImage(
    `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xmlSafe(new XMLSerializer().serializeToString(copy)))}`,
  );

  const card = svg.closest(".subscription-card, .ai-vis") || document.body;
  const cs = getComputedStyle(card);
  const font = getComputedStyle(document.body).fontFamily;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error(t("The chart could not be drawn as an image"));
  ctx.font = `12px ${font}`;
  const rows = legendRows(ctx, legend, w);
  const top = PAD + (title ? TITLE_H : 0);
  const fullW = w + 2 * PAD;
  const fullH = top + h + (rows.length ? 8 + rows.length * LEGEND_ROW : 0) + PAD;
  canvas.width = fullW * SCALE;
  canvas.height = fullH * SCALE;
  ctx.scale(SCALE, SCALE);
  ctx.fillStyle = cs.backgroundColor && cs.backgroundColor !== "rgba(0, 0, 0, 0)" ? cs.backgroundColor : "#fff";
  ctx.fillRect(0, 0, fullW, fullH);
  ctx.textBaseline = "middle";
  if (title) {
    ctx.font = `600 14px ${font}`;
    ctx.fillStyle = cs.color;
    ctx.fillText(title, PAD, PAD + 8, w);
  }
  ctx.drawImage(img, PAD, top, w, h);
  ctx.font = `12px ${font}`;
  rows.forEach((row, r) => {
    const y = top + h + 8 + r * LEGEND_ROW + LEGEND_ROW / 2;
    for (const [x, item] of row) {
      ctx.fillStyle = computedColor(item.color, card);
      ctx.beginPath();
      ctx.arc(PAD + x + 4, y, 4, 0, 2 * Math.PI);
      ctx.fill();
      ctx.fillStyle = cs.color;
      ctx.fillText(item.name, PAD + x + 14, y);
    }
  });
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error(t("The chart could not be drawn as an image")))),
      "image/png",
    ),
  );
}

/**
 * Hands the picture to magpie, which copies it to the clipboard or saves it in Downloads. Saving answers with the
 * file's path ("" in magpie web, where the browser downloads it).
 */
export async function shareChart(png: Blob, save: boolean, name: string): Promise<string> {
  if (!save) {
    await callMagpie("image.copy", { png }, { secret: false });
    return "";
  }
  const out = await callMagpie<{ path?: string } | null>("image.save", { png, name }, { secret: false });
  return out?.path || "";
}
