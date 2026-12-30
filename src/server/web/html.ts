// A web page's HTML as readable Markdown for the assistant: headings, paragraphs, lists, links, code and tables are
// kept; scripts, styles, navigation, forms' controls and other page furniture are left out. It reads HTML as browsers
// write it, tolerant of tags left open, and is no full HTML parser: the aim is text a model reads well.

/** Elements left out with all they hold. */
const DROPPED = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "head",
  "svg",
  "math",
  "iframe",
  "frameset",
  "canvas",
  "object",
  "embed",
  "nav",
  "footer",
  "aside",
  "button",
  "select",
  "datalist",
  "dialog",
]);

/** Elements whose content is text up to their closing tag, whatever it holds. */
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "noscript", "template"]);

const VOID = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const BLOCK = new Set([
  "address",
  "article",
  "blockquote",
  "body",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "form",
  "header",
  "hgroup",
  "html",
  "legend",
  "main",
  "ol",
  "p",
  "section",
  "summary",
  "table",
  "ul",
]);

const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  shy: "",
  zwj: "",
  zwnj: "",
  copy: "©",
  reg: "®",
  trade: "™",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  middot: "·",
  bull: "•",
  times: "×",
  divide: "÷",
  larr: "←",
  rarr: "→",
  uarr: "↑",
  darr: "↓",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢",
  sect: "§",
  para: "¶",
  deg: "°",
  plusmn: "±",
  frac12: "½",
  check: "✓",
};

/** Text with its character references decoded; an unknown named one is kept as written. */
function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);?/gi, (whole, ref: string) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? Number.parseInt(ref.slice(2), 16) : Number(ref.slice(1));
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
        ? String.fromCodePoint(code)
        : "�";
    }
    const named = NAMED[ref.toLowerCase()];
    return named === undefined ? whole : named;
  });
}

