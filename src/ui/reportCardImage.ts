// The report card's pictures, drawn on a canvas: the card itself, one for each thing that stands out, and the wall of
// achievements.
import { addDays, weekdayOf } from "../shared/days";
import { t } from "../shared/i18n";
import { novelsOf, type ReportCard } from "../shared/reportCard";
import { achievementsOf } from "./achievements";
import { CARD_H, CARD_W, GAP, INNER, PAD, type Pen, type SkinId, SOFT, startPicture } from "./cardPen";
import type { PageId, Words } from "./cardWords";
import { fmtAbout, fmtCount, fmtLarge, fmtPct } from "./format";
import { cardText, dateText } from "./reportCardText";

export interface Look {
  /** Whether costs may show. */
  money: boolean;
  skin: SkinId;
}

const HALF = (INNER - GAP) / 2;
const FAINT = "rgba(255,255,255,0.55)";

type Draw = (pen: Pen, c: ReportCard, words: Words, look: Look) => void;

const summary: Draw = (pen, c, words, { money }) => {
  const { accent } = pen;
  const text = cardText(c, money);
  pen.write(words.name, PAD, 262, 118, { weight: 800, color: accent, max: INNER - 190 });
  pen.badge(words.badge, CARD_W - PAD, 288, 140, "right");
  pen.lines(words.why, PAD, 350, 34, INNER - 180);

  const beside = 372;
  pen.panel(PAD, 384, INNER, 212);
  pen.write(text.main.label, PAD + 36, 440, 27, { color: SOFT, max: INNER - beside - 72 });
  pen.write(text.main.value, PAD + 36, 550, 104, { weight: 800, max: INNER - beside - 72 });
  text.beside.forEach((f, i) => {
    const x = CARD_W - PAD - beside + 12;
    const y = 430 + i * 92;
    pen.write(f.label, x, y, 24, { color: SOFT, max: beside - 48 });
    pen.write(f.value, x, y + 44, 42, { weight: 700, max: beside - 48 });
  });

  const top = 616;
  pen.panel(PAD, top, INNER, 236);
  pen.write(text.hours.title, PAD + 36, top + 50, 27, { color: SOFT, max: 480 });
  pen.write(text.hours.peak, CARD_W - PAD - 36, top + 50, 27, {
    weight: 600,
    color: accent,
    align: "right",
    max: 340,
  });
  const most = Math.max(1, ...c.hours);
  const step = (INNER - 72) / 24;
  c.hours.forEach((n, h) => {
    const height = Math.max(4, (n / most) * 112);
    const x = PAD + 36 + h * step + 4;
    pen.panel(x, top + 188 - height, step - 8, height, h === c.peakHour ? accent : FAINT, 5);
    if (h % 6 === 0) pen.write(String(h), x, top + 217, 20, { color: SOFT });
  });

  const height = 132;
  text.tiles.slice(0, 6).forEach((f, i) => {
    const x = PAD + (i % 2) * (HALF + GAP);
    const y = 872 + Math.floor(i / 2) * (height + 16);
    pen.panel(x, y, HALF, height);
    const room = HALF - 56;
    pen.write(f.label, x + 28, y + 42, 24, { color: SOFT, max: room });
    const note = f.note
      ? pen.write(f.note, x + HALF - 28, y + 98, 23, { color: SOFT, align: "right", max: room * 0.5 })
      : 0;
    pen.write(f.value, x + 28, y + 100, 46, { weight: 700, max: room - (note ? note + 16 : 0) });
  });
};

/** The head of a picture about one thing: what it is, its figure in large type and a line about it. */
function headline(pen: Pen, what: string, figure: string, line: string, badge: string): void {
  pen.write(what, PAD, 212, 34, { color: SOFT, max: INNER - 200 });
  pen.write(figure, PAD, 350, 132, { weight: 800, color: pen.accent, max: INNER - 190 });
  pen.badge(badge, CARD_W - PAD, 336, 140, "right");
  pen.lines(line, PAD, 452, 38, INNER);
}

