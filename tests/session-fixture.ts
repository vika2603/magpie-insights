// A stand-in for magpie's CLI as `magpie sessions --json`, `magpie sessions search … -- <words>` and `magpie sessions show
// <agent:id> [--find w] [--from N] [--max-chars N] [--full] --json` answer, over made-up transcripts, and magpie's
// recordings of the gateway's conversations as files. Shared by the session unit tests and the browser suite; no real
// transcript is used.
import fs from "node:fs";
import path from "node:path";

/** A part as magpie's CLI and recordings write it. */
export interface FixturePart {
  role: string;
  kind: string;
  text: string;
  name?: string;
  model?: string;
}

export interface FixtureSession {
  title?: string;
  cwd?: string;
  parts: FixturePart[];
  /** When it began and ended, ms. */
  start?: number;
  last?: number;
  /** Models with their cost, tokens of each kind, and the agent's file. */
  models?: { model: string; cost: number }[];
  input?: number;
  output?: number;
  app?: string;
  path?: string;
}

/** The CLI script: it pages, cuts and finds as magpie does, and notes each call in calls.log beside it. */
const SCRIPT = `
const fs = require("fs");
const path = require("path");
const data = JSON.parse(fs.readFileSync(path.join(__dirname, "sessions.json"), "utf8"));
const args = process.argv.slice(2);
fs.appendFileSync(path.join(__dirname, "calls.log"), JSON.stringify(args) + "\\n");
const fail = (m) => {
  process.stderr.write("magpie: " + m + "\\n");
  process.exit(1);
};
if (args[0] !== "sessions") fail("unknown command");
const readable = Object.entries(data.sessions).filter(([ref]) => !data.denied.includes(ref.split(":")[0]));
const answer = (v) => {
  process.stdout.write(JSON.stringify(v));
  process.exit(0);
};
if (args[1] === "search") {
  // Every word, in any case, anywhere in the conversation; the passage is around the first word.
  const words = args.slice(args.indexOf("--") + 1).join(" ").toLowerCase().split(/\\s+/);
  const hits = readable.flatMap(([, s]) => {
    const p = s.parts.find((x) => words.every((w) => x.text.toLowerCase().includes(w)));
    if (!p) return [];
    const at = p.text.toLowerCase().indexOf(words[0]);
    const end = at + words[0].length;
    const before = (at > 36 ? "…" : "") + p.text.slice(Math.max(0, at - 36), at);
    const hit = { role: p.role, kind: p.kind, before, match: p.text.slice(at, end), after: p.text.slice(end, end + 120) };
    return [{ session: s.session, hit }];
  });
  answer({ hits, indexed: readable.length, total: readable.length });
}
if (args[1] !== "show") answer(readable.map(([, s]) => s.session).sort((a, b) => (a.last < b.last ? 1 : -1)));
const ref = Object.keys(data.sessions).find((x) => x.endsWith(":" + args[2])) || args[2];
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const agent = ref.split(":")[0];
if (data.denied.includes(agent))
  fail("magpie is not allowed to read this agent's sessions (Settings, Sessions): magpie sessions read on " + agent + " allows it");
const s = data.sessions[ref];
if (!s) fail("no session " + ref + " (magpie sessions search finds them)");
const max = Number(opt("--max-chars")) || 1e9;
const full = args.includes("--full");
let from = Number(opt("--from") || 0);
const find = opt("--find");
// As magpie 0.1.5550 finds: the words as one phrase, in any case, in the user's and the model's messages only (not in
// thinking, tool calls or tool results); a page that starts a few parts before a place they are, not always the first
// (here two parts before the second, when there are two); words not found give the first page, and so does --from,
// which turns --find off.
if (find && !args.includes("--from")) {
  const words = find.toLowerCase();
  const hits = s.parts.flatMap((p, i) => (p.kind === "text" && p.text.toLowerCase().includes(words) ? [i] : []));
  if (hits.length) from = Math.max(0, hits[Math.min(1, hits.length - 1)] - 2);
}
const out = [];
let chars = 0;
for (let i = from; i < s.parts.length && out.length < 100; i++) {
  const p = { ...s.parts[i] };
  if (!full && p.text.length > 8000) {
    p.cut = p.text.length - 8000;
    p.text = p.text.slice(0, 8000);
  }
  if (out.length && chars + p.text.length > max) break;
  chars += p.text.length;
  out.push(p);
}
const end = from + out.length;
const transcript = { parts: out };
if (end < s.parts.length) transcript.cut = true;
if (from) transcript.from = from;
const body = { session: s.session, transcript, notes: ["made up"] };
if (out.length && end < s.parts.length) body.next = end;
process.stdout.write(JSON.stringify(body));
`;

