// The webTools setting: web_search and fetch_url are offered to the AI assistant, and run, only once it is turned on,
// in the settings or as magpie's plugin option.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { serviceProcess } from "../src/plugin/index.ts";
import { AiStore } from "../src/server/ai/index.ts";
import { ConfigStore } from "../src/server/config.ts";
import { createOps } from "../src/server/ops.ts";
import { executeReadTool, getToolSchemas } from "../src/server/tools/index.ts";
import { setLangSource } from "../src/shared/i18n.ts";
import { ledgerOf, stubMagpie } from "./fixtures.mjs";

test.before(() => setLangSource(() => "en"));
test.after(() => setLangSource(() => "zh"));

const WEB = ["fetch_url", "web_search"];
const webOffered = (schemas) =>
  schemas
    .map((s) => s.function.name)
    .filter((n) => WEB.includes(n))
    .sort();

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function until(ok, what) {
  for (const end = Date.now() + 5000; !ok(); await new Promise((r) => setTimeout(r, 5))) {
    assert.ok(Date.now() < end, `timed out waiting until ${what}`);
  }
}

/** A remote magpie whose every outbound call is recorded; its web search would answer if it were asked. */
function recordingMagpie(sent) {
  return stubMagpie({
    remote: true,
    base: "http://magpie.test",
    key: "k",
    httpPost: async (url) => {
      sent.push(url);
      return { status: 200, text: "{}" };
    },
  });
}

test("the web tools are left out of the tools offered by default, with or without write tools, and offered once on", () => {
  for (const canWrite of [false, true]) {
    assert.deepEqual(webOffered(getToolSchemas(canWrite)), [], `off by default (canWrite ${canWrite})`);
    assert.deepEqual(webOffered(getToolSchemas(canWrite, false)), []);
    assert.deepEqual(webOffered(getToolSchemas(canWrite, true)), WEB, `on (canWrite ${canWrite})`);
  }
});

test("a web tool called while the setting is off is refused without searching or reading anything", async () => {
  const sent = [];
  const resolved = [];
  const ctx = {
    magpie: recordingMagpie(sent),
    ledger: ledgerOf([]),
    bin: "",
    web: {
      resolve: async (host) => {
        resolved.push(host);
        return ["93.184.215.14"];
      },
    },
  };
  for (const [name, args] of [
    ["web_search", { query: "magpie release" }],
    ["fetch_url", { url: "https://example.com/" }],
  ]) {
    for (const webTools of [undefined, false]) {
      const res = await executeReadTool(name, args, { ...ctx, webTools });
      assert.match(res.error, /turned off in Insights' settings, so nothing was searched or read/, name);
      assert.match(res.error, /"Let the AI assistant search the web and read web pages" in Settings/);
    }
  }
  assert.deepEqual(sent, [], "nothing was sent to magpie's web search");
  assert.deepEqual(resolved, [], "no address was looked up");
});

test("the setting is off by default, saved with the settings or set as magpie's plugin option, and read back", (t) => {
  const file = path.join(tempDir(t, "web-tools-config-"), "config.json");
  const store = new ConfigStore({ file, defaults: {} });
  assert.equal(store.publicView().webTools, false, "off by default");
  assert.equal(store.publicView().source.webTools, "none");
  store.save({ webTools: true });
  assert.equal(store.effective().webTools, "on");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).webTools, "on", "kept in the settings file");
  const reread = new ConfigStore({ file, defaults: {} });
  assert.equal(reread.publicView().webTools, true);
  assert.equal(reread.publicView().source.webTools, "file");
  reread.save({ webTools: false });
  assert.equal(new ConfigStore({ file, defaults: {} }).publicView().webTools, false);
  reread.save({ autoCompact: false });
  assert.equal(reread.publicView().webTools, false, "a patch without it keeps it");

  const option = new ConfigStore({ file: "", defaults: { webTools: "on" } });
  assert.equal(option.publicView().webTools, true, "on as magpie's plugin option");
  assert.equal(option.publicView().source.webTools, "plugin-options");
  assert.equal(new ConfigStore({ file: "", defaults: { webTools: "yes" } }).publicView().webTools, false);
});