const night: Draw = (pen, c, words) => {
  if (!c.latest) return;
  const { ctx, accent } = pen;
  headline(
    pen,
    t("The latest night: {date}", { date: dateText(c.latest.day) }),
    c.latest.time,
    words.lines.night,
    "🌙",
  );

  // The day as a clock of 24 hours, midnight at the top, each hour as long as its requests.
  const cx = CARD_W / 2;
  const cy = 800;
  const inner = 96;
  const reach = 172;
  const most = Math.max(1, ...c.hours);
  c.hours.forEach((n, h) => {
    const from = ((h + 0.12) / 24) * 2 * Math.PI - Math.PI / 2;
    const to = ((h + 0.88) / 24) * 2 * Math.PI - Math.PI / 2;
    const r = inner + 8 + (n / most) * reach;
    ctx.fillStyle = h < 5 ? accent : "rgba(255,255,255,0.32)";
    ctx.beginPath();
    ctx.arc(cx, cy, r, from, to);
    ctx.arc(cx, cy, inner, to, from, true);
    ctx.closePath();
    ctx.fill();
  });
  for (const [h, x, y] of [
    [0, 0, -62],
    [6, 66, 9],
    [12, 0, 78],
    [18, -66, 9],
  ])
    pen.write(String(h), cx + x, cy + y, 25, { color: SOFT, align: "center" });

  const asleep = c.hours.slice(0, 5).reduce((sum, n) => sum + n, 0);
  pen.tile(t("Nights past midnight"), t("{n} {n:night|nights}", { n: fmtCount(c.nights) }), PAD, 1136, HALF);
  pen.tile(t("Requests from 0:00 to 5:00"), fmtPct(asleep / c.calls, 0), PAD + HALF + GAP, 1136, HALF);
};

const models: Draw = (pen, c, words) => {
  headline(pen, t("Go-to model"), c.models[0].name, words.lines.models, "👑");
  const top = c.models[0].share;
  const height = 134;
  c.models.forEach((m, i) => {
    const y = 530 + i * (height + 16);
    pen.panel(PAD, y, INNER, height);
    pen.write(String(i + 1), PAD + 62, y + 84, 50, { weight: 800, color: i ? SOFT : pen.accent, align: "center" });
    pen.write(m.name, PAD + 124, y + 58, 34, { weight: 600, max: 600 });
    const share = m.share < 0.01 ? "<1%" : fmtPct(m.share, 0);
    pen.write(share, CARD_W - PAD - 36, y + 58, 34, { weight: 700, align: "right" });
    const room = INNER - 160;
    pen.panel(PAD + 124, y + 84, room, 14, "rgba(255,255,255,0.14)", 7);
    pen.panel(PAD + 124, y + 84, Math.max(14, (m.share / top) * room), 14, i ? FAINT : pen.accent, 7);
  });
  const by = c.cost > 0 ? t("By share of the cost at list prices") : t("By share of the requests");
  pen.write(by, PAD, 530 + c.models.length * (height + 16) + 24, 23, { color: SOFT });
};

const day: Draw = (pen, c, words, { money }) => {
  if (!c.busiest) return;
  headline(pen, t("The hardest day"), dateText(c.busiest.day.slice(5)), words.lines.day, "🔥");
  // The two weeks up to that day and the days after it, so that it stands out from its own time.
  const at = c.days.findIndex((d) => d.day === c.busiest?.day);
  const from = Math.max(0, Math.min(at - 14, c.days.length - 21));
  const near = c.days.slice(from, from + 21);
  const most = Math.max(...near.map((d) => d.calls));
  pen.panel(PAD, 520, INNER, 396);
  pen.write(t("Requests by day"), PAD + 36, 574, 27, { color: SOFT });
  const step = (INNER - 72) / near.length;
  const width = Math.min(step - 8, 60);
  near.forEach((d, i) => {
    const height = Math.max(6, (d.calls / most) * 236);
    const x = PAD + 36 + i * step + (step - width) / 2;
    pen.panel(x, 850 - height, width, height, d.day === c.busiest?.day ? pen.accent : FAINT, 7);
  });
  pen.write(dateText(near[0].day.slice(5)), PAD + 36, 890, 22, { color: SOFT });
  pen.write(dateText(near[near.length - 1].day.slice(5)), CARD_W - PAD - 36, 890, 22, { color: SOFT, align: "right" });

  const costs = money && c.cost > 0;
  pen.tile(t("Requests that day"), fmtCount(c.busiest.calls), PAD, 940, HALF, 160);
  pen.tile(
    costs ? t("Worth at API list prices") : t("Of all the requests"),
    costs ? fmtAbout(c.busiest.cost) : fmtPct(c.busiest.calls / c.calls, 0),
    PAD + HALF + GAP,
    940,
    HALF,
    160,
  );
  if (!c.costliest) return;
  const big = costs ? fmtAbout(c.costliest.cost) : fmtCount(c.costliest.calls);
  pen.tile(costs ? t("The costliest session") : t("Requests of the biggest session"), big, PAD, 1120, HALF, 160);
  pen.tile(t("Its subagents"), fmtCount(c.costliest.subagents), PAD + HALF + GAP, 1120, HALF, 160);
};

