// A view's full table for copying: the view built whole, every pivot row and column and every session
// or record for its filters, written as CSV (src/shared/tableExport.ts). magpie's frame may neither
// download nor write the clipboard, so the page copies the text, or shows it to copy by hand.
import type { ViewId } from "../shared/constants.ts";
import { type TableView, tableCsv } from "../shared/tableExport.ts";
import type { TableExport } from "../shared/types.ts";
import { build } from "./build.ts";
import type { Ledger } from "./ledger.ts";
import { currentNames } from "./lookup.ts";
import type { Magpie } from "./magpie.ts";
import type { SessionsSource } from "./views/index.ts";

export async function exportTable(
  magpie: Magpie,
  ledger: Ledger,
  view: Exclude<ViewId, "ai">,
  q: URLSearchParams,
  sessions: SessionsSource | null = null,
): Promise<TableExport> {
  const names = await currentNames(magpie);
  const built = await build(magpie, ledger, view, q, null, { omitLists: true, whole: true, names, sessions });
  // build() gives the data of the view it was asked for.
  return tableCsv({ view, data: built.data } as TableView, q.get("share"), names);
}
