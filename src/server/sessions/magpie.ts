// A session's conversation read through magpie's CLI (`magpie sessions show`), over the transcript the agent keeps on
// this machine.
import { t } from "../../shared/i18n.ts";
import type { NoTextReason, SessionPart } from "../../shared/session.ts";
import { runMagpieCli } from "../tools/cli.ts";
import { FULL_CHARS, PAGE_CHARS, PART_CHARS, partOf, str } from "./parts.ts";

/** The CLI's largest page. */
const CLI_MAX_CHARS = 100_000;

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

const AGENT_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;

/** The CLI's name of a ledger session: `<agent>:<id>`; Claude Desktop's sessions are Claude Code's. */
export function cliRef(agent: string, id: string): string {
  const name = agent === "claude-desktop" ? "claude" : agent;
  return AGENT_RE.test(name) && ID_RE.test(id) ? `${name}:${id}` : "";
}

interface CliShow {
  parts: SessionPart[];
  from: number;
  next: number | null;
  title: string;
  cwd: string;
}

type CliResultOf<T> = { ok: true; value: T } | { ok: false; why: NoTextReason; error: string };

/** One `magpie sessions show`; the why of a failure tells a session magpie has no transcript of. */
export async function cliShow(
  bin: string,
  ref: string,
  opts: { from?: number; find?: string; maxChars: number; full?: boolean },
): Promise<CliResultOf<CliShow>> {
  const args = ["sessions", "show", ref, "--json", "--max-chars", String(opts.maxChars)];
  if (opts.from) args.push("--from", String(opts.from));
  if (opts.find) args.push("--find", opts.find);
  if (opts.full) args.push("--full");
  // A part loaded whole may be megabytes before it is cut.
  const r = await runMagpieCli(args, {
    bin,
    timeoutMs: 15000,
    maxBuffer: (opts.full ? 64 : 8) * 1024 * 1024,
    json: true,
  });
  if (!r.ok) {
    let why: NoTextReason = "unread";
    if (/not allowed/i.test(r.stderr)) why = "denied";
    else if (/no session/i.test(r.stderr)) why = "none";
    return { ok: false, why, error: r.stderr };
  }
  if (!r.data || typeof r.data !== "object")
    return { ok: false, why: "unread", error: t("magpie's answer could not be read") };
  const j = r.data as Record<string, unknown>;
  const tr = (j?.transcript || {}) as Record<string, unknown>;
  const session = (j?.session || {}) as Record<string, unknown>;
  const from = num(tr.from);
  const raw = Array.isArray(tr.parts) ? tr.parts : [];
  const parts: SessionPart[] = [];
  raw.forEach((x, k) => {
    const p = partOf(x, from + k, opts.full ? FULL_CHARS : PART_CHARS);
    if (!p) return;
    const left = num((x as Record<string, unknown>).cut);
    if (left > 0) p.cut = (p.cut || 0) + left;
    if (p.cut) p.ref = String(p.at);
    parts.push(p);
  });
  return {
    ok: true,
    value: {
      parts,
      from,
      next: typeof j.next === "number" && raw.length ? j.next : null,
      title: str(session.title),
      cwd: str(session.cwd, 400),
    },
  };
}

/** The parts before position `before`, as many as PAGE_CHARS holds, nearest first kept. */
export async function cliBefore(bin: string, ref: string, before: number): Promise<CliResultOf<CliShow>> {
  const show = (back: number) => cliShow(bin, ref, { from: Math.max(0, before - back), maxChars: CLI_MAX_CHARS });
  const textOf = (v: CliShow) => v.parts.reduce((s, p) => s + (p.at < before ? p.text.length : 0), 0);
  // A page of the CLI ends where CLI_MAX_CHARS is full, which may be before `before`; twelve parts of at most
  // PART_CHARS each always fit. Parts further back are read at the same time and kept when that page reaches
  // `before` too and the twelve hold little text.
  const [near, wide] = await Promise.all([show(12), before > 12 ? show(60) : null]);
  let r = near;
  if (!r.ok) return r;
  if (wide?.ok && (wide.value.next === null || wide.value.next >= before) && textOf(r.value) < PAGE_CHARS / 2) r = wide;
  const all = r.value.parts.filter((p) => p.at < before);
  const kept: SessionPart[] = [];
  let chars = 0;
  for (let k = all.length - 1; k >= 0; k--) {
    if (kept.length && chars + all[k].text.length > PAGE_CHARS) break;
    chars += all[k].text.length;
    kept.unshift(all[k]);
  }
  const from = kept.length ? kept[0].at : before;
  return { ok: true, value: { ...r.value, parts: kept, from, next: before } };
}

export async function cliPart(bin: string, ref: string, partRef: string): Promise<SessionPart[] | null> {
  if (!/^\d{1,15}$/.test(partRef)) return null;
  const at = Number(partRef);
  const r = await cliShow(bin, ref, { from: at, maxChars: 1, full: true });
  if (!r.ok) throw new Error(r.error || t("Failed to read the session"));
  const p = r.value.parts.find((x) => x.at === at);
  return p ? [{ ...p, ...(p.cut ? { ref: partRef } : {}) }] : null;
}
