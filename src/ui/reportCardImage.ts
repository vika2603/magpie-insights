// The report card's pictures, drawn on a canvas: the card itself, one for each thing that stands out, and the wall of
// achievements.
import type { CardIcon } from "../shared/cardIcons";
import { addDays, pad2, weekdayOf } from "../shared/days";
import { t } from "../shared/i18n";
import { HOME_NAME, type LinePage, novelsOf, type ReportCard } from "../shared/reportCard";
import { achievementsOf } from "./achievements";
import { GAP, INNER, type Moment, PAD, type Pen, rolled, SOFT, startPicture } from "./cardPen";
import { CARD_H, CARD_W, type Skin } from "./cardSkins";
import { boxSpot, hourSpot, ringPart, type Spot } from "./cardSpots";
import type { PageId, Words } from "./cardWords";
import { fmtAbout, fmtCount, fmtLarge, fmtPct } from "./format";
import { cardText, dateText, type Owner, timeText } from "./reportCardText";

export interface Look {
  /** Whether costs may show. */
  money: boolean;
  skin: Skin;
  owner: Owner;
  /** Whether projects and sessions go by their names. */
  names: boolean;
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

const requestsText = (n: number): string => t("{n} {n:request|requests}", { n: fmtCount(n) });

/** What a day's bar or square says. */
const dayTold = (day: string, n: number, most: number) => ({
  title: dateText(day),
  text: n ? requestsText(n) : t("A day off"),
  level: n / most,
});

const hourTold = (c: ReportCard, h: number) => ({
  title: `${pad2(h)}:00 – ${pad2(h + 1)}:00`,
  text: `${requestsText(c.hours[h])} · ${fmtPct(c.hours[h] / c.calls)}`,
  level: c.hours[h] / Math.max(1, ...c.hours),
});

/** Writes a picture's line; a click has this page say another, where the line is its own. */
function spoken(pen: Pen, line: string, bottom: number, size: number, max: number, own: boolean): void {
  const { width, height } = pen.lines(line, PAD, bottom, size, max);
  if (own)
    pen.spot(
      boxSpot([PAD - 16, bottom - height, width + 32, height + size * 0.45], 14, {
        hint: t("Click for another line"),
        act: { to: "line" },
      }),
    );
}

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
    const x = i * step + (step - width) / 2;
    ctx.fillStyle = light;
    ctx.beginPath();
    ctx.roundRect(x, ground - height, width, height, [width / 5, width / 5, 0, 0]);
    ctx.fill();
    pen.spot(
      boxSpot([x, ground - height, width, height], width / 5, dayTold(date, n ?? 0, most), [
        i * step,
        ground - reach,
        step,
        reach,
      ]),
    );
  });
  pen.panel(0, ground, CARD_W, 3, "rgba(255,255,255,0.35)", 0);
};

