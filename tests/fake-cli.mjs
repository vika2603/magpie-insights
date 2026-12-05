// A stand-in magpie CLI for the assistant's read tools: it prints a set output for each argument list and fails on any
// other, so a test also shows which commands a tool runs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const fileOf = (dir, args) => path.join(dir, args.replace(/[ /]/g, "_"));

/**
 * A magpie executable printing `outputs[args]` for the arguments joined by spaces ("gateway-key list"); removed after
 * the test `t`. `ran()` lists the argument lists it was run with.
 */
export function fakeCli(t, outputs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-fake-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [args, out] of Object.entries(outputs)) fs.writeFileSync(fileOf(dir, args), out);
  const log = path.join(dir, "runs.log");
  const bin = path.join(dir, "magpie");
  fs.writeFileSync(
    bin,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
f='${dir}/'"$(printf '%s' "$*" | tr ' /' '__')"
if [ -f "$f" ]; then cat "$f"; else echo "magpie: unknown command: $*" >&2; exit 2; fi
`,
    { mode: 0o755 },
  );
  return { bin, ran: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []) };
}
