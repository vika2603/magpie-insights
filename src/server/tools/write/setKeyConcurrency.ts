// The set_key_concurrency tool: a gateway key's caps on requests and conversations at once.
import { msg, t } from "../../../shared/i18n.ts";
import type { ActionChangeRow, ActionRisk } from "../../../shared/types.ts";
import { capText, maxRisk, rowIf, sentences } from "../change.ts";
import type { ActionStep } from "../steps.ts";
import type { ChangeDraft, WriteToolSpec } from "../types.ts";
import { toolSchema } from "../types.ts";
import { keyCall, keyCli, keyOf, keySubject } from "./common.ts";

/** Up to 1000 at once, or off (0). */
function capOf(v: string, label: string): number {
  if (v === "off") return 0;
  if (!/^\d+$/.test(v) || Number(v) > 1000) throw new Error(`Invalid ${label}: ${v} (1 to 1000, or off)`);
  return Number(v);
}

export const setKeyConcurrency: WriteToolSpec = {
  name: "set_key_concurrency",
  kind: "write",
  label: msg("Update gateway key concurrency limits"),
  schema: toolSchema(
    "set_key_concurrency",
    "Change a gateway key's maximum concurrent requests or maximum concurrent sessions (both can be set at once). After submission, it waits for the user to confirm before running.",
    {
      type: "object",
      properties: {
        keyId: { type: "string", description: "Gateway key ID or exact name" },
        concurrency: {
          type: "string",
          description: "Maximum concurrent requests (positive integer) or 'off' (optional)",
        },
        sessions: { type: "string", description: "Maximum concurrent sessions (positive integer) or 'off' (optional)" },
        reason: { type: "string", description: "Reason for the change" },
      },
      required: ["keyId", "reason"],
    },
  ),
  async plan(args, ctx, route) {
    const k = await keyOf(args, ctx);
    const c = args.concurrency !== undefined && args.concurrency !== "" ? String(args.concurrency).trim() : "";
    const s = args.sessions !== undefined && args.sessions !== "" ? String(args.sessions).trim() : "";
    if (!c && !s) throw new Error("At least one of concurrency or sessions must be provided");
    const steps: ActionStep[] = [];
    const { maxConcurrency: beforeC, maxSessions: beforeS } = k.facts;
    const rows: ActionChangeRow[] = [];
    const effects: string[] = [];
    const risks: ActionRisk[] = ["low"];
    const undo: Record<string, unknown> = { keyId: k.id };
    let undoable = true;
    /** Raising a cap, or leaving it as it is, blocks nothing; setting, lowering or removing one is medium. */
    const capRisk = (before: number | null, after: number): ActionRisk =>
      before === after || (before !== null && before > 0 && after > before) ? "low" : "medium";
    const titles: string[] = [];
    let query: ChangeDraft["query"];
    if (c) {
      const maxConcurrency = capOf(c, "concurrency");
      steps.push(
        route === "cli"
          ? keyCli("concurrency", k.id, maxConcurrency ? String(maxConcurrency) : "off")
          : keyCall("concurrency-key", { key: k.id, maxConcurrency }),
      );
      rows.push(
        ...rowIf(t("Max concurrent requests"), beforeC === null ? null : capText(beforeC), capText(maxConcurrency)),
      );
      effects.push(
        maxConcurrency
          ? t("At most {n} of the key's requests run at once; the rest wait their turn.", { n: maxConcurrency })
          : t("The key's requests at once are no longer capped."),
      );
      risks.push(capRisk(beforeC, maxConcurrency));
      titles.push(capTitle(k.name, t("requests at once"), beforeC, maxConcurrency));
      if (beforeC === null) undoable = false;
      else undo.concurrency = beforeC ? String(beforeC) : "off";
      if (maxConcurrency) query = { kind: "concurrency", key: k.id, cap: maxConcurrency };
    }
    if (s) {
      const maxSessions = capOf(s, "session count");
      steps.push(
        route === "cli"
          ? keyCli("sessions", k.id, maxSessions ? String(maxSessions) : "off")
          : keyCall("sessions-key", { key: k.id, maxSessions }),
      );
      rows.push(
        ...rowIf(t("Max concurrent conversations"), beforeS === null ? null : capText(beforeS), capText(maxSessions)),
      );
      effects.push(
        maxSessions
          ? t(
              "At most {n} of the key's conversations run at once; a new one past them is turned away until one has been idle 30 minutes.",
              { n: maxSessions },
            )
          : t("The key's conversations at once are no longer capped."),
      );
      risks.push(capRisk(beforeS, maxSessions));
      titles.push(capTitle(k.name, t("conversations at once"), beforeS, maxSessions));
      if (beforeS === null) undoable = false;
      else undo.sessions = beforeS ? String(beforeS) : "off";
    }
    const title =
      c && s
        ? t(
            "Set key {name}'s caps to {requests} {requests:request|requests} and {sessions} {sessions:conversation|conversations} at once",
            {
              name: k.name,
              requests: capText(capOf(c, "concurrency")),
              sessions: capText(capOf(s, "session count")),
            },
          )
        : titles[0];
    return {
      title,
      steps,
      change: {
        subject: keySubject(k),
        rows,
        effect: sentences(effects),
        risk: maxRisk(...risks),
        basis: { maxConcurrency: beforeC, maxSessions: beforeS },
        ...(undoable ? { undo: { tool: "set_key_concurrency", args: undo } } : {}),
        ...(query ? { query } : {}),
      },
    };
  },
};

/** The title of a change of one of a key's caps on `what` ("requests at once"), from `before` (null: unread) to `after`. */
function capTitle(name: string, what: string, before: number | null, after: number): string {
  if (!after) return t("Remove key {name}'s cap on {what}", { name, what });
  if (before && before !== after)
    return after > before
      ? t("Raise key {name}'s cap on {what} from {from} to {to}", { name, what, from: before, to: after })
      : t("Lower key {name}'s cap on {what} from {from} to {to}", { name, what, from: before, to: after });
  return t("Cap key {name}'s {what} at {n}", { name, what, n: after });
}
