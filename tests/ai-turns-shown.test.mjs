// How the page puts the lookups of a finished turn together (aiTurns.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { turnParts } from "../src/ui/aiTurns.ts";

const KINDS = { u: "user", t: "tool", a: "assistant", v: "visual", d: "dashboard", c: "action", n: "notice" };
/** Items by letter; "A" is a reply too long to be a step. */
const items = (letters) =>
  [...letters].map((x) => ({ role: KINDS[x.toLowerCase()], text: x === "A" ? "word ".repeat(80) : "Looking." }));
/** The parts by letter: steps in parentheses, a finished turn's answer marked "!". */
const shown = (letters, running = false) =>
  turnParts(items(letters), running)
    .map((p) =>
      "steps" in p ? `(${letters.slice(p.at, p.at + p.steps.length)})` : letters[p.at] + (p.answer ? "!" : ""),
    )
    .join("");

test("a finished turn's lookups, with what the model said between them, are one part; its answer, charts, cards and notices stay apart", () => {
  assert.equal(shown("uattata"), "u(attat)a!");
  assert.equal(shown("utta"), "utta!", "two lookups stay as they are");
  assert.equal(shown("utttvttta"), "u(ttt)v(ttt)a!");
  assert.equal(shown("utttcta"), "u(ttt)cta!");
  assert.equal(shown("utttavtttada"), "u(ttt)av(ttt)ada!", "a reply right before a chart introduces it");
  assert.equal(shown("uttatadtttn"), "u(ttat)a!d(ttt)n", "a turn stopped before its end: its last reply stays in view");
  assert.equal(shown("utttAttta"), "u(ttt)A(ttt)a!", "a long reply is no step");
  assert.equal(shown("uttt"), "u(ttt)");
  assert.equal(shown("tttaua"), "(ttt)a!ua!", "a conversation that begins without a question, as after a compaction");
});

test("the turn that runs shows each step; those before it are put together", () => {
  assert.equal(shown("utttauttta", true), "u(ttt)a!uttta");
  assert.equal(shown("utttu", true), "u(ttt)u");
  assert.equal(shown("", true), "");
});
