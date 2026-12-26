// The report card's pictures, drawn on a canvas: the card itself, one for each thing that stands out, and the wall of
// achievements.
import { addDays, pad2, weekdayOf } from "../shared/days";
import { t } from "../shared/i18n";
import { novelsOf, type ReportCard } from "../shared/reportCard";
import { achievementsOf } from "./achievements";
import { GAP, INNER, type Moment, PAD, type Pen, rolled, SOFT, startPicture } from "./cardPen";
import { CARD_H, CARD_W, type Skin } from "./cardSkins";
import type { PageId, Words } from "./cardWords";
import { fmtAbout, fmtCount, fmtLarge, fmtPct } from "./format";
import { cardText, dateText, type Owner, timeText } from "./reportCardText";

export interface Look {
  /** Whether costs may show. */
  money: boolean;
  skin: Skin;
  owner: Owner;
}

/** By then every part of every picture is in. */
export const REVEAL_MS = 2900;

const HALF = (INNER - GAP) / 2;
const FAINT = "rgba(255,255,255,0.55)";
/** The most weeks a picture shows day by day, the newest ones. */
const WEEKS = 53;

type Draw = (pen: Pen, c: ReportCard, words: Words, look: Look) => void;

export const coverLine = (c: ReportCard): string =>
  t("{n} {n:day|days} of work, {r} {r:request|requests}", { n: fmtCount(c.activeDays), r: fmtCount(c.calls) });

const cover: Draw = (pen, c) => {
  const { ctx, accent } = pen;
  pen.enter(100, () => pen.write(timeText(c), PAD - 6, 432, 300, { weight: 800, color: accent }), {
    rise: 80,
    ms: 900,
  });
  pen.enter(600, () => pen.lines(coverLine(c), PAD, 536, 42, INNER));

  // A skyline with a building for each day, as high as its requests.
  const calls = new Map(c.days.map((d) => [d.day, d.calls]));
  const dates = [c.to];
  while (dates[0] > c.from && dates.length < WEEKS * 7) dates.unshift(addDays(dates[0], -1));
  const most = Math.max(...c.days.map((d) => d.calls));
  const ground = 1296;
  const reach = 600;
  const light = ctx.createLinearGradient(0, ground - reach, 0, ground);
  light.addColorStop(0, accent);
  light.addColorStop(1, "rgba(255,255,255,0.18)");
  const step = CARD_W / dates.length;
  const width = Math.min(96, Math.max(1.5, step - Math.min(8, step * 0.22)));
  dates.forEach((date, i) => {
    const n = calls.get(date);
    const height = (n ? 14 + Math.sqrt(n / most) * (reach - 14) : 4) * pen.at(700 + (i / dates.length) * 1100, 700);
    if (height < 1) return;
    ctx.fillStyle = light;
    ctx.beginPath();
    ctx.roundRect(i * step + (step - width) / 2, ground - height, width, height, [width / 5, width / 5, 0, 0]);
    ctx.fill();
  });
  pen.panel(0, ground, CARD_W, 3, "rgba(255,255,255,0.35)", 0);
};

