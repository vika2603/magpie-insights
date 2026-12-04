// The page token kept in the cache directory: reused across restarts, replaced when old or exposed.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadToken, TOKEN_MAX_AGE_MS } from "../src/server/token.ts";

const DAY = 86400000;
const HEX = /^[0-9a-f]{32}$/;
const SAVED = "0123456789abcdef0123456789abcdef";

function tokenFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-token-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "magpie-insights", "token");
}

function save(file, token, { ageMs = 0, mode = 0o600 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, token);
  fs.chmodSync(file, mode);
  const at = new Date(Date.now() - ageMs);
  fs.utimesSync(file, at, at);
}

const modeOf = (file) => fs.statSync(file).mode & 0o777;

test("the first start saves a new token readable only by the user", (t) => {
  const file = tokenFile(t);
  const token = loadToken(file);
  assert.match(token, HEX);
  assert.equal(fs.readFileSync(file, "utf8"), token);
  if (process.platform !== "win32") assert.equal(modeOf(file), 0o600);
});

test("a restart within 7 days keeps the token, so open pages keep working", (t) => {
  const file = tokenFile(t);
  save(file, SAVED, { ageMs: 6 * DAY });
  assert.equal(loadToken(file), SAVED);
  assert.equal(TOKEN_MAX_AGE_MS, 7 * DAY);
});

test("a token 7 days old is replaced at start", (t) => {
  const file = tokenFile(t);
  save(file, SAVED, { ageMs: 7 * DAY + 60_000 });
  const token = loadToken(file);
  assert.match(token, HEX);
  assert.notEqual(token, SAVED);
  assert.equal(fs.readFileSync(file, "utf8"), token);
  assert.equal(loadToken(file), token, "the new token is kept on the next start");
});

test("a token whose file other users can read is replaced and the file made private", {
  skip: process.platform === "win32",
}, (t) => {
  const file = tokenFile(t);
  save(file, SAVED, { mode: 0o644 });
  const token = loadToken(file);
  assert.notEqual(token, SAVED);
  assert.equal(modeOf(file), 0o600);
});

test("a damaged token file is replaced", (t) => {
  const file = tokenFile(t);
  save(file, "not a token");
  assert.match(loadToken(file), HEX);
});
