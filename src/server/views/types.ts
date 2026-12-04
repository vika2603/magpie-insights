// Context shared by the view builders. The data shapes they return to the page are in
// src/shared/views.ts, so the page can import them without the service's modules.
import type { FilterState, TimeWindow } from "../../shared/types.ts";
import type { LedgerReader } from "../ledger.ts";
import type { Magpie } from "../magpie.ts";
import type { DayClock } from "../util.ts";

export type * from "../../shared/views.ts";

export interface ViewContext {
  magpie: Magpie;
  ledger: LedgerReader;
  ui: FilterState;
  win: TimeWindow;
  /** magpie's day clock as the ledger held it when the build began, which `win` was cut by. */
  clock: DayClock;
}

export interface ParsedFilter {
  ui: FilterState;
}
