// Data of the AI view: the models on offer, the active thread, the thread list and the quick prompts.
import type { AiViewData } from "../../shared/views.ts";
import { safeErrorMessage } from "../util.ts";
import type { ViewContext } from "../views/index.ts";
import { buildCopyPacket } from "../views/index.ts";
import { factsOf, modelEntries } from "./context.ts";
import { pickDefaultModel, quickPrompts } from "./prompt.ts";
import type { AiStore } from "./store.ts";

export type { AiViewData };

export interface AiViewOptions {
  threadId?: string;
  /** Model picked on the page. */
  model?: string;
  /** Model from the settings. */
  configuredModel?: string;
  /** Whether this connection may run write actions. */
  canWrite?: boolean;
  includePacket?: boolean;
}

/** Data of the AI view; calls no model. */
export async function aiView(
  ctx: ViewContext,
  store: AiStore | null,
  { threadId = "", model = "", configuredModel = "", canWrite = false, includePacket = false }: AiViewOptions = {},
): Promise<AiViewData> {
  let models: string[] = [];
  let imageModels: string[] = [];
  let modelsError = "";
  try {
    models = typeof ctx.magpie.models === "function" ? await ctx.magpie.models() : [];
    imageModels = typeof ctx.magpie.imageModels === "function" ? await ctx.magpie.imageModels() : [];
  } catch (e) {
    modelsError = safeErrorMessage(e);
  }
  const active = threadId && store ? store.get(threadId) : null;
  return {
    models,
    imageModels,
    facts: factsOf(await modelEntries(ctx.magpie), canWrite),
    modelsError,
    model: active?.model || pickDefaultModel(models, model || configuredModel),
    canWrite,
    remote: Boolean(ctx.magpie.remote),
    quickPrompts: quickPrompts(),
    activeThread: store ? store.serialize(active) : null,
    threads: store ? store.list() : [],
    packetText: includePacket ? await buildCopyPacket(ctx) : "",
  };
}
