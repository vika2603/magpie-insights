// Asks a check's questions through the agents' own programs, Codex and Claude Code, as the reader's work with them
// is sent.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLIENT_NAMES, type ClientId, type ClientInfo } from "../../shared/fingerprint.ts";
import { msg } from "../../shared/i18n.ts";
import { ApiError, FAST_TIER, TextError } from "../magpie.ts";

export interface ClientQuestion {
  model: string;
  prompt: string;
  effort: string;
  fast?: boolean;
  magpie: { base: string; key: string; account: string } | null;
  signal: AbortSignal;
  onDelta: (text: string) => void;
}

export interface ClientAnswer {
  text: string;
  tokens: number;
  /** The session its request is recorded under; "" when the agent does not tell. */
  session: string;
}

interface Event {
  type?: string;
  subtype?: string;
  item?: { type?: string; text?: string; message?: string };
  thread_id?: string;
  session_id?: string;
  usage?: Record<string, unknown>;
  message?: unknown;
  error?: { message?: string };
  event?: { type?: string; delta?: { type?: string; text?: string } };
  result?: string;
  is_error?: boolean;
}

interface Heard extends ClientAnswer {
  error: string;
  tool: boolean;
  /** Codex sends a tier only for a model it knows to have it, and tells where it left one out. */
  slow: boolean;
  session: string;
}

/** An entry of Codex's model catalog; magpie gives those of its models whole. */
type CodexModel = { slug?: string } & Record<string, unknown>;

const VERSION_MS = 10_000;
const FOUND_MS = 60_000;
const CATALOG_MS = 10 * 60_000;
const CATALOG_WAIT_MS = 15_000;
const ERROR_CHARS = 400;
const PRINTS: Record<ClientId, RegExp> = { codex: /^codex-cli (\S+)/m, claude: /^(\S+) \(Claude Code\)/m };
/** Passed on to the programs; keys and addresses of the environment are not. */
const PASSED = ["HOME", "USER", "LOGNAME", "PATH", "TMPDIR", "LANG", "SystemRoot", "USERPROFILE", "APPDATA"];
const PASSED_PROXIES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"];
const CODEX_TOOLS = ["shell_tool", "unified_exec", "apps", "browser_use", "computer_use", "plugins", "multi_agent"];
const CODEX_TOOL_ITEMS = ["command_execution", "file_change", "mcp_tool_call", "web_search"];
const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const KEY_VAR = "MODEL_CHECK_KEY";

const sum = (usage: Record<string, unknown> = {}, ...fields: string[]): number =>
  fields.reduce((n, f) => n + (typeof usage[f] === "number" ? (usage[f] as number) : 0), 0);

function hearCodex(e: Event, heard: Heard): void {
  const kind = e.item?.type ?? "";
  if (e.type === "item.completed" && kind === "agent_message")
    heard.text += `${heard.text && "\n"}${e.item?.text ?? ""}`;
  else if (CODEX_TOOL_ITEMS.includes(kind)) heard.tool = true;
  else if (kind === "error" && /service tier .*omitted/is.test(e.item?.message ?? "")) heard.slow = true;
  else if (e.type === "thread.started") heard.session = e.thread_id ?? "";
  else if (e.type === "turn.completed") heard.tokens = sum(e.usage, "input_tokens", "output_tokens");
  else if (e.type === "turn.failed") heard.error = e.error?.message || "turn failed";
}

function hearClaude(e: Event, heard: Heard): void {
  heard.session ||= e.session_id ?? "";
  if (e.type === "stream_event" && e.event?.delta?.type === "text_delta") heard.text += e.event.delta.text ?? "";
  if (e.type !== "result") return;
  heard.tokens = sum(
    e.usage,
    "input_tokens",
    "output_tokens",
    "cache_read_input_tokens",
    "cache_creation_input_tokens",
  );
  if (e.is_error) heard.error = e.result || e.subtype || "failed";
  else heard.text = e.result ?? heard.text;
}

