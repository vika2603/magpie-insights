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
  // Written whole before the exit, which would cut what a pipe has not taken yet.
  fs.writeSync(1, JSON.stringify(v));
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
  // Each search that runs out of time has indexed as many sessions as \`indexed\` says next.
  const left = data.indexed;
  const step = left && left[fs.readFileSync(path.join(__dirname, "calls.log"), "utf8").split('"search"').length - 2];
  if (step === undefined || step >= readable.length) answer({ hits, indexed: readable.length, total: readable.length });
  setTimeout(() => answer({ hits: hits.slice(0, step), indexed: step, total: readable.length }), parseInt(args[args.indexOf("--wait") + 1]));
  return;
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
const full = args.includes("--full");
let from = Number(opt("--from") || 0);
// --from turns --find off.
const find = args.includes("--from") ? "" : (opt("--find") || "").toLowerCase();
const flat = (text) => text.replace(/\\s+/g, " ");
if (find && data.older) {
  // As magpie 0.1.5550 finds: the words as one phrase, in the user's and the model's messages only; a page that starts a
  // few parts before a place they are, not always the first (here two parts before the second, when there are two);
  // words not found give the first page.
  const hits = s.parts.flatMap((p, i) => (p.kind === "text" && p.text.toLowerCase().includes(find) ? [i] : []));
  if (hits.length) from = Math.max(0, hits[Math.min(1, hits.length - 1)] - 2);
} else if (find) {
  // As magpie 0.1.5959 finds: the first message of the user's or the model's with every word, or with those in quotes
  // side by side, else the first part of another kind; a page that starts three parts before it; a long part cut around
  // the words, on one line.
  const terms = (find.match(/"[^"]+"|[^\\s"]+/g) || []).map((x) => x.replaceAll('"', ""));
  const has = (p) => !["context", "image"].includes(p.kind) && terms.every((x) => flat(p.text).toLowerCase().includes(x));
  let hit = s.parts.findIndex((p) => p.kind === "text" && has(p));
  if (hit < 0) hit = s.parts.findIndex(has);
  if (hit < 0) fail("not in the session");
  from = Math.max(0, hit - 3);
  const p = s.parts[hit];
  if (!full && p.text.length > 8000) {
    const text = flat(p.text);
    const lo = Math.max(0, Math.min(text.length - 8000, text.toLowerCase().indexOf(terms[0]) - 4000));
    const shown = text.slice(lo, lo + 8000);
    s.parts[hit] = { ...p, text: (lo ? "…" : "") + shown + (lo + 8000 < text.length ? "…" : ""), cut: p.text.length - 8000 };
  }
}
// A page holds up to --max-chars, or without it ends once it has 400,000 bytes; here also at 100 parts, so that a short
// transcript has more than one.
const most = Number(opt("--max-chars"));
const out = [];
let size = 0;
for (let i = from; i < s.parts.length && out.length < 100; i++) {
  const p = { ...s.parts[i] };
  if (!full && !p.cut && p.text.length > 8000) {
    p.cut = p.text.length - 8000;
    p.text = p.text.slice(0, 8000);
  }
  const bytes = Buffer.byteLength(p.text);
  if (most ? out.length && size + bytes > Math.min(Math.max(most, 1000), 100000) : size >= 400000) break;
  size += bytes;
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
 * Writes the CLI to `dir/magpie` with `sessions` (ref → { title, cwd, parts }) and the agents it may not read, finding
 * words as an `older` magpie when so told, and with only some sessions `indexed` by its first searches; returns its path and a reader of the calls made so far.
 */
export function writeFakeMagpie(
  dir: string,
  sessions: Record<string, FixtureSession>,
  denied = ["pi"],
  { older = false, indexed }: { older?: boolean; indexed?: number[] } = {},
): { bin: string; calls: () => string[][] } {
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, "magpie");
  fs.writeFileSync(bin, `#!${process.execPath}\n${SCRIPT}`, { mode: 0o755 });
  const data: { older: boolean; indexed?: number[]; denied: string[]; sessions: Record<string, unknown> } = {
    older,
    indexed,
    denied,
    sessions: {},
  };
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

/** A question of a made-up session: when it was asked, ms, and the tools that ran, by name and command, for its answer. */
export interface FixtureQuestion {
  time: number;
  text: string;
  tools?: [name: string, command: string][];
  answer: string;
}

/**
 * A Claude Code session of `questions`: its parts as magpie gives them, and the file Claude Code keeps of it, in which
 * the last answer to question k has the id `msg_<k>`.
 */
export function claudeSession(questions: readonly FixtureQuestion[]): { parts: FixturePart[]; file: string } {
  const parts: FixturePart[] = [];
  const lines: string[] = [];
  const model = "claude-opus-5-5";
  for (const [k, { time, text, tools = [], answer }] of questions.entries()) {
    let id = `msg_${k}_first`;
    const line = (type: "user" | "assistant", content: unknown): void => {
      const timestamp = new Date(time + lines.length).toISOString();
      const message = { ...(type === "assistant" ? { id } : {}), role: type, content };
      lines.push(JSON.stringify({ type, message, timestamp, isSidechain: false }));
    };
    const say = (part: FixturePart, block: unknown): void => {
      line("assistant", [block]);
      parts.push({ ...part, model });
    };
    line("user", text);
    parts.push({ role: "user", kind: "text", text });
    const thinking = "What has to be read first.";
    say({ role: "assistant", kind: "thinking", text: thinking }, { type: "thinking", thinking });
    for (const [j, [name, command]] of tools.entries()) {
      const input = { command };
      const call = `call_${k}_${j}`;
      say(
        { role: "assistant", kind: "tool_use", name, text: JSON.stringify(input) },
        { type: "tool_use", id: call, name, input },
      );
      line("user", [{ type: "tool_result", tool_use_id: call, content: "done" }]);
      parts.push({ role: "tool", kind: "tool_result", text: "done" });
    }
    id = `msg_${k}`;
    say({ role: "assistant", kind: "text", text: answer }, { type: "text", text: answer });
  }
  return { parts, file: `${lines.join("\n")}\n` };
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
  cut = false,
  history,
}: {
  agent?: string;
  session: string;
  time: number;
  model?: string;
  status?: number;
  input?: FixturePart[];
  output?: FixturePart[];
  /** Whether the recorder left parts of the request out, and how many it kept before the question. */
  cut?: boolean;
  history?: number;
}): string {
  return `${JSON.stringify({ agent, session, time: new Date(time).toISOString(), model, status, input, output, cut, history })}\n`;
}

/** Writes magpie's settings with its recordings on or off. */
export function writeMagpieSettings(file: string, on: boolean): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ theme: "dark", gatewayConversations: on }));
}