const summary: Draw = (pen, c, words, { money }) => {
  const { accent } = pen;
  const text = cardText(c, money);
  pen.enter(150, () => pen.badge(words.badge, CARD_W - PAD, 288, 140, "right"), {
    ms: 700,
    from: 0.1,
    rise: 0,
    x: CARD_W - PAD - 70,
    y: 240,
    spring: true,
  });
  // The title lands from above the paper, as a stamp does.
  pen.enter(500, () => pen.write(words.name, PAD, 262, 118, { weight: 800, color: accent, max: INNER - 190 }), {
    ms: 420,
    from: 1.7,
    rise: 0,
    x: PAD + 200,
    y: 230,
  });
  pen.enter(950, () => pen.lines(words.why, PAD, 350, 34, INNER - 180));

  const beside = 372;
  pen.enter(1150, () => {
    pen.panel(PAD, 384, INNER, 212);
    pen.write(text.main.label, PAD + 36, 440, 27, { color: SOFT, max: INNER - beside - 72 });
    const { value } = text.main;
    pen.write(rolled(value, pen.at(1200, 1100)), PAD + 36, 550, 104, {
      weight: 800,
      max: INNER - beside - 72,
      like: value,
    });
    text.beside.forEach((f, i) => {
      const x = CARD_W - PAD - beside + 12;
      const y = 430 + i * 92;
      pen.write(f.label, x, y, 24, { color: SOFT, max: beside - 48 });
      pen.write(rolled(f.value, pen.at(1300, 1000)), x, y + 44, 42, { weight: 700, max: beside - 48, like: f.value });
    });
  });

  const top = 616;
  pen.enter(1300, () => {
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
      const height = Math.max(4, (n / most) * 112 * pen.at(1450 + h * 22, 500));
      const x = PAD + 36 + h * step + 4;
      pen.panel(x, top + 188 - height, step - 8, height, h === c.peakHour ? accent : FAINT, 5);
      if (h % 6 === 0) pen.write(String(h), x, top + 217, 20, { color: SOFT });
    });
  });

  const height = 132;
  text.tiles.slice(0, 6).forEach((f, i) => {
    const x = PAD + (i % 2) * (HALF + GAP);
    const y = 872 + Math.floor(i / 2) * (height + 16);
    pen.enter(1550 + i * 90, () => {
      pen.panel(x, y, HALF, height);
      const room = HALF - 56;
      pen.write(f.label, x + 28, y + 42, 24, { color: SOFT, max: room });
      const note = f.note
        ? pen.write(f.note, x + HALF - 28, y + 98, 23, { color: SOFT, align: "right", max: room * 0.5 })
        : 0;
      pen.write(f.value, x + 28, y + 100, 46, { weight: 700, max: room - (note ? note + 16 : 0) });
    });
  });
};

/**
 * The head of a picture about one thing: what it is, its figure in large type, `counting` as it comes in, and a line
 * about it. `from`: when it starts, for a picture that leads up to it.
 */
function headline(
  pen: Pen,
  what: string,
  figure: string,
  line: string,
  badge: string,
  { from = 0, counting = (p) => rolled(figure, p) }: { from?: number; counting?: (p: number) => string } = {},
): void {
  pen.enter(0, () => pen.write(what, PAD, 212, 34, { color: SOFT, max: INNER - 200 }));
  pen.enter(from + 200, () => {
    const said = counting(pen.at(from + 200, 1100));
    pen.write(said, PAD, 350, 132, { weight: 800, color: pen.accent, max: INNER - 190, like: figure });
  });
  pen.enter(from + 350, () => pen.badge(badge, CARD_W - PAD, 336, 140, "right"), {
    ms: 700,
    from: 0.1,
    rise: 0,
    x: CARD_W - PAD - 70,
    y: 290,
    spring: true,
  });
  pen.enter(from + 750, () => pen.lines(line, PAD, 452, 38, INNER));
}

/** A tile that comes in at `delay` with its figure counting up. */
function tile(pen: Pen, delay: number, label: string, value: string, x: number, y: number, h = 150): void {
  pen.enter(delay, () => pen.tile(label, rolled(value, pen.at(delay, 900)), x, y, HALF, h));
}

const RIGHT = PAD + HALF + GAP;
const asIs = (s: string) => () => s;

/** A time of day at `p` of the way from midnight. */
function clockAt(time: string, p: number): string {
  const [h, m] = time.split(":").map(Number);
  const minutes = Math.round((h * 60 + m) * p);
  return `${pad2(Math.floor(minutes / 60))}:${pad2(minutes % 60)}`;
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
    { counting: (p) => clockAt(c.latest?.time ?? "", p) },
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
    const p = pen.at(500 + h * 45, 600);
    if (p === 0) return;
    const r = inner + (8 + (n / most) * reach) * p;
    ctx.fillStyle = h < 5 ? accent : "rgba(255,255,255,0.32)";
    ctx.beginPath();
    ctx.arc(cx, cy, r, from, to);
    ctx.arc(cx, cy, inner, to, from, true);
    ctx.closePath();
    ctx.fill();
  });
  pen.enter(400, () => {
    for (const [h, x, y] of [
      [0, 0, -62],
      [6, 66, 9],
      [12, 0, 78],
      [18, -66, 9],
    ])
      pen.write(String(h), cx + x, cy + y, 25, { color: SOFT, align: "center" });
  });

  const asleep = c.hours.slice(0, 5).reduce((sum, n) => sum + n, 0);
  tile(pen, 1600, t("Nights past midnight"), t("{n} {n:night|nights}", { n: fmtCount(c.nights) }), PAD, 1136);
  tile(pen, 1700, t("Requests from 0:00 to 5:00"), fmtPct(asleep / c.calls, 0), RIGHT, 1136);
};

