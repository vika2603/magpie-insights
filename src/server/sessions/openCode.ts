// OpenCode's sessions as the steps of a conversation (exchange.ts). It keeps them in a database: a row a message and a
// row a part of one, or since OpenCode 2 a message whole in `session_message`, its old sessions copied there. An
// assistant's message is one answer, and holds what its tools answered, which the next request gave the model.

import { finite, type Json, record, records, text } from "../../shared/json.ts";
import { type Query, readingDatabase } from "../sqlite.ts";
import type { Step } from "./exchange.ts";
import { giving, parse, saying, shown, words } from "./exchangeFormats.ts";

/** Messages read back from the one looked for; what was added since the answer before is among them. */
const MESSAGES = 40;

/** The steps of an answer: what it said, then what its tools gave back. */
function answerSteps(parts: readonly Json[], done: number): Step[] {
  let at = 0;
  const said: Step[] = [];
  const given: Step[] = [];
  for (const p of parts) {
    const state = record(p.state);
    const time = record(p.time);
    if (p.type === "text" || p.type === "reasoning") {
      at = Math.max(at, finite(time.end), finite(time.completed));
      const kind = p.type === "text" ? "text" : "thinking";
      said.push(saying(0, { role: "assistant", kind, text: text(p.text) }));
    } else if (p.type === "tool") {
      // The answer ends as its last tool starts; the message, once all of them have run.
      at = Math.max(at, finite(record(state.time).start), finite(time.created));
      const name = text(p.tool) || text(p.name);
      said.push(saying(0, { role: "assistant", kind: "tool_use", name, text: shown(state.input) }));
      const out =
        text(state.output) ||
        text(state.error) ||
        records(state.content)
          .map((x) => text(x.text))
          .join("\n");
      given.push(giving(0, { role: "tool", kind: "tool_result", name, text: out }));
    }
  }
  return [...said, { said: [], at: at || done, ends: true }, ...given];
}

const userStep = (texts: readonly string[], context: boolean): Step =>
  giving(0, ...texts.map((x) => words("user", x, context)));

/** The steps of OpenCode 2's messages, the oldest first. */
const newSteps = (rows: readonly Json[]): Step[] =>
  rows.flatMap((row) => {
    const m = parse(text(row.data));
    if (row.type === "assistant") return answerSteps(records(m.content), finite(record(m.time).completed));
    return row.type === "idle" ? [] : [userStep([text(m.text) || text(m.summary)], row.type !== "user")];
  });

/** The steps of the messages before OpenCode 2, the oldest first. */
function oldSteps(rows: readonly Json[], query: Query): Step[] {
  return rows.flatMap((row) => {
    const m = parse(text(row.data));
    const parts = query("SELECT data FROM part WHERE message_id = ? ORDER BY id", text(row.id))
      .map((x) => parse(text(x.data)))
      .filter((x) => x.ignored !== true);
    if (m.role === "assistant") return answerSteps(parts, finite(record(m.time).completed));
    return parts.filter((x) => x.type === "text").map((x) => userStep([text(x.text)], x.synthetic === true));
  });
}

/** The steps of session `id` in the database `file` up to the time `end`, from the messages before it on. */
export function openCodeSteps(file: string, id: string, end: number): Promise<Step[]> {
  return readingDatabase(file, (query) => {
    const before = (table: string, order: string): Json[] =>
      query(
        `SELECT * FROM ${table} WHERE session_id = ? AND time_created <= ? ORDER BY ${order} DESC LIMIT ${MESSAGES}`,
        id,
        end,
      ).reverse();
    const tables = query("SELECT name FROM sqlite_master WHERE name = 'session_message'");
    const rows = tables.length ? before("session_message", "seq") : [];
    const old = rows.length ? [] : before("message", "time_created");
    const gap: Step[] = rows.length + old.length === MESSAGES ? [{ gap: true }] : [];
    return [...gap, ...newSteps(rows), ...oldSteps(old, query)];
  });
}
