// The plugin host's restart of a service child that stopped abnormally or stopped answering.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { restartDelay, serviceProcess } from "../src/plugin/index.ts";

test("a service that keeps failing at once is restarted after waits that double up to five minutes", () => {
  const waits = [];
  let last = 0;
  for (let i = 0; i < 9; i++) {
    last = restartDelay(last, 300);
    waits.push(last / 1000);
  }
  assert.deepEqual(waits, [5, 10, 20, 40, 80, 160, 300, 300, 300]);
});

test("a service that ran a healthy minute before it stopped is restarted after the first wait again", () => {
  assert.equal(restartDelay(300_000, 60_000), 5000);
  assert.equal(restartDelay(40_000, 59_000), 80_000);
});

/**
 * A service script whose nth start writes `run-<n>` (its port option and pid) and then exits with
 * `exits[n]`, or keeps running for "run". Restarts wait for the test to call them.
 */
function fakeService(t, exits) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-service-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, "service.mjs");
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
const dir = ${JSON.stringify(dir)};
const n = fs.readdirSync(dir).filter((f) => f.startsWith("run-")).length;
fs.writeFileSync(dir + "/run-" + n, process.env.MAGPIE_INSIGHTS_PORT + " " + process.pid);
const exit = ${JSON.stringify(exits)}[n];
if (exit === "run") setInterval(() => {}, 1000);
else process.exit(exit);
`,
  );
  const waits = [];
  const service = serviceProcess(script, (restart, ms) => waits.push({ restart, ms }));
  const runs = () => fs.readdirSync(dir).filter((f) => f.startsWith("run-")).length;
  const pid = (n) => Number(fs.readFileSync(path.join(dir, `run-${n}`), "utf8").split(" ")[1]);
  t.after(() => service.stop());
  return { service, waits, runs, pid, dir };
}

async function until(what, fn, ms = 10000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const gone = (pid) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

test("a service that exits with an error is started again after waits that double; one that exits cleanly is not", async (t) => {
  const { service, waits, runs, dir } = fakeService(t, [1, 1, 1, 0]);
  service.start({ port: 4999 });
  for (const [i, ms] of [5000, 10000, 20000].entries()) {
    await until(`wait ${i + 1}`, () => waits.length === i + 1);
    assert.equal(waits[i].ms, ms);
    assert.equal(runs(), i + 1);
    assert.equal(service.running(), false);
    waits[i].restart();
  }
  await until("the fourth run to exit", () => runs() === 4 && !service.running());
  assert.equal(waits.length, 3, "a clean exit was restarted");
  assert.equal(fs.readFileSync(path.join(dir, "run-0"), "utf8").split(" ")[0], "4999");
});

test("stop() keeps the service from starting again, whether a restart is waiting or the service runs", async (t) => {
  const failed = fakeService(t, [1]);
  failed.service.start({});
  await until("the restart wait", () => failed.waits.length === 1);
  failed.service.stop();
  failed.waits[0].restart();
  assert.equal(failed.service.running(), false);
  assert.equal(failed.runs(), 1);

  const runningOne = fakeService(t, ["run"]);
  runningOne.service.start({});
  await until("the service to start", () => runningOne.runs() === 1);
  assert.equal(runningOne.service.running(), true);
  runningOne.service.stop();
  // Killed by a signal, the child exits without a code; that is not a failure to restart from.
  await until("the service to exit", () => gone(runningOne.pid(0)));
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(runningOne.waits, []);
  assert.equal(runningOne.runs(), 1);
});

/**
 * A service script that listens on its port option. Its nth start writes `run-<n>` (its pid) and,
 * by `modes[n]`, answers ("serve"), answers twice and then hangs its event loop ("hang"), answers
 * that its sync is stuck ("stuck", 503), or never listens ("silent").
 */
async function listeningService(t, modes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-live-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  const script = path.join(dir, "service.mjs");
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
import http from "node:http";
const dir = ${JSON.stringify(dir)};
const n = fs.readdirSync(dir).filter((f) => f.startsWith("run-")).length;
fs.writeFileSync(dir + "/run-" + n, String(process.pid));
const mode = ${JSON.stringify(modes)}[n];
let asked = 0;
if (mode === "silent") setInterval(() => {}, 1000);
else
  http
    .createServer((req, res) => {
      if (mode === "stuck") res.statusCode = 503;
      res.end("ok");
      if (mode === "hang" && ++asked === 2) setTimeout(() => { for (;;) {} });
    })
    .listen(Number(process.env.MAGPIE_INSIGHTS_PORT), "127.0.0.1");
`,
  );
  const waits = [];
  const service = serviceProcess(script, (restart, ms) => waits.push({ restart, ms }), {
    everyMs: 100,
    timeoutMs: 100,
    misses: 3,
  });
  t.after(() => service.stop());
  const runs = () => fs.readdirSync(dir).filter((f) => f.startsWith("run-")).length;
  const pid = (n) => Number(fs.readFileSync(path.join(dir, `run-${n}`), "utf8"));
  return { service, waits, runs, pid, port };
}

test("a service that stops answering, or never listens, is killed after three checks without an answer and started again after the usual wait; one that answers is left running", async (t) => {
  const { service, waits, runs, pid, port } = await listeningService(t, ["hang", "silent", "serve"]);
  service.start({ port });
  await until("the hung service to be killed", () => waits.length === 1, 5000);
  assert.ok(gone(pid(0)));
  assert.equal(waits[0].ms, 5000);
  assert.equal(service.running(), false);

  waits[0].restart();
  await until("the silent service to be killed", () => waits.length === 2, 5000);
  assert.ok(gone(pid(1)));
  assert.equal(waits[1].ms, 10000, "a quick failure doubles the wait");

  waits[1].restart();
  await until("the third run to start", () => runs() === 3);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(service.running(), true);
  assert.equal(waits.length, 2);
  assert.ok(!gone(pid(2)));
});

test("a service that answers that its sync is stuck is killed after three such checks in a row and started again", async (t) => {
  const { service, waits, runs, pid, port } = await listeningService(t, ["stuck", "serve"]);
  service.start({ port });
  await until("the stuck service to be killed", () => waits.length === 1, 5000);
  assert.ok(gone(pid(0)));
  assert.equal(waits[0].ms, 5000);

  waits[0].restart();
  await until("the second run to start", () => runs() === 2);
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(service.running(), true);
  assert.equal(waits.length, 1);
});