function codexSettings({ model, effort, fast, magpie }: ClientQuestion, catalog: string): string {
  const lines = [`model = ${JSON.stringify(model)}`];
  if (catalog) lines.push(`model_catalog_json = ${JSON.stringify(catalog)}`);
  if (fast) lines.push(`service_tier = ${JSON.stringify(FAST_TIER)}`);
  if (effort) lines.push(`model_reasoning_effort = ${JSON.stringify(effort)}`);
  if (magpie) {
    lines.push(
      'model_provider = "check"',
      "[model_providers.check]",
      'name = "magpie"',
      `base_url = ${JSON.stringify(`${magpie.base}/v1`)}`,
      'wire_api = "responses"',
      "request_max_retries = 1",
      "stream_max_retries = 1",
      `http_headers = { "X-Magpie-Account" = ${JSON.stringify(encodeURIComponent(magpie.account))} }`,
      ...(magpie.key ? [`env_key = ${JSON.stringify(KEY_VAR)}`] : []),
    );
  }
  return [...lines, "[features]", ...CODEX_TOOLS.map((x) => `${x} = false`), ""].join("\n");
}

/** What Codex says of a failed request, without the parts that are about the request. */
const bare = (message: string): string =>
  message
    .replace(/^unexpected status \d{3}[^:]*:\s*/i, "")
    .replace(/,? url: \S+.*$/is, "")
    .replace(/\s*\(HTTP \d{3}[^)]*\)/i, "");

function failureOf(message: string): ApiError {
  const refused = /issue with the selected model/i.test(message) ? 404 : 502;
  const status = Number(message.match(/\b(?:status|error):?\s+(\d{3})\b/i)?.[1]) || refused;
  return new ApiError(status, bare(message).slice(0, ERROR_CHARS));
}

export function claudeSignIn(home = os.homedir()): string[] {
  try {
    const { oauthAccount } = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8")) as {
      oauthAccount?: { emailAddress?: string; organizationName?: string };
    };
    const { emailAddress: email, organizationName: organization } = oauthAccount ?? {};
    return email ? [email, `${email} · ${organization}`].map((x) => x.toLowerCase()) : [];
  } catch {
    return [];
  }
}

export class Clients {
  private readonly folder: string;
  private readonly named: Partial<Record<ClientId, string>>;
  private readonly searched: string;
  private readonly catalogs = new Map<string, { at: number; models: Promise<CodexModel[]> }>();
  private found: { at: number; clients: Promise<ClientInfo[]> } | null = null;

  constructor({
    folder,
    named = {},
    searched = process.env.PATH ?? "",
  }: {
    folder: string;
    named?: Partial<Record<ClientId, string>>;
    searched?: string;
  }) {
    this.folder = folder;
    this.named = named;
    this.searched = searched;
  }

  list(): Promise<ClientInfo[]> {
    if (!this.found || Date.now() - this.found.at > FOUND_MS)
      this.found = { at: Date.now(), clients: Promise.all([this.look("codex"), this.look("claude")]) };
    return this.found.clients;
  }

  private async look(id: ClientId): Promise<ClientInfo> {
    const named = this.named[id];
    const places = named ? [named] : this.searched.split(path.delimiter).map((d) => d && path.join(d, id));
    for (const bin of places) {
      const version = bin && (await this.versionOf(id, bin));
      if (version) return { id, bin, version, named: Boolean(named) };
    }
    return { id, bin: "", version: "", named: Boolean(named) };
  }

