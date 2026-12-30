// What a reply's Markdown is read as (src/shared/markdown.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseInline, parseMarkdown } from "../src/shared/markdown.ts";

const MARKS = { strong: "b", em: "i", del: "s" };
/** Inline parts in short: <b>, <i>, <s>, code in {}, a link as [text](address), a break as /. */
const line = (nodes) =>
  nodes
    .map((x) => {
      if (typeof x === "string") return x;
      if (x.type === "code") return `{${x.text}}`;
      if (x.type === "br") return "/";
      if (x.type === "file") return `[${line(x.children)}]<${x.path}>`;
      if (x.type === "image") return `![${x.alt}]<${x.src}>`;
      if (x.type === "link") return `[${line(x.children)}](${x.href})`;
      return `<${MARKS[x.type]}>${line(x.children)}</${MARKS[x.type]}>`;
    })
    .join("");
const inline = (text) => line(parseInline(text));

/** Blocks in short, each an array that starts with its type. */
const short = (blocks) =>
  blocks.map((b) => {
    if (b.type === "paragraph") return line(b.children);
    if (b.type === "heading") return [`h${b.level}`, line(b.children)];
    if (b.type === "code") return ["code", b.lang, b.text];
    if (b.type === "rule") return ["rule"];
    if (b.type === "quote") return ["quote", ...short(b.children)];
    if (b.type === "table")
      return ["table", b.head.map(line), b.align, ...b.rows.map((r) => r.map((c) => line(c.children)))];
    const items = b.items.map((x) => [...(x.done === undefined ? [] : [x.done]), ...short(x.children)]);
    return [b.start === null ? "ul" : `ol ${b.start}`, ...items];
  });
const read = (...lines) => short(parseMarkdown(lines.join("\n")));

test("bold, emphasis, struck text and code within a line, also beside Chinese punctuation", () => {
  assert.equal(inline("a **b `c**d` e** f"), "a <b>b {c**d} e</b> f");
  assert.equal(inline("共**12 次。**其中*多数*是重试"), "共<b>12 次。</b>其中<i>多数</i>是重试");
  assert.equal(inline("***both*** and ~~old~~ new"), "<b><i>both</i></b> and <s>old</s> new");
  assert.equal(inline("**a *b* c**"), "<b>a <i>b</i> c</b>");
  assert.equal(inline("``a ` b`` and `` `x` ``"), "{a ` b} and {`x`}");
  assert.equal(inline("one<br>two<br/>three"), "one/two/three");
});

test("stars, tildes, underscores and brackets that mark nothing stay as written", () => {
  for (const text of [
    "src/*.ts and tests/*.mjs",
    "2 * 3 * 4 and 2 ** 3 ** 4",
    "claude-*, gpt-* and gemini-*",
    "snake_case_name, __init__ and _x_",
    "~5 minutes, ~10 at most, ~~",
    "an [aside] and [x](y) and arr[0](1)",
    "a **bold not closed yet and `code",
    "a < b > c",
  ])
    assert.equal(inline(text), text);
  assert.equal(inline("\\*not\\* \\`code\\` C:\\Users"), "*not* `code` C:\\Users");
});

test("web addresses are links, without the punctuation after them; any other address stays text", () => {
  assert.equal(inline("[the **docs**](https://a.dev/x_(y))"), "[the <b>docs</b>](https://a.dev/x_(y))");
  assert.equal(inline('[d](https://a.dev "Title")'), "[d](https://a.dev/)");
  assert.equal(inline("见 https://a.dev/b。另"), "见 [https://a.dev/b](https://a.dev/b)。另");
  assert.equal(inline("(see https://a.dev/b?c=1&d=2)."), "(see [https://a.dev/b?c=1&d=2](https://a.dev/b?c=1&d=2)).");
  assert.equal(inline("**https://a.dev/b**"), "<b>[https://a.dev/b](https://a.dev/b)</b>");
  assert.equal(inline("<https://a.dev/b>"), "[https://a.dev/b](https://a.dev/b)");
  assert.equal(inline("`https://a.dev`"), "{https://a.dev}");
  for (const text of [
    "[x](javascript:alert(1))",
    "[x](data:text/html,y)",
    "[x](/settings)",
    "http://",
    "xhttps://a.dev",
  ])
    assert.equal(inline(text), text);
});

