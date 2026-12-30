import type React from "react";
import { createContext, memo, useContext, useLayoutEffect, useRef, useState } from "react";
import { t } from "../../shared/i18n";
import { type Block, type Cell, type Inline, type ListItem, parseMarkdown } from "../../shared/markdown";
import { Diagram } from "./Diagram";
import { FileIcon } from "./Icons";
import { Picture, RemotePicture } from "./Picture";

/** Copies a text for the reader, with what it is for the message that says so; null where the page offers no copy. */
export const CopyText = createContext<((text: string, btn: HTMLElement | null, what: string) => void) | null>(null);

/** magpie shows the page in a frame that may open nothing, so a link there is copied to be opened in a browser. */
const FRAMED = typeof window !== "undefined" && window.parent !== window;

export function Link({ href, children }: { href: string; children: React.ReactNode }) {
  const copy = useContext(CopyText);
  if (!FRAMED)
    return (
      <a href={href} title={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  if (!copy) return children;
  return (
    <button
      type="button"
      className="md-link"
      title={t("{url}\nClick to copy the address", { url: href })}
      onClick={(e) => copy(href, e.currentTarget, t("the address: open it in a browser"))}
    >
      {children}
    </button>
  );
}

/** A file on the computer the text was written on, whose path a click copies. */
function FileLink({ path, children }: { path: string; children: React.ReactNode }) {
  const copy = useContext(CopyText);
  const inside = (
    <>
      <FileIcon />
      {children}
    </>
  );
  if (!copy)
    return (
      <span className="md-file" title={path}>
        {inside}
      </span>
    );
  return (
    <button
      type="button"
      className="md-file"
      title={t("{path}\nClick to copy the path", { path })}
      onClick={(e) => copy(path, e.currentTarget, t("the path"))}
    >
      {inside}
    </button>
  );
}

const nameOf = (path: string): string => path.split(/[\\/]/).pop() || path;

/** A picture in the text itself or on this computer; one on the web is a link, as the page asks nothing of the web. */
function Image({ src, alt }: { src: string; alt: string }) {
  if (src.startsWith("data:")) return <Picture src={src} alt={alt} />;
  if (/^https?:/.test(src))
    return (
      <Link href={src}>
        <span className="md-image">{alt || t("Image")}</span>
      </Link>
    );
  return (
    <RemotePicture
      format="local-picture"
      params={{ path: src }}
      alt={alt}
      fallback={() => <FileLink path={src}>{alt || nameOf(src)}</FileLink>}
    />
  );
}

const inline = (nodes: readonly Inline[]): React.ReactNode =>
  nodes.map((x, k) => {
    if (typeof x === "string") return x;
    switch (x.type) {
      case "br":
        return <br key={k} />;
      case "code":
        return <code key={k}>{x.text}</code>;
      case "link":
        return (
          <Link key={k} href={x.href}>
            {inline(x.children)}
          </Link>
        );
      case "file":
        return (
          <FileLink key={k} path={x.path}>
            {inline(x.children)}
          </FileLink>
        );
      case "image":
        return <Image key={k} src={x.src} alt={x.alt} />;
      default: {
        const Tag = x.type;
        return <Tag key={k}>{inline(x.children)}</Tag>;
      }
    }
  });

/** A figure such as 1,204, -3.5%, $12.40, 1.2K or 350ms; a dash stands for none. */
const NUMBER_CELL = /^[-+~≈<>]?[$¥€£]?\d[\d,.]*\s?[%A-Za-z×]{0,3}$/;
const EMPTY_CELL = /^(|-|—|–|n\/a)$/i;

/** Columns whose every filled cell is a figure, bold or not: they keep each on one line, right-aligned (td.n). */
function numberColumns(columns: number, rows: readonly Cell[][]): boolean[] {
  return Array.from({ length: columns }, (_, ci) => {
    const cells = rows.map((r) => r[ci].text.replaceAll("**", "")).filter((c) => !EMPTY_CELL.test(c));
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
function MdTable({ head, align, rows }: Extract<Block, { type: "table" }>) {
  const num = numberColumns(head.length, rows);
  const look = (ci: number) =>
    num[ci] ? { className: "n" } : { style: align[ci] && align[ci] !== "left" ? { textAlign: align[ci] } : undefined };
  return (
    <EdgeScroll className="md-table">
      <table>
        <thead>
          <tr>
            {head.map((c, ci) => (
              <th key={ci} {...look(ci)}>
                {inline(c)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, ri) => (
            <tr key={ri}>
              {r.map((c, ci) => (
                <td key={ci} {...look(ci)}>
                  {inline(c.children)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </EdgeScroll>
  );
}

/** Whether the text is still being written, so that a diagram in it may not be whole. */
const Streaming = createContext(false);

function CodeBlock({ lang, text }: { lang: string; text: string }) {
  const copy = useContext(CopyText);
  const streaming = useContext(Streaming);
  const code = (
    <div className="md-code">
      {copy && text && (
        <div className="md-code-bar">
          <span>{lang}</span>
          <button type="button" className="text" onClick={(e) => copy(text, e.currentTarget, t("the code"))}>
            {t("Copy")}
          </button>
        </div>
      )}
      <pre>
        <code>{text}</code>
      </pre>
    </div>
  );
  if (lang.toLowerCase() !== "mermaid") return code;
  return (
    <Diagram text={text} streaming={streaming}>
      {code}
    </Diagram>
  );
}

function Item({ item: { done, children } }: { item: ListItem }) {
  // An item's first text stands beside its mark, without a paragraph's space.
  const [first, ...rest] = children;
  const lead = first?.type === "paragraph";
  return (
    <li className={done === undefined ? undefined : "md-task"}>
      {done !== undefined && <input type="checkbox" checked={done} disabled readOnly />}
      {lead && inline(first.children)}
      <Blocks blocks={lead ? rest : children} />
    </li>
  );
}

function Blocks({ blocks }: { blocks: readonly Block[] }) {
  return blocks.map((b, k) => {
    switch (b.type) {
      case "heading": {
        const Tag = `h${b.level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
        return <Tag key={k}>{inline(b.children)}</Tag>;
      }
      case "paragraph":
        return <p key={k}>{inline(b.children)}</p>;
      case "code":
        return <CodeBlock key={k} lang={b.lang} text={b.text} />;
      case "rule":
        return <hr key={k} />;
      case "quote":
        return (
          <blockquote key={k}>
            <Blocks blocks={b.children} />
          </blockquote>
        );
      case "table":
        return <MdTable key={k} {...b} />;
      default: {
        const items = b.items.map((x, ii) => <Item key={ii} item={x} />);
        return b.start === null ? (
          <ul key={k}>{items}</ul>
        ) : (
          <ol key={k} start={b.start}>
            {items}
          </ol>
        );
      }
    }
  });
}

interface MarkdownViewProps {
  text: string;
  streaming?: boolean;
}

/**
 * A text written by a model, drawn from its tree (shared/markdown.ts), never as HTML. Memoized: a streamed chunk parses
 * only the message it extends, not every finished one before it.
 */
export const MarkdownView = memo(function MarkdownView({ text, streaming = false }: MarkdownViewProps) {
  return (
    <Streaming.Provider value={streaming}>
      <Blocks blocks={parseMarkdown(text)} />
      {streaming && <span className="ai-cursor" />}
    </Streaming.Provider>
  );
});
