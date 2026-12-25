import { useEffect, useState } from "react";
import { knownMode, mode } from "./transport";

/** Whether this page reaches the service by fetch, which reading more without a page load needs; false until known. */
export function useFetchMode(): boolean {
  const [known, setKnown] = useState(knownMode);
  useEffect(() => {
    if (!known) void mode().then(setKnown);
  }, [known]);
  return known === "fetch";
}
