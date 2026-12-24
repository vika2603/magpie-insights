// Marks the words found in a conversation where they are drawn, by the CSS Custom Highlight API, so that no text is
// split up for a mark. A browser without it shows them unmarked.
import { type RefObject, useLayoutEffect } from "react";

/** The highlight's name in session.css. */
const MARKS = "found-words";
/** Places marked at most. */
const MOST = 200;
/** What holds a conversation's text, among a row's labels and figures. */
const TEXTS = ".sp-plain, .sp-pre, .sp-answer, .sp-fold-sum";

/** Matches each of `terms` in any case, a longer one before one it starts with. */
export const patternOf = (terms: readonly string[]): RegExp =>
  new RegExp(
    [...terms]
      .sort((a, b) => b.length - a.length)
      .map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"))
      .join("|"),
    "gi",
  );

/** The texts in `el` that have any of `terms`, with the places they are at. */
export function placesIn(el: Element, terms: readonly string[]): { text: Element; places: Range[] }[] {
  if (!terms.length) return [];
  const pattern = patternOf(terms);
  let left = MOST;
  return [...el.querySelectorAll(TEXTS)].flatMap((text) => {
    const places: Range[] = [];
    const nodes = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
    while (left > 0 && nodes.nextNode()) {
      const node = nodes.currentNode as Text;
      for (const m of node.data.matchAll(pattern)) {
        if (left-- <= 0) break;
        const place = new Range();
        place.setStart(node, m.index);
        place.setEnd(node, m.index + m[0].length);
        places.push(place);
      }
    }
    return places.length ? [{ text, places }] : [];
  });
}

/** Keeps `terms` marked in the element, whatever opens or loads in it. */
export function useFoundWords(ref: RefObject<Element | null>, terms: readonly string[] | undefined): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !terms || !("highlights" in CSS)) return;
    const mark = () => {
      CSS.highlights.set(MARKS, new Highlight(...placesIn(el, terms).flatMap((x) => x.places)));
    };
    mark();
    const changes = new MutationObserver(mark);
    changes.observe(el, { childList: true, characterData: true, subtree: true });
    return () => {
      changes.disconnect();
      CSS.highlights.delete(MARKS);
    };
  }, [ref, terms]);
}
