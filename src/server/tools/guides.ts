// read_guide: what the model has to know to write a magpie command or a call of the management API that no tool of its
// own plans. The guides are files beside this one, copied to dist/guides by the build, and are read when asked for, so
// that they cost nothing in a conversation that does not need them.
import fs from "node:fs";
import { msg, t } from "../../shared/i18n.ts";
import { ADMIN_CALLS } from "./adminCalls.ts";
import type { ReadToolSpec, ToolError } from "./types.ts";
import { toolSchema } from "./types.ts";

const GUIDES = ["command-line", "management-api"] as const;
type Guide = (typeof GUIDES)[number];

interface GuideText {
  guide: Guide;
  text: string;
  /** The calls change_magpie takes, for the management API. */
  calls?: string;
}

const textOf = (guide: Guide): string =>
  fs.readFileSync(new URL(`./guides/${guide}.md`, import.meta.url), "utf8").trim();

export const READ_GUIDE_TOOL: ReadToolSpec<GuideText> = {
  name: "read_guide",
  kind: "read",
  label: msg("Read a guide to magpie"),
  schema: toolSchema(
    "read_guide",
    "Read a guide to magpie before you write a command or a call yourself, for run_magpie or change_magpie: command-line (forms help leaves out, how names are matched, clearing words, units, common mistakes) or management-api (each call change_magpie takes, its fields, and what a left-out field does).",
    {
      type: "object",
      properties: { guide: { type: "string", enum: [...GUIDES] } },
      required: ["guide"],
    },
  ),
  fit: { max: 16_000 },
  async execute({ guide }): Promise<GuideText | ToolError> {
    const name = GUIDES.find((g) => g === guide);
    if (!name) return { error: `guide is one of ${GUIDES.join(", ")}` };
    return { guide: name, text: textOf(name), ...(name === "management-api" ? { calls: ADMIN_CALLS } : {}) };
  },
  summarize: (r) => t("Guide {name}", { name: r.guide }),
};
