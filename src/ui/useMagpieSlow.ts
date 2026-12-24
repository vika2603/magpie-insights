import { type RefObject, useEffect, useRef, useState } from "react";
import type { PageState } from "../shared/types";
import { mode } from "./transport";
import { isLoaded } from "./usePageNav";
import { viewKey } from "./viewCache";

/**
 * A view built while magpie's reads were still loading is asked for again after this long, at most REASK_TRIES times
 * without anything new.
 */
const REASK_MS = 1000;
const REASK_TRIES = 10;

/** How far magpie's index of what was said is, for a search shown before it is done. */
const indexed = (state: PageState): number | undefined =>
  isLoaded(state, "requests") && state.data.mode === "sessions" ? state.data.said?.indexing?.done : undefined;

/**
 * Whether magpie is slow: a view built while some of magpie's reads were still loading (`partial`) is asked for again
 * each second, at most REASK_TRIES times; its panels then say magpie is slow, and the version poll brings the rest.
 */
export function useMagpieSlow(
  state: PageState,
  refreshShown: () => Promise<unknown>,
  queryRef: RefObject<URLSearchParams>,
) {
  const reaskRef = useRef({ key: "", tries: 0 });
  const [magpieSlow, setMagpieSlow] = useState(false);
  useEffect(() => {
    const r = reaskRef.current;
    if (!state.partial) {
      r.key = "";
      r.tries = 0;
      setMagpieSlow(false);
      return;
    }
    const key = `${viewKey(`?${queryRef.current}`)} ${indexed(state)}`;
    if (r.key !== key) {
      r.key = key;
      r.tries = 0;
    }
    let stopped = false;
    let timer = 0;
    const next = () => {
      if (r.tries >= REASK_TRIES) {
        setMagpieSlow(true);
        return;
      }
      timer = window.setTimeout(async () => {
        // A page loaded as a document cannot ask without loading itself again.
        if ((await mode()) !== "fetch") {
          if (!stopped) setMagpieSlow(true);
          return;
        }
        r.tries += 1;
        await refreshShown();
        // A new answer runs this effect anew; an ask that brought none is followed by the next.
        if (!stopped) next();
      }, REASK_MS);
    };
    next();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [state, refreshShown, queryRef]);
  return magpieSlow;
}
