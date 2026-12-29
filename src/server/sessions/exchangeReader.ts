// What a request of the ledger added to its session and what came back: from the file its agent keeps of the session, the
// one magpie names, else from magpie's recording of it, as a magpie that serves other computers has none of the files.
import fsp from "node:fs/promises";
import path from "node:path";
import type { NoExchangeReason, RequestExchange } from "../../shared/requestContent.ts";
import type { SessionPart } from "../../shared/session.ts";
import { rangeMinute } from "../ledger/sync.ts";
import type { Ledger } from "../ledger.ts";
import type { Magpie } from "../magpie.ts";
import type { RecordedSession } from "../sessions.ts";
import { debugFallback } from "../util.ts";
import { type Exchange, exchangeAmong, exchangeIn, type Said, type Wanted } from "./exchange.ts";
import { FORMATS } from "./exchangeFormats.ts";
import type { MagpieSession } from "./magpie.ts";
import { openCodeSteps } from "./openCode.ts";
import { FULL_CHARS, partOf } from "./parts.ts";
import { type LedgerTurn, sessionTurns } from "./turns.ts";

const MINUTE = 60_000;
/** Characters of one way of an exchange, past which its parts show only their starts. */
const SIDE_CHARS = 200_000;
const LEAD_CHARS = 2000;

/** A request as the page names it. */
export interface NamedRequest {
  session: string;
  route: number;
  /** Its time in whole seconds, and its duration, ms. */
  time: number;
  ms: number;
}

export type ExchangeAnswer = { exchange: RequestExchange } | { exchangeWhy: NoExchangeReason };

export interface ExchangeReaderOptions {
  ledger: () => Ledger;
  magpie: Pick<Magpie, "page" | "remote">;
  /** The session as magpie lists it; undefined when it does not. */
  listed: (id: string) => Promise<MagpieSession | undefined>;
  recorded: (id: string) => Promise<RecordedSession | { why: string }>;
}

/** When a request began and ended: magpie notes the start of one it served, and the end of one an agent's file tells. */
export function spanOf(x: Pick<LedgerTurn, "time" | "ms" | "routeId" | "status">): { begin: number; end: number } {
  return x.routeId > 0 || x.status > 0 ? { begin: x.time, end: x.time + x.ms } : { begin: x.time - x.ms, end: x.time };
}

/** One way of an exchange as the page gets it. */
export const partsOf = (said: readonly Said[]): SessionPart[] => {
  let left = SIDE_CHARS;
  return said.flatMap((p, at) => {
    const part = partOf(p, at, Math.min(FULL_CHARS, Math.max(LEAD_CHARS, left)));
    left -= part?.text.length ?? 0;
    return part ? [part] : [];
  });
};

/** The first file under `dir` whose name `is` one looked for; "" without one. */
async function fileUnder(dir: string, is: (name: string) => boolean): Promise<string> {
  const names = await fsp.readdir(dir, { recursive: true }).catch((): string[] => []);
  const found = names.find((x) => is(path.basename(x)));
  return found ? path.join(dir, found) : "";
}

/** The file of subagent `id` of a session, whose own file is `file`; "" where its agent keeps none apart. */
function subagentFile(agent: string, file: string, id: string): Promise<string> | string {
  if (agent === "codex") {
    const root = file.slice(0, file.lastIndexOf(`${path.sep}sessions${path.sep}`) + `${path.sep}sessions`.length);
    return fileUnder(root, (name) => name.includes(id));
  }
  if (FORMATS[agent] === FORMATS.claude)
    return fileUnder(path.join(file.slice(0, -".jsonl".length), "subagents"), (name) => name === `agent-${id}.jsonl`);
  return "";
}

async function fromAgent(s: MagpieSession, subagent: string, want: Wanted): Promise<Exchange | NoExchangeReason> {
  if (s.agent === "opencode") {
    // `<database>#<session>`; a subagent's work is a session of its own there.
    const [file, own] = s.file.split("#");
    return own
      ? ((await exchangeAmong(await openCodeSteps(file, subagent || own, want.end), want)) ?? "absent")
      : "agent";
  }
  const format = FORMATS[s.agent];
  const file = subagent ? await subagentFile(s.agent, s.file, subagent) : s.file;
  if (!format || !file) return "agent";
  return (await exchangeIn(file, format, want)) ?? "absent";
}

export function createExchangeReader(o: ExchangeReaderOptions): (r: NamedRequest) => Promise<ExchangeAnswer> {
  /** The id magpie noted of a request's answer, which the ledger does not keep; "" where it is not known. */
  const answerId = async (x: LedgerTurn, session: string): Promise<string> => {
    const { clock } = o.ledger();
    const from = Math.floor(x.time / MINUTE) * MINUTE;
    const period = `${rangeMinute(from, clock)}..${rangeMinute(from + MINUTE, clock)}`;
    const res = await o.magpie.page(period).catch(debugFallback("read a request's answer id", null));
    // A magpie that does not know such ranges reads another one.
    if (res?.period !== period) return "";
    const row = res.rows?.find(
      (r) =>
        r.session === session &&
        Number(r.route_id ?? 0) === x.routeId &&
        Math.abs(Date.parse(r.t ?? "") - x.time) < 1000,
    );
    return row?.response_id ?? "";
  };

  const fromRecording = async (id: string, x: LedgerTurn): Promise<RequestExchange | null> => {
    const r = await o.recorded(id);
    if ("why" in r) return null;
    try {
      const k = r.requests.findIndex((q) => q.turn?.at === x.at && q.turn.time === x.time);
      const rec = k < 0 ? null : await r.read(k);
      if (!rec) return null;
      const side = (output: boolean) => r.parts(rec, k, { limit: FULL_CHARS, skip: (raw) => raw.output !== output });
      return { from: "recording", added: side(false), answer: side(true) };
    } finally {
      await r.close();
    }
  };

  return async ({ session, route, time, ms }) => {
    if (!session) return { exchangeWhy: "unnamed" };
    // Its place is counted among all of the session's requests, as a recording's are.
    const x = sessionTurns(o.ledger(), session).find(
      (y) => y.routeId === route && y.ms === ms && Math.floor(y.time / 1000) * 1000 === time,
    );
    if (!x) return { exchangeWhy: "absent" };
    let why: NoExchangeReason = "gone";
    const s = o.magpie.remote ? undefined : await o.listed(session);
    if (s) {
      const id = await answerId(x, session);
      const got = await fromAgent(s, x.subagent, { id, ...spanOf(x) }).catch(
        debugFallback("read a request from its agent's file", "unread" as const),
      );
      if (typeof got !== "string") {
        const { added, answer, ...how } = got;
        return { exchange: { from: "agent", added: partsOf(added), answer: partsOf(answer), ...how } };
      }
      why = got;
    }
    const exchange = await fromRecording(session, x);
    return exchange ? { exchange } : { exchangeWhy: why };
  };
}
