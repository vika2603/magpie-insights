// Reads the Markdown of a reply into a tree. It reads what models write, not all of CommonMark, and differs from it on
// purpose: bold works beside Chinese punctuation, a cell may hold a bar within code, and only a web address or a file
// makes a link. A reply is parsed again for each chunk that streams in, so what is not closed yet stays text.

export type Inline =
  | string
  | { type: "code"; text: string }
  | { type: "strong" | "em" | "del"; children: Inline[] }
  | { type: "link"; href: string; children: Inline[] }
  /** A file on the computer the text was written on. */
  | { type: "file"; path: string; children: Inline[] }
  /** A picture, at a web address, in the text itself or in a file. */
  | { type: "image"; src: string; alt: string }
  | { type: "br" };

/** A table's cell as written, which tells a column of figures, and as read. */
export interface Cell {
  text: string;
  children: Inline[];
}

export type Align = "left" | "center" | "right" | undefined;

export interface ListItem {
  /** For an item with a box: whether it is ticked. */
  done?: boolean;
  children: Block[];
}

export type Block =
  | { type: "heading"; level: number; children: Inline[] }
  | { type: "paragraph"; children: Inline[] }
  | { type: "code"; lang: string; text: string }
  | { type: "rule" }
  | { type: "quote"; children: Block[] }
  | { type: "list"; start: number | null; items: ListItem[] }
  | { type: "table"; head: Inline[][]; align: Align[]; rows: Cell[][] };

/** Lists and quotes within each other deeper than this are read as text. */
const MAX_DEPTH = 8;

/* ------------------------------ Within a line ------------------------------ */