  private async versionOf(id: ClientId, bin: string): Promise<string> {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      if (!fs.statSync(bin).isFile()) return "";
    } catch {
      return "";
    }
    return new Promise((resolve) => {
      execFile(bin, ["--version"], { env: this.env(), timeout: VERSION_MS }, (_, out) =>
        resolve(String(out).match(PRINTS[id])?.[1] ?? ""),
      );
    });
  }

  async name(id: ClientId, bin: string): Promise<void> {
    if (bin && (!path.isAbsolute(bin) || !(await this.versionOf(id, bin))))
      throw new TextError(msg("There is no {name} at this path"), { name: CLIENT_NAMES[id] }, 400);
    if (bin) this.named[id] = bin;
    else delete this.named[id];
    this.found = null;
  }

  private env(more: Record<string, string> = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...more };
    for (const k of [...PASSED, ...PASSED_PROXIES, ...PASSED_PROXIES.map((x) => x.toLowerCase())])
      if (process.env[k]) env[k] = process.env[k];
    env.NO_PROXY = [process.env.NO_PROXY, "127.0.0.1", "localhost"].filter(Boolean).join(",");
    return env;
  }

  private catalogOf(base: string, key: string, version: string): Promise<CodexModel[]> {
    const had = this.catalogs.get(base);
    if (had && Date.now() - had.at < CATALOG_MS) return had.models;
    const models = fetch(`${base}/v1/models?client_version=${encodeURIComponent(version)}`, {
      headers: { "User-Agent": `codex_cli_rs/${version}`, ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      signal: AbortSignal.timeout(CATALOG_WAIT_MS),
    })
      .then(async (r) => ((await r.json()) as { models?: CodexModel[] }).models ?? [])
      .catch(() => {
        this.catalogs.delete(base);
        return [];
      });
    this.catalogs.set(base, { at: Date.now(), models });
    return models;
  }

  /** Codex runs a model it has no entry for with settings of a fallback, and without a service tier. */
  private async writeCatalog(home: string, { model, magpie }: ClientQuestion, version: string): Promise<string> {
    const models = magpie ? await this.catalogOf(magpie.base, magpie.key, version) : [];
    const entry = models.find((m) => m.slug === model) ?? models.find((m) => m.slug === `codex/${model}`);
    if (!entry) return "";
    const file = path.join(home, "models.json");
    fs.writeFileSync(file, JSON.stringify({ models: [{ ...entry, slug: model }] }), { mode: 0o600 });
    return file;
  }

  async ask(id: ClientId, question: ClientQuestion): Promise<ClientAnswer> {
    const { bin, version } = (await this.list()).find((c) => c.id === id) ?? { bin: "", version: "" };
    if (!bin) throw new TextError(msg("{name} is not found on this computer"), { name: CLIENT_NAMES[id] }, 400);
    question.signal.throwIfAborted();
    fs.mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    if (id === "claude") {
      const { model, prompt, effort, magpie } = question;
      const args = ["-p", "--restricted", "--strict-mcp-config", "--tools", "", "--disable-slash-commands"];
      args.push(
        "--no-session-persistence",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
      );
      args.push("--model", model, ...(CLAUDE_EFFORTS.includes(effort) ? ["--effort", effort] : []), "--", prompt);
      const env = magpie && {
        ANTHROPIC_BASE_URL: magpie.base,
        ANTHROPIC_AUTH_TOKEN: magpie.key || "local",
        ANTHROPIC_CUSTOM_HEADERS: `X-Magpie-Account: ${encodeURIComponent(magpie.account)}`,
      };
      return this.run(id, bin, args, this.env(env ?? {}), hearClaude, question);
    }
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "insights-codex-"));
    try {
      const catalog = await this.writeCatalog(home, question, version);
      fs.writeFileSync(path.join(home, "config.toml"), codexSettings(question, catalog), { mode: 0o600 });
      const args = ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only"];
      const env = this.env({ CODEX_HOME: home, ...(question.magpie?.key ? { [KEY_VAR]: question.magpie.key } : {}) });
      return await this.run(id, bin, [...args, "--", question.prompt], env, hearCodex, question);
    } finally {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  private run(
    id: ClientId,
    bin: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    hear: (e: Event, heard: Heard) => void,
    { signal, onDelta }: ClientQuestion,
  ): Promise<ClientAnswer> {
    return new Promise((resolve, reject) => {
      const heard: Heard = { text: "", tokens: 0, error: "", tool: false, slow: false, session: "" };
      const child = spawn(bin, args, { cwd: this.folder, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
      const kill = () => {
        try {
          process.kill(-(child.pid as number), "SIGTERM");
        } catch {
          child.kill();
        }
      };
      signal.addEventListener("abort", kill, { once: true });
      let rest = "";
      let said = "";
      let told = 0;
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        const lines = (rest + chunk).split("\n");
        rest = lines.pop() ?? "";
        for (const line of lines) {
          try {
            hear(JSON.parse(line) as Event, heard);
          } catch {}
        }
        if (heard.text.length > told) onDelta(heard.text.slice(told));
        told = heard.text.length;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        said = (said + chunk).slice(-ERROR_CHARS);
      });
      child.on("error", reject);
      child.on("close", (code) => {
        signal.removeEventListener("abort", kill);
        if (signal.aborted) reject(signal.reason);
        else if (heard.error || code) reject(failureOf(heard.error || said.trim() || `exit ${code}`));
        else if (heard.slow)
          reject(new TextError(msg("{name} did not ask for fast mode"), { name: CLIENT_NAMES[id] }, 400));
        else if (heard.tool)
          reject(new TextError(msg("{name} used a tool instead of answering"), { name: CLIENT_NAMES[id] }, 502));
        else resolve({ text: heard.text, tokens: heard.tokens, session: heard.session });
      });
    });
  }
}
