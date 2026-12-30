// The page's colors as a drawing outside its styles needs them, each worked out to one value.

export interface Inks {
  dark: boolean;
  card: string;
  fg: string;
  muted: string;
  /** Behind a box's text, its line, and behind a note's. */
  fill: string;
  edge: string;
  soft: string;
  font: string;
}

export interface DrawnDiagram {
  svg: string;
  width: number;
  height: number;
}

const WANTED = {
  card: "var(--card)",
  fg: "var(--fg)",
  muted: "var(--muted)",
  fill: "color-mix(in srgb, var(--accent) 7%, var(--card))",
  edge: "color-mix(in srgb, var(--accent) 45%, var(--card))",
  soft: "color-mix(in srgb, var(--amber) 14%, var(--card))",
};

export function pageInks(): Inks {
  const probe = document.createElement("span");
  document.body.append(probe);
  const dot = document.createElement("canvas");
  dot.width = 1;
  dot.height = 1;
  const pen = dot.getContext("2d", { willReadFrequently: true });
  const hex = (color: string): string => {
    probe.style.color = color;
    if (!pen) return "#808080";
    pen.fillStyle = getComputedStyle(probe).color;
    pen.fillRect(0, 0, 1, 1);
    const [r, g, b] = pen.getImageData(0, 0, 1, 1).data;
    return `#${[r, g, b].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
  };
  const colors = Object.fromEntries(Object.entries(WANTED).map(([k, v]) => [k, hex(v)])) as Record<
    keyof typeof WANTED,
    string
  >;
  const font = getComputedStyle(document.body).fontFamily;
  probe.remove();
  const [r, g, b] = [1, 3, 5].map((k) => Number.parseInt(colors.card.slice(k, k + 2), 16));
  return { ...colors, font, dark: 0.3 * r + 0.6 * g + 0.1 * b < 128 };
}