/**
 * Writes the CLI to `dir/magpie` with `sessions` (ref → { title, cwd, parts }) and the agents it may not read;
 * returns its path and a reader of the calls made so far.
 */
export function writeFakeMagpie(
  dir: string,
  sessions: Record<string, FixtureSession>,
  denied = ["pi"],
): { bin: string; calls: () => string[][] } {
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, "magpie");
  fs.writeFileSync(bin, `#!${process.execPath}\n${SCRIPT}`, { mode: 0o755 });
  const data: { denied: string[]; sessions: Record<string, unknown> } = { denied, sessions: {} };
  for (const [ref, s] of Object.entries(sessions)) {
    const [agent, id] = ref.split(":");
    const time = (ms = Date.now() - 3_600_000) => new Date(ms).toISOString();
    const models = (s.models || []).map((m) => ({ ...m, input: 0, output: 0, priced: true }));
    data.sessions[ref] = {
      session: {
        agent,
        id,
        cwd: s.cwd || "",
        title: s.title || "",
        start: time(s.start ?? s.last),
        last: time(s.last),
        models,
        input: s.input || 0,
        output: s.output || 0,
        cache_read: 0,
        cache_write: 0,
        cost: models.reduce((n, m) => n + m.cost, 0),
        unpriced: 0,
        resume: `${agent} --resume ${id}`,
        path: s.path || "",
        transcript: true,
        ...(s.app ? { app: s.app } : {}),
      },
      parts: s.parts,
    };
  }
  fs.writeFileSync(path.join(dir, "sessions.json"), JSON.stringify(data));
  const log = path.join(dir, "calls.log");
  fs.writeFileSync(log, "");
  const calls = () =>
    fs
      .readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  return { bin, calls };
}

/**
 * A made-up conversation of `turns` exchanges: a question, thinking, an answer in Markdown, a tool call and its
 * result, so that a page of the CLI holds part of it.
 */
export function conversation(turns: number, { answerChars = 600 } = {}): FixturePart[] {
  const parts: FixturePart[] = [];
  for (let k = 0; k < turns; k++) {
    parts.push({ role: "user", kind: "text", text: `Question ${k}: what does step ${k} change?` });
    parts.push({ role: "assistant", kind: "thinking", text: `Thinking about step ${k}.`, model: "m-fixture" });
    parts.push({
      role: "assistant",
      kind: "text",
      text: `**Answer ${k}.** ${"Step details. ".repeat(Math.ceil(answerChars / 14))}`.slice(0, answerChars),
      model: "m-fixture",
    });
    parts.push({
      role: "assistant",
      kind: "tool_use",
      name: "Bash",
      text: JSON.stringify({ command: `ls step-${k}`, description: `List step ${k}` }),
      model: "m-fixture",
    });
    parts.push({ role: "tool", kind: "tool_result", text: `step-${k}/a\nstep-${k}/b` });
  }
  return parts;
}

/** One recorded request as magpie writes it: one JSON line. */
export function recordLine({
  agent = "claude",
  session,
  time,
  model = "claude/m1",
  status = 200,
  input = [],
  output = [],
}: {
  agent?: string;
  session: string;
  time: number;
  model?: string;
  status?: number;
  input?: FixturePart[];
  output?: FixturePart[];
}): string {
  return `${JSON.stringify({ agent, session, time: new Date(time).toISOString(), model, status, input, output, cut: false })}\n`;
}

/** Writes magpie's settings with its recordings on or off. */
export function writeMagpieSettings(file: string, on: boolean): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ theme: "dark", gatewayConversations: on }));
}
