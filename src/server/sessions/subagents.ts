// What a session's subagents were started to do. Claude Code notes it in a small file beside each one's transcript,
// <session>/subagents/…/agent-<id>.meta.json in the folder of the session's own file; other agents note nothing.
import fsp from "node:fs/promises";
import path from "node:path";
import { maskKeys } from "../util.ts";

/** What a subagent was started to do, in a few words, and the kind of subagent it is. */
export interface SubagentTask {
  task: string;
  type: string;
}

const CLAUDE = new Set(["claude", "claude-desktop"]);
const NOTE = /^agent-(.+)\.meta\.json$/;
const TASK_CHARS = 200;

const words = (v: unknown): string => (typeof v === "string" ? maskKeys(v).trim().slice(0, TASK_CHARS) : "");

/** The tasks noted of the subagents `ids` of the session whose own file is `file`. */
export async function readTasks(
  agent: string,
  file: string,
  ids: ReadonlySet<string>,
): Promise<Map<string, SubagentTask>> {
  const tasks = new Map<string, SubagentTask>();
  if (!CLAUDE.has(agent) || !file.endsWith(".jsonl") || !ids.size) return tasks;
  const dir = path.join(file.slice(0, -".jsonl".length), "subagents");
  const names = await fsp.readdir(dir, { recursive: true }).catch((): string[] => []);
  await Promise.all(
    names.map(async (name) => {
      const id = NOTE.exec(path.basename(name))?.[1];
      if (!id || !ids.has(id)) return;
      try {
        const note = JSON.parse(await fsp.readFile(path.join(dir, name), "utf8"));
        tasks.set(id, { task: words(note?.description), type: words(note?.agentType) });
      } catch {
        // Without its note a subagent goes by its id.
      }
    }),
  );
  return tasks;
}