/** The attributes of a tag's text after its name; names lowercased, values decoded. */
function attributesOf(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  for (let m = re.exec(s); m; m = re.exec(s)) out[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  return out;
}

/** An address of the page made absolute; empty for one that leads nowhere readable (script, data, a fragment). */
function linkTarget(href: string, base: string): string {
  const h = href.trim();
  if (!h || h.startsWith("#") || /^(?:javascript|data|vbscript|blob):/i.test(h)) return "";
  try {
    const u = new URL(h, base || undefined);
    return /^(?:https?|mailto|ftp):$/.test(u.protocol) ? u.href : "";
  } catch {
    return "";
  }
}

const collapse = (s: string): string => s.replace(/[ \t\r\n\f ]+/g, " ");

/** The page's title: its <title>, else its first heading. */
function titleOf(html: string): string {
  const t = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  const h = t ? null : /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(html);
  const raw = t?.[1] ?? h?.[1] ?? "";
  return collapse(decodeEntities(raw.replace(/<[^>]*>/g, ""))).trim();
}

/** The part of the page that holds its content: <main> when there is one, else the whole page. */
function contentOf(html: string): string {
  const open = /<main\b[^>]*>/i.exec(html);
  if (!open) return html;
  const close = html.toLowerCase().lastIndexOf("</main");
  return close > open.index ? html.slice(open.index + open[0].length, close) : html;
}

interface ListLevel {
  ordered: boolean;
  n: number;
}

/**
 * The Markdown being written, as pieces: each step looks only at the last few, so a page of many blocks is written in
 * time linear in its size.
 */
class Writer {
  private readonly parts: string[] = [];

  private lastChar(): string {
    for (let i = this.parts.length - 1; i >= 0; i--) {
      const p = this.parts[i];
      if (p) return p[p.length - 1];
    }
    return "";
  }

  private trimEnd(): void {
    while (this.parts.length) {
      const p = this.parts[this.parts.length - 1];
      const t = p.replace(/[ \t]+$/, "");
      if (t === p) return;
      if (t) {
        this.parts[this.parts.length - 1] = t;
        return;
      }
      this.parts.pop();
    }
  }

  /** Ends what is written with `breaks` line breaks at the least, unless nothing is written yet. */
  breakLines(breaks: number): void {
    if (!this.lastChar()) return;
    this.trimEnd();
    let have = 0;
    for (let i = this.parts.length - 1; i >= 0 && have < breaks; i--) {
      const p = this.parts[i];
      let j = p.length - 1;
      while (j >= 0 && p[j] === "\n" && have < breaks) {
        have++;
        j--;
      }
      if (j >= 0) break;
    }
    if (have < breaks) this.parts.push("\n".repeat(breaks - have));
  }

  /** Text as it flows in a paragraph: runs of white space are one, and none starts a line. */
  text(s: string): void {
    let t = collapse(s);
    if (!t) return;
    const last = this.lastChar();
    if (!last || last === " " || last === "\n" || last === "(") t = t.slice(t[0] === " " ? 1 : 0);
    if (t) this.parts.push(t);
  }

  /** Text written as it is, for code. */
  raw(s: string): void {
    if (s) this.parts.push(s);
  }

  /** Where what is written next starts, for takeFrom. */
  mark(): number {
    return this.parts.length;
  }

  /** What was written from `mark` on, taken back out. */
  takeFrom(mark: number): string {
    return this.parts.splice(mark).join("");
  }

  done(): string {
    return this.parts
      .join("")
      .split("\n")
      .map((l) => l.replace(/[ \t]+$/, ""))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
}

/** A page's HTML as its title and Markdown text. `base` makes its links absolute. */
export function htmlToMarkdown(html: string, base = ""): { title: string; text: string } {
  const title = titleOf(html);
  const src = contentOf(html).replace(/<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<![^>]*>|<\?[^>]*>/g, "");
  const w = new Writer();
  const lists: ListLevel[] = [];
  /** Open links: where each one's text starts in the output, and its target. */
  const links: { at: number; href: string }[] = [];
  let pre = 0;
  let code = 0;
  let cell = 0;
  // A quoted attribute value is read up to a bound, so a quote left open cannot make each later tag scan the page.
  const tag = /<(\/?)([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]{0,4000}"|'[^']{0,4000}')*)>/g;
  let at = 0;
  for (let m = tag.exec(src); m; m = tag.exec(src)) {
    const text = src.slice(at, m.index);
    if (text) {
      const t = decodeEntities(text);
      if (pre) w.raw(t);
      else w.text(t);
    }
    at = tag.lastIndex;
    const closing = m[1] === "/";
    const name = m[2].toLowerCase();
    const attrs = m[3];
    const selfClosed = /\/\s*$/.test(attrs);

    if (!closing && (DROPPED.has(name) || RAW_TEXT.has(name))) {
      if (selfClosed || VOID.has(name)) continue;
      // Skip to the element's own closing tag, counting the same element opened inside it.
      let depth = 1;
      const inner = new RegExp(`<(/?)${name}\\b[^>]*?(/?)>`, "gi");
      inner.lastIndex = at;
      let end = src.length;
      for (let x = inner.exec(src); x; x = inner.exec(src)) {
        if (RAW_TEXT.has(name) && !x[1]) continue;
        if (!x[1] && !x[2]) depth++;
        else if (x[1]) depth--;
        if (depth === 0) {
          end = inner.lastIndex;
          break;
        }
      }
      at = end;
      tag.lastIndex = end;
      continue;
    }

    const heading = /^h([1-6])$/.exec(name);
    if (heading) {
      w.breakLines(2);
      if (!closing) w.raw(`${"#".repeat(Number(heading[1]))} `);
      continue;
    }
    switch (name) {
      case "br":
        if (pre) w.raw("\n");
        else w.breakLines(1);
        continue;
      case "hr":
        w.breakLines(2);
        w.raw("---");
        w.breakLines(2);
        continue;
      case "pre":
        if (closing) {
          if (pre && --pre === 0) {
            w.breakLines(1);
            w.raw("```");
            w.breakLines(2);
          }
        } else if (pre++ === 0) {
          w.breakLines(2);
          const lang = /\blang(?:uage)?-([\w+#-]+)/.exec(attributesOf(attrs).class || "")?.[1] ?? "";
          w.raw(`\`\`\`${lang}\n`);
        }
        continue;
      case "code":
      case "kbd":
      case "samp":
        if (pre) continue;
        if (closing ? code > 0 && --code === 0 : code++ === 0) w.raw("`");
        continue;
      case "ul":
      case "ol":
        if (closing) lists.pop();
        else lists.push({ ordered: name === "ol", n: Number(attributesOf(attrs).start) || 1 });
        w.breakLines(lists.length ? 1 : 2);
        continue;
      case "li": {
        w.breakLines(1);
        if (closing) continue;
        const level = lists.at(-1);
        const indent = "  ".repeat(Math.max(0, lists.length - 1));
        w.raw(`${indent}${level?.ordered ? `${level.n++}.` : "-"} `);
        continue;
      }
      case "tr":
        w.breakLines(1);
        cell = 0;
        continue;
      case "td":
      case "th":
        if (!closing) w.raw(cell++ ? " | " : "| ");
        continue;
      case "a": {
        if (!closing) {
          links.push({ at: w.mark(), href: linkTarget(attributesOf(attrs).href || "", base) });
          continue;
        }
        const link = links.pop();
        if (!link?.href) continue;
        const label = w.takeFrom(link.at);
        const words = label.trim();
        // A link around blocks, such as a card with a heading, keeps them and gives its address after them.
        if (!words || words.includes("\n")) w.raw(words ? `${label} <${link.href}>` : label);
        else if (words === link.href || `${words}/` === link.href) w.raw(label.replace(words, () => link.href));
        else w.raw(label.replace(words, () => `[${words}](${link.href})`));
        continue;
      }
      case "img": {
        const alt = collapse(attributesOf(attrs).alt || "").trim();
        if (alt) w.text(` [image: ${alt}] `);
        continue;
      }
      default:
        if (BLOCK.has(name)) w.breakLines(name === "div" || name === "dt" || name === "dd" ? 1 : 2);
    }
  }
  const rest = src.slice(at);
  if (rest) w.text(decodeEntities(rest.replace(/<[^>]*$/, "")));
  if (pre) w.raw("\n```");
  return { title, text: w.done() };
}