const models: Draw = (pen, c, words) => {
  // Counted down from the last, so that the first is told last.
  const turn = (i: number) => 150 + (c.models.length - 1 - i) * 230;
  headline(pen, t("Go-to model"), c.models[0].name, words.lines.models, "👑", {
    from: turn(0) + 100,
    counting: asIs(c.models[0].name),
  });
  const top = c.models[0].share;
  const height = 134;
  c.models.forEach((m, i) => {
    const y = 530 + i * (height + 16);
    pen.enter(turn(i), () => {
      pen.panel(PAD, y, INNER, height);
      pen.write(String(i + 1), PAD + 62, y + 84, 50, { weight: 800, color: i ? SOFT : pen.accent, align: "center" });
      pen.write(m.name, PAD + 124, y + 58, 34, { weight: 600, max: 600 });
      const p = pen.at(turn(i) + 100, 900);
      const share = m.share < 0.01 ? "<1%" : rolled(fmtPct(m.share, 0), p);
      pen.write(share, CARD_W - PAD - 36, y + 58, 34, { weight: 700, align: "right" });
      const room = INNER - 160;
      pen.panel(PAD + 124, y + 84, room, 14, "rgba(255,255,255,0.14)", 7);
      pen.panel(PAD + 124, y + 84, Math.max(14, (m.share / top) * room * p), 14, i ? FAINT : pen.accent, 7);
    });
  });
  const by = c.cost > 0 ? t("By share of the cost at list prices") : t("By share of the requests");
  pen.enter(turn(0) + 400, () => pen.write(by, PAD, 530 + c.models.length * (height + 16) + 24, 23, { color: SOFT }));
};

const day: Draw = (pen, c, words, { money }) => {
  if (!c.busiest) return;
  headline(pen, t("The hardest day"), dateText(c.busiest.day.slice(5)), words.lines.day, "🔥", {
    from: 900,
    counting: asIs(dateText(c.busiest.day.slice(5))),
  });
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
    const height = Math.max(6, (d.calls / most) * 236 * pen.at(200 + i * 50, 600));
    const x = PAD + 36 + i * step + (step - width) / 2;
    pen.panel(x, 850 - height, width, height, d.day === c.busiest?.day ? pen.accent : FAINT, 7);
  });
  pen.write(dateText(near[0].day.slice(5)), PAD + 36, 890, 22, { color: SOFT });
  pen.write(dateText(near[near.length - 1].day.slice(5)), CARD_W - PAD - 36, 890, 22, { color: SOFT, align: "right" });

  const costs = money && c.cost > 0;
  tile(pen, 1500, t("Requests that day"), fmtCount(c.busiest.calls), PAD, 940, 160);
  tile(
    pen,
    1600,
    costs ? t("Worth at API list prices") : t("Of all the requests"),
    costs ? fmtAbout(c.busiest.cost) : fmtPct(c.busiest.calls / c.calls, 0),
    RIGHT,
    940,
    160,
  );
  if (!c.costliest) return;
  const big = costs ? fmtAbout(c.costliest.cost) : fmtCount(c.costliest.calls);
  tile(pen, 1700, costs ? t("The costliest session") : t("Requests of the biggest session"), big, PAD, 1120, 160);
  tile(pen, 1800, t("Its subagents"), fmtCount(c.costliest.subagents), RIGHT, 1120, 160);
};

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
      const left = x + 2;
      const over = y + d * cell + 2;
      const size = cell - 4;
      pen.panel(left, over, size, size, "rgba(255,255,255,0.1)", cell / 6);
      if (!n) continue;
      // The days light up in the order they were worked.
      const lit = () => pen.panel(left, over, size, size, pen.accent, cell / 6);
      pen.faded(0.3 + 0.7 * Math.min(1, n / most), () =>
        pen.enter(500 + ((i * 7 + d) / (mondays.length * 7)) * 1500, lit, {
          ms: 380,
          rise: 0,
          from: 0.2,
          x: left + size / 2,
          y: over + size / 2,
          spring: true,
        }),
      );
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
      const x = PAD + 24 + k * step;
      pen.enter(
        500 + (i / books) * 1500,
        () => {
          pen.faded(0.85, () => pen.panel(x + 2, floor - height, step - 5, height, tints[(i * 7) % 5], 5));
          pen.panel(x + 8, floor - height + 18, step - 17, 5, "rgba(30,27,75,0.35)", 2);
        },
        { ms: 380, rise: -70 },
      );
    }
    pen.panel(PAD, floor, INNER, 12, "rgba(255,255,255,0.28)", 6);
  }
  const scale =
    novels > 1
      ? t("Each book is {n} {n:copy|copies} of War and Peace", { n: fmtCount(each) })
      : t("Less than two copies of War and Peace");
  pen.enter(1500, () => pen.write(scale, PAD, 1118, 24, { color: SOFT }));
  tile(pen, 1700, t("Requests"), fmtCount(c.calls), PAD, 1148);
  tile(pen, 1800, t("Sessions"), fmtCount(c.sessions), RIGHT, 1148);
};

