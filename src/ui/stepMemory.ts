// What a view keeps of a history step for Back and Forward to give back, such as an open session panel and the pages
// it loaded. It is kept in memory under the step's id (usePageNav) and given back only when Back or Forward returns
// to that step: a fresh visit to the same view starts without it, and a refresh (which saving the settings does) or
// a reload drops it all.

/** Entries kept at most, over all steps; those used longest ago go first. */
const MAX_ENTRIES = 24;
const kept = new Map<string, unknown>();
let shown = { id: 0, restored: false };

const keyOf = (id: number, key: string) => `${id}\n${key}`;

/** The step on screen, and whether Back or Forward brought it back. */
export function showStep(id: number, restored: boolean): void {
  shown = { id, restored };
}

/** What the step on screen kept under `key`, if Back or Forward brought the step back. */
export function restoredFor<T>(key: string): T | undefined {
  return shown.restored ? (kept.get(keyOf(shown.id, key)) as T | undefined) : undefined;
}

/** Keeps `value` under `key` for the step on screen. */
export function keepFor(key: string, value: unknown): void {
  const k = keyOf(shown.id, key);
  kept.delete(k);
  kept.set(k, value);
  for (const old of kept.keys()) {
    if (kept.size <= MAX_ENTRIES) break;
    kept.delete(old);
  }
}

/** Drops what the step on screen kept under each key that starts with `prefix`. */
export function forgetFor(prefix: string): void {
  const start = keyOf(shown.id, prefix);
  for (const k of [...kept.keys()]) if (k.startsWith(start)) kept.delete(k);
}

/** Drops what every step kept. */
export function forgetSteps(): void {
  kept.clear();
}
