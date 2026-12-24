// What the write tools share: the gateway key a call names, read as magpie has it now, the steps of a change to
// a key, a plan of one step, and the list arguments a call gives.
import type { ActionChange } from "../../../shared/types.ts";
import { type ResolvedKey, resolveKey } from "../../lookup.ts";
import { type KeyFacts, keyFromRecords, readKeys, UNKNOWN_KEY } from "../change.ts";
import { assertPositional } from "../cli.ts";
import type { ActionStep } from "../steps.ts";
import type { ChangeDraft, PlannedSteps, ToolArgs, WritePlanContext, WriteRoute } from "../types.ts";
import { writeRoute } from "./route.ts";

/** Positional list arguments; each element is checked like a single positional. */
export function positionalList(v: unknown, label: string): string[] {
  return (Array.isArray(v) ? v : []).map((x: unknown) => assertPositional(x, label));
}

/** A gateway key a call names, and what is known of its settings now. */
export interface KeyState extends ResolvedKey {
  facts: KeyFacts;
  /** The route its changes go by: the CLI for one the management API refuses to change (ListedKey.guarded). */
  route: WriteRoute;
}

/**
 * The gateway key a call names, resolved to its id and name; the id is checked as a positional because it may
 * reach the CLI. Its settings are read now, through the API or the CLI; a key neither lists is looked up in the last
 * 7 days of usage records.
 */
export async function keyOf(args: ToolArgs, ctx: WritePlanContext): Promise<KeyState> {
  const ref = String(args.keyId ?? "").trim();
  const keys = ref ? await readKeys(ctx) : null;
  const lower = ref.toLowerCase();
  const hit = keys?.find((k) => k.id === ref) || keys?.find((k) => k.name.toLowerCase() === lower);
  let k: ResolvedKey = hit ? { id: hit.id, name: hit.name } : await resolveKey(args.keyId, ctx.magpie);
  if (!hit && ctx.ledger && k.id === k.name) k = keyFromRecords(k.id, ctx.ledger, ctx.now ?? Date.now()) ?? k;
  assertPositional(k.id, "keyId");
  const route = writeRoute(ctx);
  if (hit?.guarded && route === "api" && !ctx.cli)
    throw new Error(
      `Key ${k.name} may manage magpie or use Magpie Memory, and magpie's management API changes no such key but the one it is asked with. The user can change it in the magpie app or with magpie gateway-key on magpie's own computer.`,
    );
  return { ...k, facts: hit?.facts ?? UNKNOWN_KEY, route: hit?.guarded ? "cli" : route };
}

export const keySubject = (k: KeyState): ActionChange["subject"] => ({ kind: "key", name: k.name });

export const single = (title: string, step: ActionStep, change: ChangeDraft): PlannedSteps => ({
  title,
  steps: [step],
  change,
});
export const keyCall = (call: string, body: Record<string, unknown>): ActionStep => ({
  call: `gateway-keys/${call}`,
  body,
});
export const keyCli = (...args: string[]): ActionStep => ({ cli: ["gateway-key", ...args] });

export const listOf = (v: unknown): string[] =>
  String(v ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
