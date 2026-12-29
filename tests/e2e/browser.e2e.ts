// Real headless-Chrome CDP end-to-end regression suite for magpie-insights.
// Covers: Desktop & Mobile viewports, Dark & Light themes, all 8 views, popovers,
// Floating AI dock streaming, Settings modal, and Remote Sandboxed Iframe (Origin: null)
// in both CORS-allowed (Cloudflare Access SameSite=None) and CORS-blocked fallback modes.
import { describe } from "node:test";
import { registerAccountsTests } from "./accounts.ts";
import { registerAiActionsTests } from "./ai-actions.ts";
import { registerAiDockTests } from "./ai-dock.ts";
import { registerAiPageTests } from "./ai-page.ts";
import { registerAiRepliesTests } from "./ai-replies.ts";
import { registerAiTurnsTests } from "./ai-turns.ts";
import { registerAnalysisTests } from "./analysis.ts";
import { registerChecksTests } from "./checks.ts";
import { registerEdgesTests } from "./edges.ts";
import { registerFailuresTests } from "./failures.ts";
import { registerFiltersTests } from "./filters.ts";
import { registerFramesTests } from "./frames.ts";
import { useHarness } from "./harness.ts";
import { registerHeaderTests } from "./header.ts";
import { registerOpeningTests } from "./opening.ts";
import { registerOverviewTests } from "./overview.ts";
import { registerRequestsTests } from "./requests.ts";
import { registerSessionsTests } from "./sessions.ts";
import { registerSettingsTests } from "./settings.ts";
import { registerShellTests } from "./shell.ts";
import { registerTablesTests } from "./tables.ts";
import { registerThemeTests } from "./theme.ts";
import { registerUsageTests } from "./usage.ts";

// node --test runs each *.e2e.ts file in a process of its own, which would start its own Chrome and services; the
// views' tests register in this one suite to share them.
describe("browser end-to-end regression (Chrome CDP)", () => {
  useHarness();
  registerOpeningTests();
  registerShellTests();
  registerFiltersTests();
  registerAiDockTests();
  registerSettingsTests();
  registerThemeTests();
  registerAccountsTests();
  registerTablesTests();
  registerUsageTests();
  registerAnalysisTests();
  registerHeaderTests();
  registerChecksTests();
  registerOverviewTests();
  registerAiPageTests();
  registerRequestsTests();
  registerSessionsTests();
  registerFramesTests();
  registerAiRepliesTests();
  registerAiActionsTests();
  registerAiTurnsTests();
  registerFailuresTests();
  registerEdgesTests();
});
