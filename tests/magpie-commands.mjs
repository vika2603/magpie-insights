// Commands of magpie 0.1.5959 as its source has them, for the tests of the assistant's rules on commands
// (src/server/tools/commands.ts); names and values are made up.

const list = (text) =>
  text
    .split(";")
    .map((x) => x.trim())
    .filter(Boolean);

/** Those that only read. */
export const READS = list(`
  version; help; licenses; healthcheck; autostart; ls; agents; claude launcher; claude-desktop launcher;
  claude-desktop launcher claude-dir; claude-code; claude-code runs; profiles; data; status; lan; mtls; log -n 200;
  update check; update auto; update channel; accounts discovery; accounts alias claude me@example.com;
  accounts alias codex me@example.com; accounts switch-only codex; accounts switch-only claude;
  accounts switch-only agy-cli; accounts auto-switch agy-cli; accounts access-only codex me@example.com; tools;
  tools web_search; providers; models; models codex; provider fallback openai; provider account-models openai;
  provider account-models openai me@example.com; provider account-concurrency openai;
  provider account-concurrency openai me@example.com; provider account-weight openai;
  provider account-weight openai me@example.com; provider key-rate openai; provider key-rate openai work;
  provider endpoint-rate openai; provider endpoint-rate openai chat; provider key-balance openai;
  provider key-balance openai work; provider spend-cap openai; provider spend-cap openai work;
  provider budget openai; provider pool openai; provider queue openai; provider rpm openai; provider sessions openai;
  provider first-token openai; provider at-once openai; provider quota-rest openai; provider rest-cap openai;
  provider refresh-every openai; provider auto-include openai; provider account-cap codex; model names; model prices;
  model wires; model aliases; model disabled; model specs; model ids; model apis; model apis relay;
  model name openai/gpt-5; model efforts openai/gpt-5; model price openai/gpt-5; model context openai/gpt-5;
  model output openai/gpt-5; model wire openai/gpt-5; model id openai/gpt-5; model api openai/gpt-5;
  model tier openai/gpt-5; model alias openai/gpt-5; model spec openai/gpt-5; model suffix; model compact;
  model compact claude; model compact codex; model compact grok; model compact-pct claude; model compact-pct codex;
  model compact-pct grok; model compact-pct qwen; model window codex; model context-cap; groups; group show coding;
  group template; group auto; group auto skip; group auto one; group rule coding; visible; visible codex;
  search count; gateway-key list; gateway-key limit abc; gateway-key models abc; gateway-key aliases abc;
  gateway-key mcp abc; gateway-key accounts abc; gateway-key quotas abc; gateway-key kinds abc;
  gateway-key concurrency abc; gateway-key sessions abc; gateway-key tier abc; gateway-key routing abc;
  gateway-key redact abc; gateway-key access abc; gateway-key admin abc; gateway-key memory abc;
  gateway-key issuer abc; gateway-key oidc; gateway-key groups; quota history; quota auto-reset;
  quota auto-reset lead; quota auto-reset days; quota auto-reset wait; quota credits; quota alert;
  plugin autoupdate example; plugin builtin; plugin registry
`);

/** Those that change something, by the tool that plans the change. */
export const CHANGES = Object.entries({
  manage_magpie: `
    update; update auto off; update channel every; plugin update; plugin off example
  `,
  change_magpie: `
    claude-desktop launcher claude-dir on; claude-code runs 3; use work; rm work; accounts discovery off;
    accounts auto-switch agy-cli on; provider account-models openai me@example.com gpt-5;
    provider key-rate openai work 0.8; provider endpoint-rate openai chat 0.8; provider key-balance openai work 20;
    provider budget openai day 5; provider queue openai 10; provider at-once openai 1;
    provider refresh-every openai 6h; provider auto-include openai gpt-*; model wire openai/gpt-5 x;
    model id openai/gpt-5 x; model api relay/gpt-5 chat; model api openai/gpt-5 chat; model tier openai/gpt-5 fast;
    model suffix off; model suffix claude; model compact off; model compact 500k; model compact claude off;
    model compact codex off; model compact grok off; model compact-pct claude 80; model compact-pct codex 80;
    model compact-pct grok 80; model compact-pct qwen 80; model window codex gpt-5=400k; model context-cap off;
    group template smart; group auto off; group auto skip openai; group auto one off; group rule rm coding 1;
    visible codex openai/gpt-5; visible codex --only-picked; search count 5; search off exa;
    gateway-key aliases abc none; gateway-key mcp abc none; gateway-key kinds abc all; gateway-key tier abc fast;
    gateway-key routing abc order; gateway-key redact abc off; plugin autoupdate example off; plugin builtin off grok
  `,
  manage_account: `
    accounts alias claude me@example.com Work; accounts alias claude me@example.com --clear;
    accounts alias codex me@example.com Work; accounts switch codex me@example.com; accounts switch codex next;
    accounts switch claude next
  `,
  manage_provider: `
    accounts switch-only codex on; accounts switch-only claude on; accounts switch-only agy-cli on;
    provider account-concurrency openai me@example.com 2; provider account-weight openai me@example.com 3;
    provider spend-cap openai work 5; provider pool openai --stop on; provider rpm openai 20;
    provider sessions openai 2; provider first-token openai 30; provider quota-rest openai 6h;
    provider rest-cap openai off; provider account-cap codex me@example.com 80;
    provider account-cap codex me@example.com --window "7 days" none;
    provider account-cap codex me@example.com --window "7 days" --amount 100
  `,
  manage_model: `
    model disable openai/gpt-5; model name openai/gpt-5 X; model price openai/gpt-5 1,2,0,0; model alias gpt-5 fast;
    model spec openai/gpt-5 --context=200k; model efforts openai/gpt-5 high; model price openai/gpt-5 --reset;
    model context openai/gpt-5 200k; model output openai/gpt-5 32k; model alias openai/gpt-5 fast
  `,
  set_provider_fallback: `
    provider fallback openai none
  `,
  manage_routing_group: `
    group add x models=openai/gpt-5; group rm coding
  `,
  set_key_limit: `
    gateway-key limit abc off; gateway-key limit abc reset
  `,
  set_key_models: `
    gateway-key models abc all
  `,
  set_key_accounts: `
    gateway-key accounts abc all
  `,
  manage_gateway_key: `
    gateway-key quotas abc on; gateway-key access abc full; gateway-key memory abc on
  `,
  set_key_concurrency: `
    gateway-key concurrency abc off; gateway-key sessions abc off
  `,
  manage_account_group: `
    gateway-key groups remove g1; gateway-key groups set g1
  `,
  manage_quota: `
    quota auto-reset on; quota reset; quota auto-reset lead 30m; quota auto-reset days 3; quota auto-reset wait 10m;
    quota credits off; quota alert 80; quota alert --balance 5
  `,
}).flatMap(([tool, text]) => list(text).map((command) => ({ tool, command })));