/** The most weeks the calendar shows, the newest ones. */
const WEEKS = 53;

const calendar: Draw = (pen, c, words) => {
  headline(pen, t("Work calendar"), t("{n} {n:day|days}", { n: fmtCount(c.activeDays) }), words.lines.calendar, "💪");
  const calls = new Map(c.days.map((d) => [d.day, d.calls]));
  const last = addDays(c.to, -weekdayOf(c.to));
  const mondays = [last];
  while (mondays[0] > c.from && mondays.length < WEEKS) mondays.unshift(addDays(mondays[0], -7));
  // Weeks as columns, in as many rows of weeks as make the squares largest.
  const top = 530;
  const room = 730;
  const label = 40;
  let bands = 1;
  let cell = 0;
  for (let n = 1; n <= 5; n++) {
    const size = Math.min(INNER / Math.ceil(mondays.length / n), (room / n - label) / 7, 92);
    if (size > cell) [bands, cell] = [n, size];
  }
  const columns = Math.ceil(mondays.length / bands);
  const most = [...calls.values()].sort((x, y) => x - y)[Math.floor(calls.size * 0.9)] || 1;
  mondays.forEach((monday, i) => {
    const x = PAD + (INNER - columns * cell) / 2 + (i % columns) * cell;
    const y = top + Math.floor(i / columns) * (7 * cell + label) + label;
    const month = addDays(monday, 6).slice(0, 7);
    const before = addDays(monday, -1).slice(0, 7);
    if (i % columns === 0 || month !== before)
      if (i % columns === 0 || i % columns < columns - 1 || cell > 50)
        pen.write(month.slice(i ? 5 : 2).replace("-", "."), x + 2, y - 12, 21, { color: SOFT, max: cell * 2 });
    for (let d = 0; d < 7; d++) {
      const date = addDays(monday, d);
      if (date < c.from || date > c.to) continue;
      const n = calls.get(date) ?? 0;
      pen.ctx.globalAlpha = n ? 0.3 + 0.7 * Math.min(1, n / most) : 1;
      pen.panel(x + 2, y + d * cell + 2, cell - 4, cell - 4, n ? pen.accent : "rgba(255,255,255,0.1)", cell / 6);
      pen.ctx.globalAlpha = 1;
    }
  });
};

