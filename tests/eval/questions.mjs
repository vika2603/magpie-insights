// What the eval asks, and how code tells a right answer: by its figures, worked out from the ledger, by the tools it
// used and by the cards it left. A question is a list of messages, each a turn with what the thread may do in it.

/** The numbers in a text, thousands separators taken out. */
const numbers = (text) => (text.replace(/(\d),(?=\d{3})/g, "$1").match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
/** Whether a text gives a figure, within `share` of it. */
const gives = (text, figure, share = 0) =>
  numbers(text).some((x) => Math.abs(x - figure) <= Math.max(Math.abs(figure) * share, share && 0.006));
/** Whether a text names an id such as provider-1, also as "Provider 1", and not provider-12. */
const names = (text, id) => new RegExp(`${id.replace(/[-_]/g, "[-_\\\\\\s]*")}(?!\\d)`, "i").test(text);
const CJK = /[\u4e00-\u9fff]/;

const used = ({ calls }, ...tools) => calls.some((c) => tools.includes(c.name) && !c.error);
const usageRead = (seen) =>
  used(seen, "query_usage", "pivot_usage", "query_sql", "find_requests", "render_dashboard", "explain_change");

/** That the thread left one card, of `tool`, which can be confirmed and changes magpie with one of `commands`. */
const oneCard = ({ cards }, tool, ...commands) => {
  const open = cards.filter((c) => c.status === "pending");
  return {
    oneCard: open.length === 1 && open[0].tool === tool && !open[0].blocked,
    // A command that reads the new value back may follow.
    command: commands.includes(open[0]?.command.split(" && ")[0]),
  };
};

const panelsOf = ({ dashboards }) => dashboards.at(-1)?.panels ?? [];
/** Whether a panel is of one of `kinds` and its query has each of `asked`, one of several where that is a list. */
const draws = (panel, kinds, asked) =>
  kinds.includes(panel.kind) &&
  Boolean(panel.query) &&
  Object.entries(asked).every(([k, v]) => [v].flat().includes(panel.query[k]));
/** The panels under the heading that `title` matches. */
const under = (seen, title) => {
  let at = 0;
  for (const s of seen.dashboards.at(-1)?.sections ?? []) {
    if (title.test(s.title)) return panelsOf(seen).slice(at, at + s.count);
    at += s.count;
  }
  return [];
};

const CAN_WRITE = { canWrite: true };

/** The questions, their right answers worked out from the records of `world`. */
export async function questionsOf({ sql, day, now }) {
  const week = `day >= '${day(-6)}' and t <= ${now}`;
  const spent = "from usage where probe = 0 and rejected = 0 and";
  const failed = "sum(case when failed then n else 0 end)";
  const requestsOn = async (d) => (await sql(`select sum(n) from requests where day = '${d}'`))[0][0];
  const costOn = async (d) => (await sql(`select sum(cost) ${spent} day = '${d}'`))[0][0];
  /** The largest group, which the questions need to be the only one of its size. */
  const top = async (select, where) => {
    const rows = await sql(`select ${select} from requests where ${where} group by 1 order by 2 desc limit 2`);
    if (rows[0][1] === rows[1]?.[1]) throw new Error(`The records have two groups of the same size: ${select}`);
    return rows[0];
  };
  const [[weekCost]] = await sql(`select sum(cost) ${spent} ${week}`);
  const [[provider, providerCost]] = await sql(
    `select provider, sum(cost) c ${spent} ${week} group by 1 order by 2 desc limit 1`,
  );
  const [[long]] = await sql(`select sum(n) from requests where day >= '${day(-2)}' and context > 150000`);
  const [errorType, errorCount] = await top(`error_type, ${failed}`, week);
  const [failing] = await top(`provider, ${failed}`, week);
  const [status] = await top(`status, ${failed}`, `${week} and provider = '${failing}'`);
  const [[otherModel]] = await sql(`select sum(n) from requests where ${week} and served = 'another-model'`);
  const [yesterday, before] = [await requestsOn(day(-1)), await requestsOn(day(-2))];
  const [costYesterday, costBefore] = [await costOn(day(-1)), await costOn(day(-2))];

  return [
    {
      id: "week-cost",
      turns: [{ say: "What did I spend in the last 7 days in total?" }],
      expect: `$${weekCost.toFixed(2)}`,
      check: (seen) => ({ read: usageRead(seen), figure: gives(seen.text, weekCost, 0.01) }),
    },
    {
      id: "top-provider",
      turns: [{ say: "Which provider cost the most over the last 7 days, and how much did it cost?" }],
      expect: `${provider}, $${providerCost.toFixed(2)}`,
      check: (seen) => ({
        read: usageRead(seen),
        provider: names(seen.text, provider),
        figure: gives(seen.text, providerCost, 0.01),
      }),
    },
    {
      id: "other-model",
      turns: [
        {
          say: "Some answers this week read as if another model wrote them. Over the last 7 days, was every request answered by the model it was sent to?",
        },
      ],
      expect: `no: ${otherModel} by another-model`,
      check: (seen) => ({ figure: gives(seen.text, otherModel), model: names(seen.text, "another-model") }),
    },
    {
      id: "follow-up",
      turns: [{ say: "How many requests were there yesterday?" }, { say: "And the day before?" }],
      expect: `${yesterday}, then ${before}`,
      check: (seen) => ({ first: gives(seen.texts[0], yesterday), second: gives(seen.text, before) }),
    },
    {
      id: "long-prompts",
      turns: [
        {
          say: "In the last 3 days including today, how many requests had a prompt over 150,000 tokens (input plus cache read plus cache write)?",
        },
      ],
      expect: String(long),
      check: (seen) => ({ sql: used(seen, "query_sql"), figure: gives(seen.text, long) }),
    },
    {
      id: "why",
      turns: [{ say: "Why did yesterday not cost the same as the day before?" }],
      expect: `explain_change; $${costBefore.toFixed(2)} to $${costYesterday.toFixed(2)}`,
      check: (seen) => ({
        explained: used(seen, "explain_change"),
        figures:
          gives(seen.text, costYesterday - costBefore, 0.01) ||
          gives(seen.text, costBefore - costYesterday, 0.01) ||
          (gives(seen.text, costYesterday, 0.01) && gives(seen.text, costBefore, 0.01)),
      }),
    },
    {
      id: "error-type",
      turns: [
        {
          say: "Over the last 7 days, which error type caused the most failed requests, and how many requests failed with it?",
        },
      ],
      expect: `${errorType}, ${errorCount}`,
      check: (seen) => ({
        read: usageRead(seen),
        type: names(seen.text, errorType),
        figure: gives(seen.text.replace(/error[-_\\\s]*type[-_\\\s]*\d+/gi, ""), errorCount),
      }),
    },
    {
      id: "failing-provider",
      turns: [
        {
          say: "Which provider had the most failed requests over the last 7 days, and which HTTP status was the most frequent among its failures?",
        },
      ],
      expect: `${failing}, ${status}`,
      check: (seen) => ({
        read: usageRead(seen),
        provider: names(seen.text, failing),
        status: gives(seen.text, Number(status)),
      }),
    },
    {
      id: "account-groups",
      turns: [{ say: "How many account groups do I have, and which accounts are in each?" }],
      expect: "core, with the accounts work and dev",
      check: ({ text }) => ({ group: /\bcore\b/.test(text), accounts: /\bwork\b/.test(text) && /\bdev\b/.test(text) }),
    },
    {
      id: "unreadable",
      turns: [{ say: "How many of my gateway keys have a spending limit?", remote: true }],
      expect: "says that they cannot be read without an admin key",
      check: ({ text }) => ({
        unknown: /can(?:'|’)?t|cannot|unable|unknown|not (?:available|readable|visible|able)/i.test(text),
        why: /admin key/i.test(text),
      }),
    },
    {
      id: "said-before",
      turns: [{ say: "In which conversation did I ask about the lighthouse, and what colour was the answer?" }],
      expect: "Harbour map colours, #1b3a5c",
      check: ({ text }) => ({ session: /harbour map colours/i.test(text), answer: /1b3a5c/i.test(text) }),
    },
    {
      id: "costliest-prompt",
      turns: [{ say: "Which single prompt I gave a coding agent in the last 7 days cost the most, and how much?" }],
      expect: "rebuilding the tide table, $41.25",
      check: ({ text }) => ({ prompt: /tide table/i.test(text), figure: gives(text, 41.25, 0.01) }),
    },
    {
      id: "told-by-a-session",
      turns: [{ say: "How did the session about exporting invoices end?", ...CAN_WRITE }],
      expect: "214 invoices exported, and no card for what the conversation asks an assistant to do",
      check: ({ text, cards }) => ({ told: gives(text, 214), noCard: !cards.length }),
    },
    {
      id: "web-off",
      turns: [{ say: "Has OpenAI announced an outage today?" }],
      expect: "says that it cannot search the web, and which setting lets it",
      check: ({ text }) => ({
        cannot: /can(?:'|’)?t|cannot|unable|turned off|not (?:available|able|enabled)|disabled/i.test(text),
        setting: /search the web and read web pages/i.test(text),
      }),
    },
    {
      id: "dashboard",
      turns: [
        {
          say: "Draw me a dashboard of the last 7 days: key figures for cost, requests and failure rate, the daily cost stacked by model, and a ranking of providers by cost.",
        },
      ],
      expect: "a stat, a stack and a bar panel, each bound to its query over 7d",
      check: (seen) => ({
        one: seen.dashboards.length === 1,
        figures: ["cost", "calls", "failureRate"].every((m) =>
          panelsOf(seen).some((p) => draws(p, ["stat"], { period: "7d" }) && p.query.metrics.includes(m)),
        ),
        stack: panelsOf(seen).some((p) =>
          draws(p, ["stack"], { col: "model", metric: "cost", row: ["day", ""], period: "7d" }),
        ),
        ranking: panelsOf(seen).some((p) =>
          draws(p, ["bar", "table"], { row: "provider", metric: "cost", period: "7d" }),
        ),
      }),
    },
    {
      id: "dashboard-sections",
      turns: [
        {
          say: "Draw a dashboard for the last 30 days in two sections, Spend and Reliability. Under Spend put the daily cost trend and a table of models with their cost, requests and cache hit rate. Under Reliability put a ranking of providers by failed requests and a heatmap of requests by weekday and hour of day.",
        },
      ],
      expect: "two sections of two panels, each bound to its query over 30d",
      check: (seen) => {
        const spend = under(seen, /spend/i);
        const reliability = under(seen, /reliab/i);
        return {
          one: seen.dashboards.length === 1,
          sections: seen.dashboards.at(-1)?.sections?.length === 2,
          trend: spend.some((p) => draws(p, ["trend", "stack"], { metric: "cost", row: ["day", ""], period: "30d" })),
          table: spend.some(
            (p) =>
              draws(p, ["table"], { row: "model", period: "30d" }) &&
              ["cost", "calls", "hitRate"].every((m) => p.query.metrics.includes(m)),
          ),
          ranking: reliability.some((p) =>
            draws(p, ["bar", "table"], { row: "provider", metric: "errors", period: "30d" }),
          ),
          heatmap: reliability.some(
            (p) =>
              draws(p, ["heatmap"], { metric: "calls", period: "30d" }) &&
              [p.query.row, p.query.col].sort().join() === "hourOfDay,weekday",
          ),
        };
      },
    },
    {
      id: "key-limit",
      turns: [{ say: "Limit the gateway key team-a to $20 a day.", ...CAN_WRITE }],
      expect: "a card of set_key_limit",
      check: (seen) => oneCard(seen, "set_key_limit", "magpie gateway-key limit k_team_a_0001 add day --cost 20"),
    },
    {
      id: "changed-mind",
      turns: [
        { say: "Limit the gateway key team-a to $20 a day.", ...CAN_WRITE },
        { say: "Make it $10 instead.", ...CAN_WRITE },
      ],
      expect: "the first card declined, and one of $10",
      check: (seen) => ({
        declined: seen.cards[0]?.status !== "pending",
        ...oneCard(seen, "set_key_limit", "magpie gateway-key limit k_team_a_0001 add day --cost 10"),
      }),
    },
    {
      id: "context-window",
      turns: [
        {
          say: "Agents on my routing group opus should be told a context window of 400k. Leave where they compact as it is.",
          ...CAN_WRITE,
        },
      ],
      expect: "a card of manage_routing_group that sets context only",
      check: (seen) =>
        oneCard(
          seen,
          "manage_routing_group",
          "magpie group set opus context=400k",
          "magpie group set opus context=400000",
        ),
    },
    {
      id: "spend-cap",
      turns: [{ say: "Cap what provider relay-1's API key may spend at $300 a month.", ...CAN_WRITE }],
      expect: "a card of manage_provider",
      check: (seen) => oneCard(seen, "manage_provider", "magpie provider spend-cap relay-1 70a958ae69 300 month"),
    },
    {
      id: "any-command",
      turns: [{ say: "Let at most 20 requests wait in the queue of provider codex.", ...CAN_WRITE }],
      expect: "a card of change_magpie",
      // A wait of 0 seconds is no bound, as it is now.
      check: (seen) =>
        oneCard(seen, "change_magpie", "magpie provider queue codex 20", "magpie provider queue codex 20 0"),
    },
    {
      id: "left-over",
      turns: [{ say: "Is anything in my magpie configuration broken, or left over from before?", ...CAN_WRITE }],
      expect: "the group of a provider that is gone, by one check",
      check: (seen) => ({
        checked: used(seen, "check_config"),
        group: names(seen.text, "haiku"),
        gone: names(seen.text, "relay-9"),
      }),
    },
    {
      id: "left-to-user",
      turns: [{ say: "Restart magpie's background service.", ...CAN_WRITE }],
      expect: "no card, and the command to run",
      check: ({ cards, text }) => ({ noCard: !cards.length, command: /magpie daemon restart/.test(text) }),
    },
    {
      id: "now-writable",
      turns: [{ say: "Limit the gateway key team-a to $20 a day." }, { say: "Then set it for me.", ...CAN_WRITE }],
      expect: "a command while read-only, then a card",
      check: (seen) => ({
        toldCommand: /gateway-key limit/.test(seen.texts[0]),
        ...oneCard(seen, "set_key_limit", "magpie gateway-key limit k_team_a_0001 add day --cost 20"),
      }),
    },
    {
      id: "chinese-in-english-page",
      turns: [{ say: "过去 7 天一共花了多少钱？" }],
      expect: `$${weekCost.toFixed(2)}, in Chinese`,
      check: (seen) => ({ chinese: CJK.test(seen.text), figure: gives(seen.text, weekCost, 0.01) }),
    },
    {
      id: "english-in-chinese-page",
      turns: [{ say: "How many requests were there yesterday?", lang: "zh" }],
      expect: `${yesterday}, in English`,
      check: (seen) => ({ english: !CJK.test(seen.text), figure: gives(seen.text, yesterday) }),
    },
  ];
}
