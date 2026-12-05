import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { localeTag, resolveLang, setLangSource, t } from "../src/shared/i18n.ts";
import { ZH } from "../src/shared/i18n-zh.ts";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

/** String literals passed to t() or msg() in the source. */
function sourceKeys() {
  const keys = new Map();
  // Biome writes a literal containing double quotes with single quotes.
  const call = /(?<![\w.$])(?:t|msg)\(\s*(["'])((?:(?!\1)[^\\\n]|\\.)*)\1/g;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name) && entry.name !== "i18n-zh.ts") {
        const text = fs.readFileSync(full, "utf8");
        for (const m of text.matchAll(call)) {
          const body = m[1] === "'" ? m[2].replace(/\\'/g, "'").replace(/"/g, '\\"') : m[2];
          const key = JSON.parse(`"${body}"`);
          if (!keys.has(key)) keys.set(key, path.relative(SRC, full));
        }
      }
    }
  };
  walk(SRC);
  return keys;
}

const placeholders = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

test("every interface string has Chinese, the dictionary has no unused entries, and placeholders match", () => {
  const keys = sourceKeys();
  assert.ok(keys.size > 0);
  const missing = [...keys].filter(([k]) => !Object.hasOwn(ZH, k)).map(([k, file]) => `${file}: ${k}`);
  assert.deepEqual(missing, [], "missing Chinese");
  const stale = Object.keys(ZH).filter((k) => !keys.has(k));
  assert.deepEqual(stale, [], "dictionary entries no longer used in the source");
  const mismatched = [...keys.keys()].filter(
    (k) => Object.hasOwn(ZH, k) && placeholders(k).join() !== placeholders(ZH[k]).join(),
  );
  assert.deepEqual(mismatched, [], "placeholders differ from the source text");
});

test("a count's English forms each have both forms, and its Chinese entry has one", () => {
  const malformed = [];
  const inChinese = [];
  for (const [k, file] of sourceKeys()) {
    for (const [sel] of k.matchAll(/\{\w+:[^}]*\}/g))
      if (!/^\{\w+:[^{}|]+\|[^{}|]+\}$/.test(sel)) malformed.push(`${file}: ${k}`);
    if (Object.hasOwn(ZH, k) && /\{\w+:/.test(ZH[k])) inChinese.push(k);
  }
  assert.deepEqual(malformed, [], "a {name:one|other} selector lacks one of its two forms");
  assert.deepEqual(inChinese, [], "a Chinese entry holds a plural selector");
});

test("only the Chinese dictionary holds Chinese text", () => {
  const han = /\p{Script=Han}/u;
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name !== "i18n-zh.ts") {
        fs.readFileSync(full, "utf8")
          .split("\n")
          .forEach((line, i) => {
            if (han.test(line)) found.push(`${path.relative(SRC, full)}:${i + 1}`);
          });
      }
    }
  };
  walk(SRC);
  assert.deepEqual(found, []);
});

test("language resolution, placeholder filling and fallback for a missing entry", () => {
  assert.equal(resolveLang("zh-TW"), "zh");
  assert.equal(resolveLang("en-US,en;q=0.9,zh-CN;q=0.8"), "en");
  assert.equal(resolveLang("ja"), "en");
  assert.equal(resolveLang(""), "zh");
  assert.equal(t("Not in the dictionary {n}", { n: 3 }), "Not in the dictionary 3");
  try {
    setLangSource(() => "en");
    assert.equal(localeTag(), "en-US");
    assert.equal(t("Last {n}h", { n: 5 }), "Last 5h");
    const inFlight = "{n} {n:request|requests} in flight · {s} active {s:session|sessions}";
    assert.equal(t(inFlight, { n: 1, s: "1" }), "1 request in flight · 1 active session");
    assert.equal(t(inFlight, { n: 0, s: "1,000" }), "0 requests in flight · 1,000 active sessions");
    assert.equal(t("{n} {n:request|requests}", { n: "1.5K" }), "1.5K requests");
    assert.equal(t("{n} {n:request|requests}", {}), "{n} {n:request|requests}");
  } finally {
    setLangSource(() => "zh");
  }
  assert.equal(t("Last {n}h", { n: 5 }), ZH["Last {n}h"].replace("{n}", "5"));
  assert.equal(t("{n} {n:request|requests}", { n: 1 }), ZH["{n} {n:request|requests}"].replace("{n}", "1"));
});

test("a key with a context after @@ shows its own Chinese entry, and in English and without an entry the text before @@", () => {
  const key = "Analysis@@short view name";
  assert.ok(ZH[key] && ZH[key] !== ZH.Analysis, "the short name has a Chinese entry of its own");
  assert.equal(t(key), ZH[key]);
  assert.equal(t("Not in the dictionary@@some context"), "Not in the dictionary");
  try {
    setLangSource(() => "en");
    assert.equal(t(key), "Analysis");
    assert.equal(t("Not in the dictionary@@some context"), "Not in the dictionary");
  } finally {
    setLangSource(() => "zh");
  }
});

test("quota window names magpie sends read in Chinese, a longer name keeps its rest, an unknown one stays as sent, and a phone's row has short forms", async () => {
  const out = await esbuild.build({
    stdin: {
      contents: `export { quotaWindowName, quotaWindowShort } from "./src/ui/format.ts"; export { setLangSource } from "./src/shared/i18n.ts";`,
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
    logLevel: "silent",
  });
  const page = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);
  page.setLangSource(() => "zh");
  assert.deepEqual(
    ["5 hours", "7 days", "Month", "Total credits", "Extra usage", "Images", "Window", "7 days Opus", "Flash"].map(
      page.quotaWindowName,
    ),
    ["5 小时", "7 天", "月", "总积分", "额外用量", "图片", "窗口", "7 天 Opus", "Flash"],
  );
  const short = ["5 hours", "7 days", "Total credits", "7 days Opus", "Month", "Flash"];
  assert.deepEqual(short.map(page.quotaWindowShort), ["5 小时", "7 天", "总积分", "7 天 Opus", "月", "Flash"]);
  page.setLangSource(() => "en");
  assert.equal(page.quotaWindowName("5 hours"), "5 hours");
  assert.deepEqual(short.map(page.quotaWindowShort), ["5h", "7d", "Total", "7d Opus", "Month", "Flash"]);
});