/** Those that run until they are stopped, open a window, or talk to a program over stdin. */
export const ENDLESS = list(`
  claude run --help; claude run; claude-code run; x1 run; log -f; log -n 200 -f; log --follow; app; gui; panel; tray;
  -Embedding; tui; web; serve; mcp; mcp browser; fast-tools mcp; claude-mcp-helper; claude-tui-helper; codex-relay;
  tui-helper; mcp-helper; run-code-helper
`);

/** The rest: each runs as it is written, once the user confirms its card; some are written wrongly, as magpie says then. */
export const OTHERS = list(`
  licenses x; healthcheck --addr=example.com:80; autostart on; ls codex; agents uninstall codex; claude launcher add;
  claude-desktop launcher add; claude-code install; data move --home; data cancel; status --addr=example.com:80;
  lan on; mtls issue phone; https; log; update check --proxy=http://example.com; update --force;
  accounts access-only codex me@example.com on; tool web_search hello; tools web_search hello; providers add x;
  provider keys openai; models codex gpt-5; model names x; model prices x; model wires x; model aliases x;
  model disabled x; model specs x; model ids x; group show coding x; gateway-key rotate abc; gateway-key admin abc any;
  gateway-key issuer abc on; gateway-key oidc remove r1; gateway-key oidc add --key abc; quota; quota refresh codex;
  plugin registry https://example.com; agent config x1; agents uninstall x1; x1 x1; x1 env; claude launcher remove;
  claude-desktop launcher remove; claude-code remove; backup; restore x1; uninstall; uninstall --data-after x1;
  uninstall --window; data move x1; daemon; daemon web; daemon install; daemon uninstall; daemon start; daemon stop;
  daemon restart; https on; https trust; https import x1; https remove; https ca; mtls on; mtls issue x1;
  mtls revoke x1; heap; cpu; goroutines; update mirror; agent-disconnect-dry-run x1; magpie://; ccswitch://; import x1;
  tool x1; provider x1; provider keys x1; group share x1; group import x1; search; settings;
  accounts signin workbuddy switch x1; accounts access-only codex x1 on; accounts add x1; accounts forget x1 x1;
  accounts import x1 x1; accounts export x1; quota wait x1; sessions relocate-claude; artifacts; artifacts open x1;
  artifacts open-shared x1; artifacts share x1; library; library mcp show x1; library native; library rtk install;
  library rtk upgrade; library rtk path; library project export x1; library project export x1 x1;
  library project apply x1 x1; plugin add x1; plugin rm x1; plugin options x1; plugin login x1; plugin logout x1;
  plugin move x1; plugin dump; webdav; webdav on; webdav set x1; webdav now; webdav auto x1; webdav follow on;
  webdav restore; webdav undo; webdav undo-sync; webdav upload; webdav dismiss; webdav off; s3; s3 on; s3 set x1;
  s3 now; s3 auto x1; s3 follow on; s3 restore; s3 undo; s3 undo-sync; s3 upload; s3 dismiss; s3 off; github;
  github on; github set x1; github now; github auto x1; github follow on; github restore; github undo;
  github undo-sync; github upload; github dismiss; github off; azure; azure on; azure set x1; azure now; azure auto x1;
  azure follow on; azure restore; azure undo; azure undo-sync; azure upload; azure dismiss; azure off
`);
