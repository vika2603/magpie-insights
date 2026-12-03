import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { localeTag, resolveLang, setLangSource, t } from "../src/shared/i18n.ts";
import { EN } from "../src/shared/i18n-en.ts";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

/** 源码里传给 t() 或 msg() 的字符串字面量。 */
function sourceKeys() {
  const keys = new Map();
  const call = /(?<![\w.$])(?:t|msg)\(\s*"((?:[^"\\\n]|\\.)*)"/g;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name) && entry.name !== "i18n-en.ts") {
        const text = fs.readFileSync(full, "utf8");
        for (const m of text.matchAll(call)) {
          const key = JSON.parse(`"${m[1]}"`);
          if (!keys.has(key)) keys.set(key, path.relative(SRC, full));
        }
      }
    }
  };
  walk(SRC);
  return keys;
}

const placeholders = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

test("每条界面文字都有英文，英文词典里没有源码已不用的条目，占位符一致", () => {
  const keys = sourceKeys();
  assert.ok(keys.size > 0);
  const missing = [...keys].filter(([k]) => !Object.hasOwn(EN, k)).map(([k, file]) => `${file}: ${k}`);
  assert.deepEqual(missing, [], "缺少英文");
  const stale = Object.keys(EN).filter((k) => !keys.has(k));
  assert.deepEqual(stale, [], "词典里有源码已不用的条目");
  const mismatched = [...keys.keys()].filter(
    (k) => Object.hasOwn(EN, k) && placeholders(k).join() !== placeholders(EN[k]).join(),
  );
  assert.deepEqual(mismatched, [], "占位符与原文不一致");
});

test("语言解析、占位符填充与缺词回退", () => {
  assert.equal(resolveLang("zh-TW"), "zh");
  assert.equal(resolveLang("en-US,en;q=0.9,zh-CN;q=0.8"), "en");
  assert.equal(resolveLang("ja"), "en");
  assert.equal(resolveLang(""), "zh");
  try {
    setLangSource(() => "en");
    assert.equal(localeTag(), "en-US");
    assert.equal(t("没有收录的文字 {n}", { n: 3 }), "没有收录的文字 3");
  } finally {
    setLangSource(() => "zh");
  }
  assert.equal(t("近 {n} 小时", { n: 5 }), "近 5 小时");
});
