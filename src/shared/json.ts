// Values read from outside, whose type is not known, as the type wanted.

export type Json = Record<string, unknown>;

/** Whether `v` is an object with fields, not a list or null. */
export const isRecord = (v: unknown): v is Json => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** `v` as an object, one without fields where it is none. */
export const record = (v: unknown): Json => (isRecord(v) ? v : {});

/** The objects of a list, none where `v` is no list. */
export const records = (v: unknown): Json[] => (Array.isArray(v) ? v.map(record) : []);

/** `v` where it is a text, else "". */
export const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** A text on one line, "" for anything else. */
export const oneLine = (v: unknown): string => text(v).replace(/\s+/g, " ").trim();

/** `v` where it is a finite number, else 0. */
export const finite = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