test('the plugin passes the webTools option to the service: true or "on" turns it on, anything else leaves it off', async (t) => {
  const dir = tempDir(t, "web-tools-plugin-");
  const script = path.join(dir, "service.mjs");
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
const n = fs.readdirSync(${JSON.stringify(dir)}).filter((f) => f.startsWith("env-")).length;
fs.writeFileSync(${JSON.stringify(dir)} + "/env-" + n, JSON.stringify(process.env.MAGPIE_INSIGHTS_WEB_TOOLS ?? null));
`,
  );
  const service = serviceProcess(script, () => {});
  t.after(() => service.stop());
  const seen = [];
  for (const [i, options] of [
    {},
    { webTools: true },
    { webTools: "on" },
    { webTools: false },
    { webTools: "true" },
  ].entries()) {
    service.start({ ...options, port: 4999 });
    const file = path.join(dir, `env-${i}`);
    await until(() => fs.existsSync(file) && fs.readFileSync(file, "utf8") && !service.running(), `run ${i}`);
    seen.push(JSON.parse(fs.readFileSync(file, "utf8")));
  }
  assert.deepEqual(seen, ["", "on", "on", "", ""]);
});

test("the service's turns follow the setting: off, the web tools are not offered, a call is refused and the prompt says so; on, they are offered", async (t) => {
  const file = path.join(tempDir(t, "web-tools-turns-"), "config.json");
  const configStore = new ConfigStore({ file, defaults: {} });
  const sent = [];
  const requests = [];
  const call = { id: "w1", type: "function", function: { name: "web_search", arguments: '{"query":"vendor outage"}' } };
  let callOnce = true;
  const magpie = {
    ...recordingMagpie(sent),
    models: async () => ["m"],
    modelEntries: async () => [
      { id: "m", images: false, window: 200_000, maxOutput: 8_000, reasoning: false, levels: [] },
    ],
    chatStream: async ({ messages, tools }) => {
      requests.push({ system: String(messages[0]?.content), tools: (tools || []).map((s) => s.function.name) });
      // A model of a conversation that started with the setting on still calls web_search once.
      if (tools?.length && callOnce) {
        callOnce = false;
        return { text: "", toolCalls: [call], finishReason: "tool_calls" };
      }
      return { text: "Done.", toolCalls: [], finishReason: "stop" };
    },
  };
  const store = new AiStore();
  const ops = createOps({
    magpie,
    ledger: ledgerOf([]),
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore: store,
    configStore,
    onUrlChanged: null,
  });
  /** Asks in a new thread, so its prompt is built with the setting as it is now. */
  const ask = async (text) => {
    const th = store.create({ model: "m" });
    await ops.table.ask({ q: new URLSearchParams({ thread: th.id, ask: text, am: "m" }) });
    await until(() => th.messages.length > 0 && !th.running, "the turn ends");
    return th;
  };

  assert.equal((await ops.table.settings({ q: new URLSearchParams() })).body.config.webTools, false);
  const off = await ask("is the vendor down");
  const offered = requests.filter((r) => r.tools.length);
  assert.ok(offered.length >= 1);
  for (const r of offered) assert.deepEqual(webOffered(r.tools.map((name) => ({ function: { name } }))), []);
  assert.match(requests[0].system, /19\. Web search and reading web pages are turned off in Insights' settings/);
  assert.match(requests[0].system, /the user can turn on "Let the AI assistant search the web and read web pages"/);
  assert.doesNotMatch(requests[0].system, /web_search|fetch_url/);
  const refusal = off.messages.find((m) => m.role === "tool" && m.tool_call_id === "w1");
  assert.match(JSON.parse(refusal.content).error, /turned off in Insights' settings/);
  assert.deepEqual(sent, [], "the refused call sent nothing");

  const saved = await ops.table["save-settings"]({ q: new URLSearchParams(), body: { webTools: true } });
  assert.equal(saved.body.ok, true, saved.body.error);
  assert.equal(saved.body.config.webTools, true);
  requests.length = 0;
  await ask("and now");
  assert.deepEqual(webOffered(requests[0].tools.map((name) => ({ function: { name } }))), WEB, "on, they are offered");
  assert.match(
    requests[0].system,
    /19\. For facts outside magpie's data and this plugin, .* use web_search, then fetch_url/,
  );
});