test("a file's path is a link to it, and a picture is one by its address, its data or its path", () => {
  assert.equal(inline("[Open **it**](/Users/ada/nets/a_b.html)"), "[Open <b>it</b>]</Users/ada/nets/a_b.html>");
  assert.equal(inline("[a](</Users/ada/my nets/a.md>)"), "[a]</Users/ada/my nets/a.md>");
  assert.equal(inline("[a](/Users/ada/my%20nets/a.md)"), "[a]</Users/ada/my nets/a.md>");
  assert.equal(inline("[a](file:///Users/ada/a.md)"), "[a]<file:///Users/ada/a.md>");
  assert.equal(inline("[a](~/a.md) [b](C:\\\\nets\\\\b.md)").startsWith("[a]<~/a.md> [b]<C:"), true);
  assert.equal(inline("[net.ts:12](src/net.ts:12)"), "[net.ts:12]<src/net.ts:12>");
  assert.equal(inline("![net](https://a.dev/n.png)!"), "![net]<https://a.dev/n.png>!");
  assert.equal(inline("![](/tmp/n.png)"), "![]</tmp/n.png>");
  assert.equal(inline("![n](data:image/png;base64,iVBO)"), "![n]<data:image/png;base64,iVBO>");
  for (const text of ["![x](javascript:alert(1))", "![x](data:text/html;base64,eA==)", "[x](#top)", "[](/tmp/n.png)"])
    assert.equal(inline(text), text);
});

test("lists hold lists, code and further paragraphs; a list goes on past blank lines and starts where it says", () => {
  assert.deepEqual(read("1. one", "   - a", "   - b", "     more", "", "2. two", "", "   second", "3. three"), [
    ["ol 1", ["one", ["ul", ["a"], ["b/more"]]], ["two", "second"], ["three"]],
  ]);
  assert.deepEqual(read("- a", "  ```sh", "  ls", "", "    -l", "  ```", "- b"), [
    ["ul", ["a", ["code", "sh", "ls\n\n  -l"]], ["b"]],
  ]);
  assert.deepEqual(read("4. four", "text", "* x", "+ y"), [["ol 4", ["four"]], "text", ["ul", ["x"], ["y"]]]);
  assert.deepEqual(read("- [x] done", "- [ ] open", "- [link](https://a.dev)"), [
    ["ul", [true, "done"], [false, "open"], ["[link](https://a.dev/)"]],
  ]);
  assert.deepEqual(read("- a", "-"), [["ul", ["a"]]], "a mark whose text has not come yet");
});

test("headings, quotes, rules and code blocks", () => {
  assert.deepEqual(read("## Title", "text", "---", "> a", "> - b", "", "***"), [
    ["h2", "Title"],
    "text",
    ["rule"],
    ["quote", "a", ["ul", ["b"]]],
    ["rule"],
  ]);
  assert.deepEqual(read("````md", "```js", "x", "```", "````", "after"), [["code", "md", "```js\nx\n```"], "after"]);
  assert.deepEqual(read("```json", '{"a": 1'), [["code", "json", '{"a": 1']], "a block still streaming in");
  assert.deepEqual(read("#hashtag", "#1 of 3"), ["#hashtag/#1 of 3"]);
});

test("a table's cells may hold a bar in code or escaped; its rows get the head's columns and their sides", () => {
  assert.deepEqual(
    read(
      "| Command | Does | N |",
      "| :-- | :-: | --: |",
      "| `a | b` | pipes | 1 |",
      "| x \\| y | or |",
      "| p | q | r | s |",
      "end",
    ),
    [
      [
        "table",
        ["Command", "Does", "N"],
        ["left", "center", "right"],
        ["{a | b}", "pipes", "1"],
        ["x | y", "or", ""],
        ["p", "q", "r | s"],
      ],
      "end",
    ],
  );
  assert.deepEqual(read("| a | b |", "| --- | --- |", "| 5` | 6` |").at(0).at(-1), ["5`", "6`"]);
});

test("any text is read, in time that grows with its length", () => {
  const parts = [
    "*",
    "**",
    "`",
    "``",
    "~~",
    "[",
    "](",
    ")",
    "https://a.dev",
    "|",
    "\n",
    "\n  ",
    "- ",
    "1. ",
    "> ",
    "```",
    "\\",
    "a",
    " ",
    "---",
    "字",
  ];
  let seed = 7;
  const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let k = 0; k < 3000; k++)
    parseMarkdown(Array.from({ length: 1 + next(40) }, () => parts[next(parts.length)]).join(""));
  for (const part of [
    "*a ",
    "**a ",
    "`a ``b ",
    "~~a ",
    "[a",
    "[a](",
    "> ",
    "- a\n",
    "  - a\n",
    "a|",
    "|---",
    "https://a.dev/)",
    "\\",
    "*a* ",
    "1. a\n\n",
  ]) {
    const text = part.repeat(Math.ceil(20_000 / part.length));
    const t0 = performance.now();
    parseMarkdown(text);
    const ms = performance.now() - t0;
    assert.ok(ms < 400, `${JSON.stringify(part)}: ${ms.toFixed(0)} ms`);
  }
});