const summary: Draw = (pen, c, words, { money }) => {
  const { accent } = pen;
  const text = cardText(c, money);
  const own = !words.byAi.includes("card");
  pen.enter(150, () => pen.badge(words.badge, CARD_W - PAD - 140, 168, 140), {
    ms: 700,
    from: 0.1,
    rise: 0,
    x: CARD_W - PAD - 70,
    y: 240,
    spring: true,
  });
  // The title lands from above the paper, as a stamp does.
  pen.enter(
    500,
    () => {
      const width = pen.write(words.name, PAD, 262, 118, { weight: 800, color: accent, max: INNER - 190 });
      if (own)
        pen.spot(
          boxSpot([PAD - 16, 148, width + 32, 146], 18, {
            hint: t("Click to pick another from the achievements"),
            act: { to: "wall" },
          }),
        );
    },
    { ms: 420, from: 1.7, rise: 0, x: PAD + 200, y: 230 },
  );
  pen.enter(950, () => spoken(pen, words.why, 350, 34, INNER - 180, own));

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
      pen.spot(boxSpot([x, top + 188 - height, step - 8, height], 5, hourTold(c, h), [x - 4, top + 66, step, 160]));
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
  words: Words,
  page: LinePage,
  badge: CardIcon,
  {
    from = 0,
    counting = (p) => rolled(figure, p),
    title,
  }: {
    from?: number;
    counting?: (p: number) => string;
    /** The figure is a title of any length, for two lines of smaller type. */
    title?: boolean;
  } = {},
): void {
  pen.enter(0, () => pen.write(what, PAD, 212, 34, { color: SOFT, max: INNER - 200 }));
  pen.enter(from + 200, () => {
    if (title) {
      const cut = pen.cut(figure, 58, 800, 2 * (INNER - 190) - 60);
      pen.lines(cut, PAD, 356, 58, INNER - 190, { weight: 800, color: pen.accent });
      return;
    }
    const said = counting(pen.at(from + 200, 1100));
    pen.write(said, PAD, 350, 132, { weight: 800, color: pen.accent, max: INNER - 190, like: figure });
  });
  pen.enter(from + 350, () => pen.badge(badge, CARD_W - PAD - 140, 220, 140), {
    ms: 700,
    from: 0.1,
    rise: 0,
    x: CARD_W - PAD - 70,
    y: 290,
    spring: true,
  });
  pen.enter(from + 750, () => spoken(pen, words.lines[page], 452, 38, INNER, !words.byAi.includes(page)));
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
    words,
    "night",
    "moon",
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
    const shape = ringPart(cx, cy, inner, inner + (8 + (n / most) * reach) * p, from, to);
    ctx.fillStyle = h < 5 ? accent : "rgba(255,255,255,0.32)";
    ctx.fill(new Path2D(shape));
    pen.spot(hourSpot(cx, cy, inner, inner + reach + 8, h, shape, hourTold(c, h)));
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

interface Ranked {
  name: string;
  /** What it is ranked by, as its bar shows it. */
  amount: number;
  value: string;
  /** What it says when pointed at. */
  told: string;
}
const RANK_TOP = 530;
const RANK_STEP = 150;

/** When place `i` of a ranking comes in: counted down from the last, so that the first is told last. */
const rankTurn = (rows: readonly Ranked[], i: number): number => 150 + (rows.length - 1 - i) * 230;

/** Draws a ranking; the y it ends at. */
function ranking(pen: Pen, rows: readonly Ranked[]): number {
  const height = RANK_STEP - 16;
  rows.forEach((row, i) => {
    const y = RANK_TOP + i * RANK_STEP;
    const turn = rankTurn(rows, i);
    pen.enter(turn, () => {
      pen.panel(PAD, y, INNER, height);
      pen.write(String(i + 1), PAD + 62, y + 84, 50, { weight: 800, color: i ? SOFT : pen.accent, align: "center" });
      const p = pen.at(turn + 100, 900);
      const room = INNER - 160;
      const value = pen.write(rolled(row.value, p), CARD_W - PAD - 36, y + 58, 34, {
        weight: 700,
        align: "right",
        like: row.value,
      });
      pen.write(pen.cut(row.name, 34, 600, room - value - 28), PAD + 124, y + 58, 34, { weight: 600 });
      pen.panel(PAD + 124, y + 84, room, 14, "rgba(255,255,255,0.14)", 7);
      const reached = row.amount / rows[0].amount;
      pen.panel(PAD + 124, y + 84, Math.max(14, reached * room * p), 14, i ? FAINT : pen.accent, 7);
      pen.spot(boxSpot([PAD, y, INNER, height], 28, { title: row.name, text: row.told, level: reached }));
    });
  });
  return RANK_TOP + rows.length * RANK_STEP;
}

const shareText = (share: number): string => (share < 0.01 ? "<1%" : fmtPct(share, 0));
/** A share, with what it is worth where costs may show. */
const worthText = (c: ReportCard, share: number, money: boolean): string =>
  money && c.cost > 0 ? `${fmtAbout(share * c.cost)} · ${fmtPct(share)}` : fmtPct(share);
const daysText = (n: number): string => t("{n} {n:day|days}", { n: fmtCount(n) });

const models: Draw = (pen, c, words, { money }) => {
  const rows = c.models.map((m) => ({
    name: m.name,
    amount: m.share,
    value: shareText(m.share),
    told: worthText(c, m.share, money),
  }));
  const from = rankTurn(rows, 0) + 100;
  headline(pen, t("Go-to model"), c.models[0].name, words, "models", "crown", {
    from,
    counting: asIs(c.models[0].name),
  });
  const end = ranking(pen, rows);
  const by = c.cost > 0 ? t("By share of the cost at list prices") : t("By share of the requests");
  pen.enter(from + 300, () => pen.write(by, PAD, end + 24, 23, { color: SOFT }));
};

const partner: Draw = (pen, c, words, { money }) => {
  const rows = c.agents.slice(0, 4).map((a) => ({
    name: a.name,
    amount: a.share,
    value: shareText(a.share),
    told: worthText(c, a.share, money),
  }));
  const from = rankTurn(rows, 0) + 100;
  headline(pen, t("Go-to agent"), c.agents[0].name, words, "partner", "robot", {
    from,
    counting: asIs(c.agents[0].name),
  });
  const end = ranking(pen, rows) + 18;
  tile(pen, from + 400, t("Agents used"), fmtCount(c.agentCount), PAD, end);
  tile(pen, from + 500, t("Subagents sent out"), fmtCount(c.subagents), RIGHT, end);
};

const projectName = (name: string, i: number, names: boolean): string => {
  if (!names) return t("Project {n}", { n: i + 1 });
  return name === HOME_NAME ? t("Home folder") : name;
};

const project: Draw = (pen, c, words, { money, names }) => {
  const rows = c.projects.map((x, i) => ({
    name: projectName(x.name, i, names),
    amount: x.calls,
    value: requestsText(x.calls),
    told: daysText(x.days) + (money && x.cost > 0 ? ` · ${fmtAbout(x.cost)}` : ""),
  }));
  const from = rankTurn(rows, 0) + 100;
  headline(pen, t("Main project"), rows[0].name, words, "project", "folder", { from, counting: asIs(rows[0].name) });
  const end = ranking(pen, rows) + 18;
  tile(pen, from + 400, t("First on record"), dateText(c.projects[0].first), PAD, end);
  if (names && c.nightProject)
    tile(pen, from + 500, t("Open the most after midnight"), projectName(c.nightProject, 0, true), RIGHT, end);
  else tile(pen, from + 500, t("Days on it"), daysText(c.projects[0].days), RIGHT, end);
};

const repeat: Draw = (pen, c, words, { names }) => {
  const rows = c.repeats.map((s, i) => ({
    name: (names && s.name) || t("Session {n}", { n: i + 1 }),
    amount: s.calls,
    value: requestsText(s.calls),
    told: t("{n} {n:day|days}, the first on {date}", { n: fmtCount(s.days), date: dateText(s.first) }),
  }));
  const from = rankTurn(rows, 0) + 100;
  // A session without a title goes by its requests: its place in the ranking says nothing.
  const title = names && c.repeats[0].name;
  headline(pen, t("On repeat"), title || rows[0].value, words, "repeat", "disc", { from, title: Boolean(title) });
  const end = ranking(pen, rows) + 18;
  tile(
    pen,
    from + 400,
    t("Requests a day in it"),
    fmtCount(Math.round(c.repeats[0].calls / c.repeats[0].days)),
    PAD,
    end,
  );
  tile(pen, from + 500, t("Sessions in all"), fmtCount(c.sessions), RIGHT, end);
};

const day: Draw = (pen, c, words, { money }) => {
  if (!c.busiest) return;
  headline(pen, t("The hardest day"), dateText(c.busiest.day.slice(5)), words, "day", "flame", {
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
    pen.spot(
      boxSpot([x, 850 - height, width, height], 7, dayTold(d.day, d.calls, most), [
        PAD + 36 + i * step,
        600,
        step,
        262,
      ]),
    );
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
  headline(
    pen,
    t("Work calendar"),
    t("{n} {n:day|days}", { n: fmtCount(c.activeDays) }),
    words,
    "calendar",
    "calendar",
  );
  const calls = new Map(c.days.map((d) => [d.day, d.calls]));
  const busiest = Math.max(1, ...calls.values());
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
      pen.spot(boxSpot([left, over, size, size], cell / 6, dayTold(date, n, busiest), [x, y + d * cell, cell, cell]));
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
  headline(pen, t("The AI wrote for you"), figure, words, "words", "quill");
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

const wall: Draw = (pen, c, words, { money }) => {
  const { ctx, accent } = pen;
  const all = achievementsOf(c, money);
  const own = !words.byAi.includes("card");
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
      pen.faded(a.earned ? 1 : 0.4, () => pen.badge(a.badge, x + 20, y + 22, 68, a.earned ? accent : "#fff"));
      pen.faded(a.earned ? 1 : 0.7, () => {
        pen.write(a.name, x + 24, y + 136, 32, { weight: 700, max: room });
        pen.write(a.note, x + 24, y + 176, 24, { color: a.earned ? accent : SOFT, max: room });
      });
      if (a.earned) return;
      pen.panel(x + 24, y + 194, room, 6, "rgba(255,255,255,0.16)", 3);
      if (a.progress > 0) pen.panel(x + 24, y + 194, room * a.progress, 6, "rgba(255,255,255,0.6)", 3);
    };
    const worn = own && a.name === words.name;
    const wearable = own && a.earned && !worn;
    let hint: string | undefined;
    if (wearable) hint = t("Click to make it your title");
    else if (worn) hint = t("Your title now");
    if (a.progress > 0)
      pen.spot(
        boxSpot([x, y, width, height], 28, {
          title: a.name,
          text: a.why[0],
          hint,
          act: wearable ? { to: "title", id: a.id } : undefined,
          level: a.earned ? 1 : a.progress * 0.6,
        }),
      );
    if (a.earned) pen.enter(turn(i), face, { ms: 420, rise: 0, from: 1.25, x: x + width / 2, y: y + height / 2 });
    else face();
  });
};

const DRAW: Record<PageId, Draw> = {
  cover,
  project,
  repeat,
  night,
  models,
  partner,
  day,
  calendar,
  words: written,
  card: summary,
  wall,
};

/** Draws a picture, by default as it leaves the page: whole and signed; what of it answers. It needs penReady(). */
export function drawPage(
  canvas: HTMLCanvasElement,
  page: PageId,
  card: ReportCard,
  words: Words,
  look: Look,
  moment: Moment = { time: Number.POSITIVE_INFINITY, signed: true },
): Spot[] {
  const pen = startPicture(canvas, card, look.skin, look.owner, words.byAi.includes(page), moment);
  if (!pen) return [];
  DRAW[page](pen, card, words, look);
  return pen.spots;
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