const ESCAPED = /[\\`*_[\]~#|<>]/;
/** What may stand before an emphasis that begins, and after one that ends: no letter of a word, path or pattern. */
const BEFORE_EM = /^$|[\s([{"'“‘（「『【《，。、：；！？—*~]|[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
const AFTER_EM = /^$|[\s)\]}"'”’）」』】》，。、：；！？—.,:;!?*~]|[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
const EM_START = /[\p{L}\p{N}"'“‘（「『【《`[(]/u;

const LINK =
  /\[((?:[^[\]\n]|\[[^[\]\n]*\])*)\]\(\s*(?:<([^<>\n]+)>|((?:[^\s()<>]|\([^\s()<>]*\))+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/y;
const URL_START = /https?:\/\//y;
const BARE_URL =
  /https?:\/\/[^\s<>"'`|（）「」『』【】《》，。、：；！？“”‘’\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+/y;
const BREAK = /<br\s*\/?>/iy;

const at = (re: RegExp, text: string, i: number): RegExpExecArray | null => {
  re.lastIndex = i;
  return re.exec(text);
};

/** A file's path: from the root or a drive, in the home folder, or by its name with an ending, a line perhaps after it. */
const FILE =
  /^(?:file:\/\/\/|~\/|\/[^/]+\/|[A-Za-z]:[\\/]|\.{1,2}\/)[^\n]+$|^[\w.@+-][^:?#\n]*\.\w{1,8}(?::\d+(?:[:-]\d+)?)?$/;
const PICTURE_DATA = /^data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=]+$/;

function filePath(href: string): string | null {
  if (!FILE.test(href)) return null;
  try {
    return decodeURIComponent(href);
  } catch {
    return href;
  }
}

/** Only a web address is a link: any other, such as a script's or one within the page, stays text. */
function webAddress(href: string): string | null {
  if (!/^https?:\/\//i.test(href)) return null;
  try {
    return new URL(href).href;
  } catch {
    return null;
  }
}

/** A bare address without the punctuation of the sentence it ends, or a bracket opened before it. */
function trimUrl(url: string): string {
  let end = url.length;
  for (;;) {
    const c = url[end - 1];
    const open = { ")": "(", "]": "[" }[c];
    const unopened = open && url.slice(0, end).split(open).length < url.slice(0, end).split(c).length;
    if (!/[.,:;!?*_~]/.test(c) && !unopened) return url.slice(0, end);
    end--;
  }
}

/** Where the code span that opens at `i` ends, past its closing backticks; -1 when it is not closed. */
function codeEnd(text: string, i: number): number {
  let n = i;
  while (text[n] === "`") n++;
  const fence = text.slice(i, n);
  for (let k = text.indexOf(fence, n); k >= 0; k = text.indexOf(fence, k)) {
    let after = k;
    while (text[after] === "`") after++;
    if (after - k === fence.length) return after;
    k = after;
  }
  return -1;
}

/** Where `mark` next stands from `i` on, outside code and not escaped; -1 when it does not. */
function markAt(text: string, mark: string, i: number, fits: (k: number) => boolean = () => true): number {
  for (let k = i; k < text.length; k++) {
    if (text[k] === "\\") k++;
    else if (text[k] === "`") {
      const end = codeEnd(text, k);
      if (end > 0) k = end - 1;
      else while (text[k + 1] === "`") k++;
    } else if (text.startsWith(mark, k) && fits(k)) return k;
  }
  return -1;
}

const opensEm = (text: string, i: number): boolean =>
  BEFORE_EM.test(text[i - 1] ?? "") && EM_START.test(text[i + 1] ?? "");
const endsEm = (text: string, i: number): boolean =>
  Boolean(text[i - 1].trim()) && text[i - 1] !== "*" && AFTER_EM.test(text[i + 1] ?? "") && text[i + 1] !== "*";

/**
 * An inline part that opens at `i` with stars: bold, or emphasis, which only a star makes, as names have underscores.
 * A star in a file pattern or a product opens none.
 */
function starred(text: string, i: number): { node: Inline; end: number } | null {
  if (text[i + 1] === "*") {
    if (!text[i + 2]?.trim()) return null;
    let close = markAt(text, "**", i + 2, (k) => k > i + 2);
    if (close < 0) return null;
    // In a longer run of stars the first ones close an emphasis within.
    while (text[close + 2] === "*") close++;
    return { node: { type: "strong", children: parseInline(text.slice(i + 2, close)) }, end: close + 2 };
  }
  if (!opensEm(text, i)) return null;
  const close = markAt(text, "*", i + 1, (k) => k > i + 1 && endsEm(text, k));
  if (close < 0) return null;
  return { node: { type: "em", children: parseInline(text.slice(i + 1, close)) }, end: close + 1 };
}

function linkAt(text: string, i: number): { node: Inline; end: number } | null {
  if (text[i] === "[") {
    const m = at(LINK, text, i);
    if (!m?.[1]) return null;
    const to = m[2] ?? m[3];
    const end = i + m[0].length;
    const href = webAddress(to);
    if (href) return { node: { type: "link", href, children: parseInline(m[1], false) }, end };
    const path = filePath(to);
    return path ? { node: { type: "file", path, children: parseInline(m[1], false) }, end } : null;
  }
  const url = trimUrl(at(BARE_URL, text, i)?.[0] ?? "x");
  const href = webAddress(url);
  return href ? { node: { type: "link", href, children: [url] }, end: i + url.length } : null;
}

/** The picture whose `!` is at `i`. */
function imageAt(text: string, i: number): { node: Inline; end: number } | null {
  const m = at(LINK, text, i + 1);
  const to = m && (m[2] ?? m[3]);
  const src = to && (PICTURE_DATA.test(to) ? to : (webAddress(to) ?? filePath(to)));
  return src ? { node: { type: "image", src, alt: m[1] }, end: i + 1 + m[0].length } : null;
}

/** The inline parts of a text; `links` false within a link, which holds none. */
export function parseInline(text: string, links = true): Inline[] {
  const out: Inline[] = [];
  let plain = "";
  const push = (node: Inline) => {
    if (plain) out.push(plain);
    plain = "";
    out.push(node);
  };
  // Once a mark is known to have no end, the same mark further on has none either.
  const open = { bold: true, em: true, del: true };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    let part: { node: Inline; end: number } | null = null;
    if (c === "\\" && ESCAPED.test(text[i + 1] ?? "")) {
      plain += text[i + 1];
      i += 2;
      continue;
    }
    if (c === "`") {
      const end = codeEnd(text, i);
      if (end > 0) {
        let n = i;
        while (text[n] === "`") n++;
        const inside = text.slice(n, end - (n - i));
        const padded = inside.length > 2 && inside.startsWith(" ") && inside.endsWith(" ") && inside.includes("`");
        part = { node: { type: "code", text: padded ? inside.slice(1, -1) : inside }, end };
      } else {
        while (text[i] === "`") plain += text[i++];
        continue;
      }
    } else if (c === "*") {
      const bold = text[i + 1] === "*";
      if (bold ? open.bold : open.em) {
        part = starred(text, i);
        if (!part && bold && text[i + 2]?.trim()) open.bold = false;
        if (!part && !bold && opensEm(text, i)) open.em = false;
      }
      if (!part && bold) {
        while (text[i] === "*") plain += text[i++];
        continue;
      }
    } else if (c === "~" && text[i + 1] === "~" && open.del && text[i + 2]?.trim()) {
      const close = markAt(text, "~~", i + 2, (k) => k > i + 2);
      if (close > 0) part = { node: { type: "del", children: parseInline(text.slice(i + 2, close)) }, end: close + 2 };
      else open.del = false;
    } else if (c === "<") {
      const br = at(BREAK, text, i);
      if (br) part = { node: { type: "br" }, end: i + br[0].length };
      else if (links && at(URL_START, text, i + 1)) {
        const link = linkAt(text, i + 1);
        if (link) part = { node: link.node, end: link.end + (text[link.end] === ">" ? 1 : 0) };
      }
    } else if (c === "!" && text[i + 1] === "[") part = imageAt(text, i);
    else if (links && (c === "[" || (c === "h" && !/[\p{L}\p{N}]/u.test(text[i - 1] ?? "") && at(URL_START, text, i))))
      part = linkAt(text, i);
    if (part) {
      push(part.node);
      i = part.end;
    } else {
      plain += c;
      i++;
    }
  }
  if (plain) out.push(plain);
  return out;
}

/* ------------------------------ Blocks ------------------------------ */

const FENCE = /^\s*(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const HEADING = /^\s*(#{1,6})(?:\s+(.*))?$/;
const RULE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^\s*>\s?/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(\s+|$)/;
const TABLE_RULE = /^\s*\|?[\s:-]+\|[\s|:-]*$/;
const BOX = /^\[([ xX])\]\s+/;

const indentOf = (line: string): number => line.length - line.trimStart().length;
const isTable = (lines: readonly string[], i: number): boolean =>
  lines[i].includes("|") && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]);
const isItem = (line: string): boolean => ITEM.test(line) && !RULE.test(line);

/** Whether a paragraph ends before line `i`. */
const startsBlock = (lines: readonly string[], i: number): boolean =>
  !lines[i].trim() ||
  HEADING.test(lines[i]) ||
  FENCE.test(lines[i]) ||
  RULE.test(lines[i]) ||
  QUOTE.test(lines[i]) ||
  isItem(lines[i]) ||
  isTable(lines, i);

/** The cells of a table's row; a bar within code or escaped is the cell's text. */
function cellsOf(row: string, columns = 0): string[] {
  const line = row.trim().replace(/^\|/, "");
  const cells: string[] = [];
  let from = 0;
  for (let k = markAt(line, "|", 0); k >= 0; k = markAt(line, "|", from)) {
    cells.push(line.slice(from, k));
    from = k + 1;
  }
  if (from < line.length) cells.push(line.slice(from));
  // Two backticks that are no pair can hide a bar between them.
  const split = line.replace(/\|$/, "").split("|");
  const hidden = cells.length < columns && split.length === columns && !line.includes("\\|");
  const found = hidden ? split : cells;
  return found.map((c) => c.trim().replace(/\\\|/g, "|"));
}

/** A row's cells, one for each column: missing ones empty, and those past the last column kept in it. */
function rowOf(row: string, columns: number): string[] {
  const cells = cellsOf(row, columns);
  if (cells.length > columns) cells.push(cells.splice(columns - 1).join(" | "));
  while (cells.length < columns) cells.push("");
  return cells;
}

function alignOf(rule: string): Align {
  const left = rule.startsWith(":");
  if (rule.endsWith(":")) return left ? "center" : "right";
  return left ? "left" : undefined;
}

function parseBlocks(lines: readonly string[], depth: number): Block[] {
  const blocks: Block[] = [];
  let i = 0;

  /** The first line from `k` on that is not blank; the number of lines when there is none. */
  const pastBlank = (k: number): number => {
    let next = k;
    while (next < lines.length && !lines[next].trim()) next++;
    return next;
  };

  const code = (fence: RegExpExecArray): Block => {
    const [, marks, lang] = fence;
    const indent = indentOf(lines[i]);
    const text: string[] = [];
    const closes = (line: string) => line.trim().length >= marks.length && !line.trim().split(marks[0]).join("");
    for (i++; i < lines.length && !closes(lines[i]); i++)
      text.push(lines[i].slice(Math.min(indent, indentOf(lines[i]))));
    i++;
    return { type: "code", lang, text: text.join("\n") };
  };

  const table = (): Block => {
    const head = cellsOf(lines[i]);
    const align = cellsOf(lines[i + 1]).map(alignOf);
    const rows: Cell[][] = [];
    for (i += 2; i < lines.length && lines[i].includes("|"); i++)
      rows.push(rowOf(lines[i], head.length).map((text) => ({ text, children: parseInline(text) })));
    return {
      type: "table",
      head: head.map((c) => parseInline(c)),
      align: head.map((_, k) => align[k]),
      rows,
    };
  };

  const quote = (): Block => {
    const inside: string[] = [];
    for (; i < lines.length && QUOTE.test(lines[i]); i++) inside.push(lines[i].replace(QUOTE, ""));
    return { type: "quote", children: parseBlocks(inside, depth + 1) };
  };

  /** The lines of the item whose mark is on line `i`: those after it that are indented past the mark. */
  const itemLines = (mark: RegExpExecArray): string[] => {
    const own = mark[1].length;
    const width = mark[0].length;
    const inside = [lines[i].slice(width)];
    for (i++; i < lines.length; i++) {
      if (!lines[i].trim()) {
        const next = pastBlank(i);
        if (next === lines.length || indentOf(lines[next]) <= own) break;
        inside.push("");
      } else if (indentOf(lines[i]) <= own) break;
      else inside.push(lines[i].slice(Math.min(width, indentOf(lines[i]))));
    }
    return inside;
  };

  const list = (first: RegExpExecArray): Block => {
    const ordered = /\d/.test(first[2]);
    const items: ListItem[] = [];
    while (i < lines.length) {
      const mark = isItem(lines[i]) ? ITEM.exec(lines[i]) : null;
      if (!mark || /\d/.test(mark[2]) !== ordered || mark[1].length < first[1].length) break;
      const inside = itemLines(mark);
      const box = BOX.exec(inside[0]);
      if (box) inside[0] = inside[0].slice(box[0].length);
      const children = parseBlocks(inside, depth + 1);
      // A mark alone is an item whose text has not come yet.
      if (children.length) items.push({ ...(box ? { done: box[1] !== " " } : {}), children });
      // Blank lines between items leave them one list.
      const next = pastBlank(i);
      if (next < lines.length && isItem(lines[next])) i = next;
    }
    return { type: "list", start: ordered ? Number.parseInt(first[2], 10) : null, items };
  };

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    const heading = HEADING.exec(line);
    const item = depth < MAX_DEPTH && isItem(line) ? ITEM.exec(line) : null;
    if (fence) blocks.push(code(fence));
    else if (RULE.test(line)) {
      blocks.push({ type: "rule" });
      i++;
    } else if (heading) {
      if (heading[2]) blocks.push({ type: "heading", level: heading[1].length, children: parseInline(heading[2]) });
      i++;
    } else if (isTable(lines, i)) blocks.push(table());
    else if (depth < MAX_DEPTH && QUOTE.test(line)) blocks.push(quote());
    else if (item) {
      const l = list(item);
      if (l.type === "list" && l.items.length) blocks.push(l);
    } else {
      const text = [line];
      for (i++; i < lines.length && !startsBlock(lines, i); i++) text.push(lines[i]);
      blocks.push({
        type: "paragraph",
        children: text.flatMap((x, k) => [...(k ? [{ type: "br" } as const] : []), ...parseInline(x)]),
      });
    }
  }
  return blocks;
}

export function parseMarkdown(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  return parseBlocks(
    lines.map((l) => l.replace(/^[ \t]+/, (s) => s.replace(/\t/g, "    "))),
    0,
  );
}
