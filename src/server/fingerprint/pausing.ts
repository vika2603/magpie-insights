// Takes an account whose answers do not fit out of use, once the reader confirmed the card that says what changes.
import type { Check, ChecksAnswer } from "../../shared/fingerprint.ts";
import { msg } from "../../shared/i18n.ts";
import { TextError } from "../magpie.ts";
import { executePendingAction, type PendingActionPlan, planWriteAction } from "../tools/index.ts";
import type { ToolArgs, WritePlanContext } from "../tools/types.ts";

type Context = WritePlanContext & Parameters<typeof executePendingAction>[1];

const TOOL = "manage_provider";

export class Pausing {
  private readonly context: () => Context;
  private open: { checkId: string; plan: PendingActionPlan; stale: boolean } | null = null;
  private done: { account: string; undo: ToolArgs } | null = null;
  private running = false;

  constructor(context: () => Context) {
    this.context = context;
  }

  /** `canPause`: only magpie's CLI on this computer can do it. */
  shown(): Pick<ChecksAnswer, "canPause" | "pausing" | "paused"> {
    const answer = { canPause: this.context().cli, ...(this.done ? { paused: this.done.account } : {}) };
    if (!this.open) return answer;
    const { checkId, plan, stale } = this.open;
    const { actionId, tool, title, commandPreview, change } = plan;
    const item = { role: "action" as const, actionId, tool, title, commandPreview, status: "pending" as const, change };
    return { ...answer, pausing: { checkId, item: { ...item, ...(stale ? { stale: [] } : {}) } } };
  }

  async ask({ id, owner }: Pick<Check, "id" | "owner">): Promise<void> {
    if (!owner) throw new TextError(msg("This account is no longer in magpie."), {}, 404);
    const at = owner.id.indexOf("/");
    const args = { provider: owner.id.slice(0, at), action: "pool", leaveOut: owner.id.slice(at + 1) };
    this.open = { checkId: id, plan: await planWriteAction(TOOL, args, this.context()), stale: false };
  }

  cancel(): void {
    this.open = null;
  }

  /** What was done before a new check is no longer offered to be undone. */
  forget(): void {
    this.open = null;
    this.done = null;
  }

  /** Runs what the card showed; when magpie's accounts changed since, the card shows them instead and waits again. */
  async confirm(actionId: string): Promise<void> {
    const open = this.open;
    if (open?.plan.actionId !== actionId || this.running) throw new TextError(msg("Action not found"), {}, 409);
    this.running = true;
    try {
      const now = await planWriteAction(TOOL, open.plan.args ?? {}, this.context());
      if (now.basis !== open.plan.basis) {
        this.open = { ...open, plan: now, stale: true };
        return;
      }
      await this.run(now);
      const undo = now.change?.undo?.args;
      this.done = undo ? { account: String(now.args?.leaveOut), undo } : null;
      this.open = null;
    } finally {
      this.running = false;
    }
  }

  async undo(): Promise<void> {
    const { done } = this;
    if (!done) throw new TextError(msg("This change can't be undone from its card."), {}, 409);
    this.done = null;
    try {
      await this.run(await planWriteAction(TOOL, done.undo, { ...this.context(), undo: true }));
    } catch (e) {
      this.done = done;
      throw e;
    }
  }

  private async run(plan: PendingActionPlan): Promise<void> {
    const { ok, error } = await executePendingAction(plan, this.context());
    if (!ok) throw new Error(error);
  }
}
