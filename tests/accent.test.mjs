import assert from "node:assert/strict";
import { test } from "node:test";
import { accentMarks, contrast } from "../src/ui/accent.ts";

// From magpie's internal/gui/tests/fixtures/look-accents.json: a colour picked, the theme, the accent magpie sends a
// plugin page, and the --mark and --mark-fill magpie sets.
const LOOKS = [
  ["#000000", "light", "#000000", "#000000", "#e0e0e0"],
  ["#000000", "dark", "#e0e0e0", "#e0e0e0", "#525252"],
  ["#0d9488", "light", "#0b7c72", "#0a766d", "#e2efee"],
  ["#0d9488", "dark", "#209d92", "#90cec8", "#2e5757"],
  ["#191047", "light", "#191047", "#191047", "#e3e2e9"],
  ["#191047", "dark", "#8c88a3", "#bfbccb", "#454354"],
  ["#52525b", "light", "#52525b", "#52525b", "#eaeaeb"],
  ["#52525b", "dark", "#89898f", "#c1c1c4", "#4e4e54"],
  ["#7c3aed", "light", "#7c3aed", "#7c3aed", "#efe7fd"],
  ["#7c3aed", "dark", "#a171f2", "#cbb0f8", "#544473"],
  ["#db2777", "light", "#ce2570", "#c12269", "#f9e5ee"],
  ["#db2777", "dark", "#e35795", "#f1a9c9", "#6b3c55"],
];
// magpie darkens its dark thumb further for a pick darker than OKLab lightness 0.4, which the accent it sends, lifted
// to read on dark, no longer shows; for those picks the page's thumb is lighter.
const DARK_PICKS = new Set(["#000000", "#191047"]);

const rgb = (h) => [1, 3, 5].map((i) => Number.parseInt(h.slice(i, i + 2), 16));
const apart = (a, b) => Math.max(...rgb(a).map((v, i) => Math.abs(v - rgb(b)[i])));

test("a chosen accent gives the chosen option magpie's ink and thumb, within a few levels, and its ink reads at 4.5:1 on the thumb", () => {
  for (const [pick, theme, sent, mark, fill] of LOOKS) {
    const got = accentMarks(rgb(sent), theme === "dark");
    const at = `${pick} ${theme}: ${JSON.stringify(got)}`;
    assert.ok(apart(got.mark, mark) <= 3, at);
    assert.ok(apart(got.fill, fill) <= (theme === "dark" && DARK_PICKS.has(pick) ? 25 : 2), at);
    assert.ok(contrast(rgb(got.mark), rgb(got.fill)) >= 4.5, at);
  }
});