const COLS = 3;

const wall: Draw = (pen, c, _words, { money }) => {
  const { ctx, accent } = pen;
  const all = achievementsOf(c, money);
  const earned = all.filter((a) => a.earned);

  const turn = (i: number) => 400 + i * 150;
  const lit = earned.filter((_, i) => pen.time >= turn(i)).length;
  const count = pen.write(String(lit), PAD, 268, 138, { weight: 800, color: accent });
  pen.write(t("of {n} achievements", { n: all.length }), PAD + count + 22, 264, 44, { weight: 600, max: 600 });
  const next = all.filter((a) => !a.earned).sort((x, y) => y.progress - x.progress)[0];
  const ahead = next
    ? t("Almost there: {name}, {note}", { name: next.name, note: next.note })
    : t("That is all of them. Nothing left to earn");
  pen.enter(turn(earned.length), () => pen.write(ahead, PAD, 330, 31, { color: SOFT }));

  const width = (INNER - (COLS - 1) * GAP) / COLS;
  const height = 222;
  const room = width - 48;
  // The earned ones first, each group in its own order. All are dark at first, and the earned ones light up.
  [...earned, ...all.filter((a) => !a.earned)].forEach((a, i) => {
    const x = PAD + (i % COLS) * (width + GAP);
    const y = 372 + Math.floor(i / COLS) * (height + 16);
    if (a.earned && pen.time < turn(i)) {
      pen.panel(x, y, width, height, "rgba(255,255,255,0.06)");
      return;
    }
    const face = () => {
      pen.panel(x, y, width, height, a.earned ? "rgba(255,255,255,0.16)" : "rgba(255,255,255,0.06)");
      if (a.earned) {
        ctx.strokeStyle = accent;
        ctx.lineWidth = 2.5;
        ctx.stroke();
      }
      pen.faded(a.earned ? 1 : 0.35, () => pen.badge(a.badge, x + 22, y + 82, 60));
      pen.faded(a.earned ? 1 : 0.7, () => {
        pen.write(a.name, x + 24, y + 136, 32, { weight: 700, max: room });
        pen.write(a.note, x + 24, y + 176, 24, { color: a.earned ? accent : SOFT, max: room });
      });
      if (a.earned) return;
      pen.panel(x + 24, y + 194, room, 6, "rgba(255,255,255,0.16)", 3);
      if (a.progress > 0) pen.panel(x + 24, y + 194, room * a.progress, 6, "rgba(255,255,255,0.6)", 3);
    };
    if (a.earned) pen.enter(turn(i), face, { ms: 420, rise: 0, from: 1.25, x: x + width / 2, y: y + height / 2 });
    else face();
  });
};

const DRAW: Record<PageId, Draw> = { cover, card: summary, night, models, day, calendar, words: written, wall };

/** Draws a picture, by default as it leaves the page: whole and signed. It needs penReady(). */
export function drawPage(
  canvas: HTMLCanvasElement,
  page: PageId,
  card: ReportCard,
  words: Words,
  look: Look,
  moment: Moment = { time: Number.POSITIVE_INFINITY, signed: true },
): void {
  const pen = startPicture(canvas, card, look.skin, look.owner, words.byAi.includes(page), moment);
  if (pen) DRAW[page](pen, card, words, look);
}

/** The pictures under one another as a single one. */
export function drawLong(pages: readonly PageId[], card: ReportCard, words: Words, look: Look): HTMLCanvasElement {
  const long = document.createElement("canvas");
  long.width = CARD_W;
  long.height = CARD_H * pages.length;
  const one = document.createElement("canvas");
  for (const [i, page] of pages.entries()) {
    drawPage(one, page, card, words, look);
    long.getContext("2d")?.drawImage(one, 0, i * CARD_H);
  }
  return long;
}

export function cardPng(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
}
