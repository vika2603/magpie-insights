// The page's own build against the build the service serves. A page left open across an update of the plugin keeps
// its bundle while the service answers with data the new build's page reads, which the old bundle may not draw. The
// page loads the new build in its place where that loses nothing of the reader's.

/** Written by scripts/build.mjs: `insights-build:` and the build's id. */
declare const __UI_BUILD__: string | undefined;

const MARK = "insights-build:";

/** This bundle's build: the id in the name `ui.<id>.js` the service serves it under. Empty in a test's bundle. */
export const UI_BUILD: string = typeof __UI_BUILD__ === "string" ? __UI_BUILD__.slice(MARK.length) : "";

/** Whether the service serves another build than `own`; never while either is unknown. */
export function servesNewBuild(own: string, served: string | undefined): boolean {
  return Boolean(own && served && own !== served);
}

/**
 * What the page does with a step or an answer that may come from another build:
 * - "apply": as always. The builds agree or either is unknown; in navigation mode every step loads a page anyway; or
 *   the reader takes a step while the AI streams a reply or its composer holds a draft, which a page load would cut
 *   off. The bar offers the reload once they are done.
 * - "load": the step's address is loaded as a page, which brings the new build.
 * - "keep": an update the page makes by itself keeps what it shows, and the bar offers the reload.
 */
export function newBuildAction({
  own,
  served,
  mode,
  byReader,
  aiBusy,
}: {
  own: string;
  served: string | undefined;
  mode: "fetch" | "navigate";
  /** The reader took the step, as a tab, a range, a filter, Back or Forward. */
  byReader: boolean;
  aiBusy: boolean;
}): "apply" | "load" | "keep" {
  if (mode !== "fetch" || !servesNewBuild(own, served)) return "apply";
  if (!byReader) return "keep";
  return aiBusy ? "apply" : "load";
}
