// The colours magpie derives from a picked accent (internal/gui/appearance.go) that a plugin page does not get from
// the host: its 15 theme tokens hold the accent, and the ink on it only when the host has one.
type Rgb = readonly [number, number, number];

const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];
const NEAR_BLACK: Rgb = [0x14, 0x14, 0x1a];
// magpie's grounds: the themes' backgrounds, the surfaces a chosen option's text sits on (a tab's --pill-hover in
// light, the header switch's thumb in dark) and the dark theme's thumb before it is tinted
const LIGHT_BG: Rgb = [0xf4, 0xf4, 0xf6];
const DARK_BG: Rgb = [0x1a, 0x1a, 0x1e];
const LIGHT_PICK: Rgb = [0xe9, 0xe9, 0xee];
const DARK_PICK: Rgb = [0x4c, 0x4c, 0x52];
const DARK_FILL: Rgb = [0x3a, 0x3a, 0x3f];
/** magpie's own accent in each theme (app.css): with it magpie sets no --mark or --mark-fill, so tabs keep grey thumbs. */
const OWN_ACCENT = { light: "#4f46e5", dark: "#a5b4fc" };

const channel = (v: number) => {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const luminance = (c: Rgb) => 0.2126 * channel(c[0]) + 0.7152 * channel(c[1]) + 0.0722 * channel(c[2]);

export function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** c moved p of the way to o. */
const mix = (c: Rgb, o: Rgb, p: number): Rgb => [
  c[0] + (o[0] - c[0]) * p,
  c[1] + (o[1] - c[1]) * p,
  c[2] + (o[2] - c[2]) * p,
];
const hex = (c: Rgb) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
const mean = (c: Rgb) => (c[0] + c[1] + c[2]) / 3;

/** c moved toward `toward` just enough to read at 4.5:1 on each of `against`. */
function inkOn(c: Rgb, toward: Rgb, against: Rgb[]): Rgb {
  const reads = (o: Rgb) => against.every((bg) => contrast(o, bg) >= 4.5);
  let out = c;
  for (let p = 0; p <= 1 && !reads(out); p += 0.02) out = mix(c, toward, p);
  return out;
}

/** OKLab lightness, 0 for black and 1 for white. */
function lightness(c: Rgb): number {
  const lin = (v: number) => {
    const x = v / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = [lin(c[0]), lin(c[1]), lin(c[2])];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
}

/** How far c lies past the theme's background, toward black in dark and white in light. */
function depth(c: Rgb, dark: boolean): number {
  const ref = mean(dark ? DARK_BG : LIGHT_BG);
  return dark ? Math.max(0, ref - mean(c)) / ref : Math.max(0, mean(c) - ref) / (255 - ref);
}

const lifted = (c: Rgb, dark: boolean) => mix(c, dark ? WHITE : BLACK, 0.88 * depth(c, dark));

/** base with k of c's hue, c less its own grey. */
function tint(base: Rgb, c: Rgb, k: number): Rgb {
  const g = mean(c);
  return base.map((v, i) => Math.min(255, Math.max(0, v + (c[i] - g) * k))) as unknown as Rgb;
}

/** One of the theme's grounds once c is picked; in dark, lower as c is a dark colour. */
function ground(base: Rgb, c: Rgb, dark: boolean): Rgb {
  if (!dark) return tint(base, c, 0.05);
  const d = Math.max(0, 0.4 - lightness(c)) / 0.4;
  const m = mean(base);
  const out = tint(mix(base, [m, m, m], d), c, 0.08 + d * 0.25);
  const step = d * mean(DARK_BG);
  return out.map((v) => Math.max(0, v - step)) as unknown as Rgb;
}

/** A CSS colour as sRGB channels, or null for one the browser does not take. */
function rgbOf(color: string): Rgb | null {
  const ctx = CSS.supports("color", color) ? document.createElement("canvas").getContext("2d") : null;
  if (!ctx) return null;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
}

/** The text colour on an accent fill: white or near-black, whichever contrasts more, as accentVars picks it. magpie
 * first moves its accent until text reads on it; an accent taken as sent may be a mid tone (#8b5cf6) that neither
 * reaches 4.5:1 on, and gets black. */
export function accentInk(a: Rgb): string {
  const dark = contrast(a, NEAR_BLACK) > contrast(a, WHITE);
  if (contrast(a, dark ? NEAR_BLACK : WHITE) >= 4.5) return dark ? "#14141a" : "#ffffff";
  return "#000000";
}

/** The chosen option's ink and its thumb (--mark, --mark-fill), by accentVars:
 *   light: fill = white.mix(a, 0.12); mark = inkOn(lifted(c), black, lightPick, ground(lightPick, c), fill)
 *   dark:  fill = ground(darkFill, c).mix(a, 0.26); mark = inkOn(lifted(c), white, darkPick, ground(darkPick, c), fill)
 * where c is the colour picked and a the accent magpie draws from it. A page gets only a, so it stands in for c. */
export function accentMarks(a: Rgb, dark: boolean): { mark: string; fill: string } {
  if (dark) {
    const fill = mix(ground(DARK_FILL, a, true), a, 0.26);
    return { mark: hex(inkOn(lifted(a, true), WHITE, [DARK_PICK, ground(DARK_PICK, a, true), fill])), fill: hex(fill) };
  }
  const fill = mix(WHITE, a, 0.12);
  return {
    mark: hex(inkOn(lifted(a, false), BLACK, [LIGHT_PICK, ground(LIGHT_PICK, a, false), fill])),
    fill: hex(fill),
  };
}

/** The root properties a theme's tokens set beyond the tokens themselves; a null value is removed. The ink is derived
 * only when the host sends an accent without one; the marks only for an accent other than magpie's own. */
export function accentVars(tokens: Record<string, string>, dark: boolean): [string, string | null][] {
  const sent = String(tokens.accent ?? "").trim();
  const a = sent ? rgbOf(sent) : null;
  if (!a) {
    return [
      ["--mark", null],
      ["--mark-fill", null],
    ];
  }
  const out: [string, string | null][] = [];
  if (!String(tokens["accent-fg"] ?? "").trim()) out.push(["--magpie-accent-fg", accentInk(a)]);
  const own = rgbOf(dark ? OWN_ACCENT.dark : OWN_ACCENT.light);
  const marks = own && a.every((v, i) => v === own[i]) ? null : accentMarks(a, dark);
  out.push(["--mark", marks?.mark ?? null], ["--mark-fill", marks?.fill ?? null]);
  return out;
}
