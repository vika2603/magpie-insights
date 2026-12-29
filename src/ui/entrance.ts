// The page's entrance (styles/entrance.css), played once as the plugin opens: only its boot page asks for it, so a
// reload, another view and a refresh show what they have at once.
import { ENTER_PARAM } from "../shared/params";
import { writeUrl } from "./urlState";

/** Until the last part of the page has come in. */
const LASTS_MS = 1000;

export function playEntrance(): void {
  const q = new URLSearchParams(window.location.search);
  if (!q.has(ENTER_PARAM)) return;
  q.delete(ENTER_PARAM);
  writeUrl(q);
  const { classList } = document.documentElement;
  classList.add("entering");
  window.setTimeout(() => classList.remove("entering"), LASTS_MS);
}