const written: Draw = (pen, c, words) => {
  const figure = t("{n} tokens", { n: fmtLarge(c.output) });
  headline(pen, t("The AI wrote for you"), figure, words.lines.words, "✍️");
  // A shelf of the novels it would fill.
  const novels = novelsOf(c.output);
  const SHELVES = 3;
  const each = Math.max(1, Math.ceil(novels / (24 * SHELVES)));
  const books = Math.max(1, Math.round(novels / each));
  const perShelf = Math.ceil(books / SHELVES);
  const tints = [pen.accent, "#ffffff", "#c7d2fe", "#fbcfe8", "#bae6fd"];
  const step = Math.min(64, (INNER - 48) / perShelf);
  for (let shelf = 0; shelf < SHELVES; shelf++) {
    const floor = 690 + shelf * 190;
    for (let k = 0; k < perShelf && shelf * perShelf + k < books; k++) {
      const i = shelf * perShelf + k;
      const height = 118 + ((i * 37) % 43);
      pen.ctx.globalAlpha = 0.85;
      pen.panel(PAD + 24 + k * step + 2, floor - height, step - 5, height, tints[(i * 7) % 5], 5);
      pen.ctx.globalAlpha = 1;
      pen.panel(PAD + 24 + k * step + 8, floor - height + 18, step - 17, 5, "rgba(30,27,75,0.35)", 2);
    }
    pen.panel(PAD, floor, INNER, 12, "rgba(255,255,255,0.28)", 6);
  }
  const scale =
    novels > 1
      ? t("Each book is {n} {n:copy|copies} of War and Peace", { n: fmtCount(each) })
      : t("Less than two copies of War and Peace");
  pen.write(scale, PAD, 1118, 24, { color: SOFT });
  pen.tile(t("Requests"), fmtCount(c.calls), PAD, 1148, HALF);
  pen.tile(t("Sessions"), fmtCount(c.sessions), PAD + HALF + GAP, 1148, HALF);
};

const COLS = 3;

const wall: Draw = (pen, c, _words, { money }) => {
  const { ctx, accent } = pen;
  const all = achievementsOf(c, money);
  const earned = all.filter((a) => a.earned);

  const count = pen.write(String(earned.length), PAD, 268, 138, { weight: 800, color: accent });
  pen.write(t("of {n} achievements", { n: all.length }), PAD + count + 22, 264, 44, { weight: 600, max: 600 });
  const next = all.filter((a) => !a.earned).sort((x, y) => y.progress - x.progress)[0];
  const ahead = next
    ? t("Next up: {name}, {note}", { name: next.name, note: next.note })
    : t("Every one of them earned");
  pen.write(ahead, PAD, 330, 31, { color: SOFT });

  const width = (INNER - (COLS - 1) * GAP) / COLS;
  const height = 222;
  // The earned ones first, each group in its own order.
  [...earned, ...all.filter((a) => !a.earned)].forEach((a, i) => {
    const x = PAD + (i % COLS) * (width + GAP);
    const y = 372 + Math.floor(i / COLS) * (height + 16);
    pen.panel(x, y, width, height, a.earned ? "rgba(255,255,255,0.16)" : "rgba(255,255,255,0.06)");
    if (a.earned) {
      ctx.strokeStyle = accent;
      ctx.lineWidth = 2.5;
      ctx.stroke();
    }
    const room = width - 48;
    ctx.globalAlpha = a.earned ? 1 : 0.35;
    pen.badge(a.badge, x + 22, y + 82, 60);
    ctx.globalAlpha = a.earned ? 1 : 0.7;
    pen.write(a.name, x + 24, y + 136, 32, { weight: 700, max: room });
    pen.write(a.note, x + 24, y + 176, 24, { color: a.earned ? accent : SOFT, max: room });
    ctx.globalAlpha = 1;
    if (!a.earned) {
      pen.panel(x + 24, y + 194, room, 6, "rgba(255,255,255,0.16)", 3);
      if (a.progress > 0) pen.panel(x + 24, y + 194, room * a.progress, 6, "rgba(255,255,255,0.6)", 3);
    }
  });
};

const DRAW: Record<PageId, Draw> = { card: summary, night, models, day, calendar, words: written, wall };

export async function drawPage(
  canvas: HTMLCanvasElement,
  page: PageId,
  card: ReportCard,
  words: Words,
  look: Look,
): Promise<void> {
  const pen = await startPicture(canvas, card, look.skin, words.byAi.includes(page));
  if (pen) DRAW[page](pen, card, words, look);
}

/** The pictures under one another as a single one. */
export async function drawLong(
  pages: readonly PageId[],
  card: ReportCard,
  words: Words,
  look: Look,
): Promise<HTMLCanvasElement> {
  const long = document.createElement("canvas");
  long.width = CARD_W;
  long.height = CARD_H * pages.length;
  const one = document.createElement("canvas");
  for (const [i, page] of pages.entries()) {
    await drawPage(one, page, card, words, look);
    long.getContext("2d")?.drawImage(one, 0, i * CARD_H);
  }
  return long;
}

export function cardPng(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
}
