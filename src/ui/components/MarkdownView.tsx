import React, { memo, useLayoutEffect, useRef, useState } from "react";

// A code span binds before bold, as in CommonMark: a bold run may hold one, and `**` inside one is text. Inside a
// bold run each character matches one way only, a backtick as a code span's start or else (by the lookahead) as
// text, so a run still missing its closing `**`, as while a reply streams, fails in linear time.
const INLINE = /`[^`\n]+`|\*\*(?:`[^`\n]+`|`(?![^`\n]+`)|[^*`\n])+?\*\*/g;

function renderInline(text: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const re = new RegExp(INLINE);
  let last = 0;
  let match: RegExpExecArray | null;
  let k = 0;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) out.push(text.slice(last, match.index));
    const tok = match[0];
    if (tok.startsWith("`")) {
      out.push(<code key={k++}>{tok.slice(1, -1)}</code>);
    } else {
      out.push(<strong key={k++}>{renderInline(tok.slice(2, -2))}</strong>);
    }
    last = match.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const isTableStart = (lines: string[], idx: number): boolean =>
  idx + 1 < lines.length && lines[idx].includes("|") && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[idx + 1]);

const isSpecial = (lines: string[], idx: number): boolean =>
  /^\s*(#{1,6}(\s|$)|```|---+\s*$|[-*]\s+|\d+\.\s+)/.test(lines[idx]) || isTableStart(lines, idx);

/** A figure such as 1,204, -3.5%, $12.40, 1.2K or 350ms; a dash stands for none. */
const NUMBER_CELL = /^[-+~≈<>]?[$¥€£]?\d[\d,.]*\s?[%A-Za-z×]{0,3}$/;
const EMPTY_CELL = /^(|-|—|–|n\/a)$/i;

/** Columns whose every filled cell is a figure: they keep each figure on one line, right-aligned (td.n). */
function numberColumns(head: string[], rows: string[][]): boolean[] {
  return head.map((_, ci) => {
    const cells = rows.map((r) => r[ci] ?? "").filter((c) => !EMPTY_CELL.test(c));
    return cells.length > 0 && cells.every((c) => NUMBER_CELL.test(c));
  });
}

/**
 * A box that scrolls its table sideways when the table is wider than it, marking the sides that have columns out of
 * view (`more-left`, `more-right`) for its fade.
 */
export function EdgeScroll({ className, children }: { className: string; children: React.ReactNode }) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [more, setMore] = useState("");
  const markEdges = () => {
    const box = boxRef.current;
    if (!box) return;
    const left = box.scrollLeft > 1;
    const right = box.scrollLeft + box.clientWidth < box.scrollWidth - 1;
    setMore(`${left ? " more-left" : ""}${right ? " more-right" : ""}`);
  };
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box || typeof ResizeObserver === "undefined") return;
    // The box changes width with the page, the table as a streamed reply adds rows to it.
    const ro = new ResizeObserver(markEdges);
    ro.observe(box);
    if (box.firstElementChild) ro.observe(box.firstElementChild);
    return () => ro.disconnect();
  }, []);
  return (
    <div ref={boxRef} className={`scroll ${className}${more}`} onScroll={markEdges}>
      {children}
    </div>
  );
}

/**
 * A reply's table. Its text cells wrap, so it fits a phone unless its columns are too many or a word too long; then
 * it scrolls sideways in its box, with the right edge fading while columns lie out of view there.
 */
function MdTable({ head, rows }: { head: string[]; rows: string[][] }) {
  const num = numberColumns(head, rows);
  const n = (ci: number) => (num[ci] ? "n" : undefined);
  return (
    <EdgeScroll className="md-table">
      <table>
        <thead>
          <tr>
            {head.map((c, ci) => (
              <th key={ci} className={n(ci)}>
                {renderInline(c)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, ri) => (
            <tr key={ri}>
              {r.map((c, ci) => (
                <td key={ci} className={n(ci)}>
                  {renderInline(c)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </EdgeScroll>
  );
}

interface MarkdownViewProps {
  text: string;
  streaming?: boolean;
}

/** Safe React Markdown renderer: no dangerouslySetInnerHTML, guarded against infinite loops, tolerates half-streamed lines.
 *  Memoized: a streamed chunk parses only the message it extends, not every finished one before it. */
export const MarkdownView = memo(function MarkdownView({ text, streaming = false }: MarkdownViewProps) {
  if (!text) return streaming ? <span className="ai-cursor" /> : null;
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let k = 0;

  while (i < lines.length) {
    const before = i;
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    if (/^```/.test(trimmed)) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        code.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(
        <pre key={k++}>
          <code>{code.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    if (/^---+$/.test(trimmed)) {
      blocks.push(<hr key={k++} />);
      i++;
      continue;
    }

    const h = line.match(/^\s*(#{1,6})(?:\s+(.*))?$/);
    if (h) {
      const level = h[1].length;
      const body = h[2] || "";
      if (body) {
        const content = renderInline(body);
        if (level === 1) blocks.push(<h1 key={k++}>{content}</h1>);
        else if (level === 2) blocks.push(<h2 key={k++}>{content}</h2>);
        else if (level === 3) blocks.push(<h3 key={k++}>{content}</h3>);
        else if (level === 4) blocks.push(<h4 key={k++}>{content}</h4>);
        else if (level === 5) blocks.push(<h5 key={k++}>{content}</h5>);
        else blocks.push(<h6 key={k++}>{content}</h6>);
      }
      i++;
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const parseRow = (r: string) =>
        r
          .trim()
          .replace(/^\||\|$/g, "")
          .split("|")
          .map((c) => c.trim());
      const head = parseRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(parseRow(lines[i]));
        i++;
      }
      blocks.push(<MdTable key={k++} head={head} rows={rows} />);
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        const body = lines[i].replace(/^\s*[-*]\s+/, "");
        if (body) items.push(body);
        i++;
      }
      if (items.length) {
        blocks.push(
          <ul key={k++}>
            {items.map((x, idx) => (
              <li key={idx}>{renderInline(x)}</li>
            ))}
          </ul>,
        );
      }
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const start = Number(line.match(/^\s*(\d+)\./)?.[1]) || 1;
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const body = lines[i].replace(/^\s*\d+\.\s+/, "");
        if (body) items.push(body);
        i++;
      }
      if (items.length) {
        blocks.push(
          <ol key={k++} start={start}>
            {items.map((x, idx) => (
              <li key={idx}>{renderInline(x)}</li>
            ))}
          </ol>,
        );
      }
      continue;
    }

    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !isSpecial(lines, i)) {
      para.push(lines[i]);
      i++;
    }
    if (para.length) {
      blocks.push(
        <p key={k++}>
          {para.map((pLine, idx) => (
            <React.Fragment key={idx}>
              {idx > 0 && <br />}
              {renderInline(pLine)}
            </React.Fragment>
          ))}
        </p>,
      );
    }
    if (i === before) i++;
  }

  return (
    <>
      {blocks}
      {streaming && <span className="ai-cursor" />}
    </>
  );
});
