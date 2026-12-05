// The composer's context meter: the chat's history against what the window of the model the picker names leaves for
// it, in the gateway's tokens once it counted a request of the chat to that model, else in rough tokens.
import { AI_HISTORY_TOKENS } from "../shared/constants";
import type { AiModelFacts } from "../shared/types";
import type { AiContextMeter, AiThread } from "./types";

/**
 * The meter of `thread` for `model`: its rough tokens scaled by the ratio the gateway counted for that model's
 * requests in the thread, against the budget that ratio gave; without one, rough tokens against the model's facts.
 * Null while the chat has no history.
 */
export function contextMeter(
  thread: AiThread | null,
  model: string,
  facts: Readonly<Record<string, AiModelFacts>>,
  auto: boolean,
): AiContextMeter | null {
  const rough = thread?.id ? thread.context || 0 : 0;
  if (!rough) return null;
  const fit = thread?.fit?.[model];
  if (fit) return { tokens: Math.round(rough * fit.ratio), budget: fit.budget, auto, counted: true };
  return { tokens: rough, budget: facts[model]?.budget || AI_HISTORY_TOKENS, auto, counted: false };
}
