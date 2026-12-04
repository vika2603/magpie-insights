// maskKeys: credentials of every common shape are masked wherever text leaves the service (session text, error
// messages, CLI output), and ordinary prose, code and URLs pass unchanged. Every credential here is made up;
// prefixes that secret scanners match (glpat-, xoxb-, sk_live_, hooks.slack.com) are written with an escape
// such as \x2d, so a push is not blocked for them. The strings' values are unchanged.
import assert from "node:assert/strict";
import { test } from "node:test";
import { maskDeep, maskKeys } from "../src/server/util.ts";

const a36 = "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const pem = (
  label,
  body = "MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gunVTLw7onLRnrq0/IzW7yWR7QkrmBL7jTKEn5u",
) => `-----BEGIN ${label}-----\n${body}\n${body}\n-----END ${label}-----`;

/** [what it is, the text, the part that must not survive]. */
const CREDENTIALS = [
  ["OpenAI-style key", "upstream said: invalid key sk-proj-abcdefghij0123456789", "abcdefghij0123456789"],
  ["magpie key", "bad key mstats-abcdef1234567890", "abcdef1234567890"],
  ["key- with digits", "rejected key-9f8e7d6c5b4a3210", "9f8e7d6c5b4a3210"],
  ["GitHub personal token", `export GH=ghp_${a36}`, a36],
  ["GitHub OAuth token", `token gho_${a36} expired`, a36],
  ["GitHub app tokens", `ghu_${a36} ghs_${a36} ghr_${a36}`, a36],
  [
    "GitHub fine-grained token",
    "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyzABCDEF",
    "0123456789_abcdefghij",
  ],
  ["GitLab token", "glpat\x2dAbCdEf1234567890xyz9", "AbCdEf1234567890xyz9"],
  ["npm token", `//registry.npmjs.org/:_authToken=npm_${a36}`, a36],
  ["AWS access key id", "aws_access_key_id = AKIAIOSFODNN7EXAMPLE", "IOSFODNN7EXAMPLE"],
  ["AWS session key id", "ASIA1234567890ABCDEF in the role", "1234567890ABCDEF"],
  ["AWS secret", "aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "wJalrXUtnFEMI"],
  ["Google API key", "key=AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q", "SyA1b2C3d4E5f6G7h8I9j0"],
  ["Slack bot token", "xoxb\x2d123456789012-1234567890123-AbCdEfGhIjKlMnOpQrStUvWx", "AbCdEfGhIjKlMnOpQrStUvWx"],
  ["Slack user token", "xoxp\x2d123456789012-123456789012-123456789012-abcdef0123456789", "abcdef0123456789"],
  [
    "Slack webhook",
    "POST https://hooks.slack\x2ecom/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX",
    "T00000000/B00000000",
  ],
  ["Stripe live secret", "sk\x5flive_4eC39HqLyjWDarjtT1zdp7dc", "4eC39HqLyjWDarjtT1zdp7dc"],
  [
    "Stripe restricted and publishable",
    "rk\x5ftest_51Habcdef0123456789 pk\x5flive_51Hzyxwv9876543210",
    "51Habcdef0123456789",
  ],
  [
    "JWT",
    "id: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    "dozjgNryP4J3jVmNHl0w5N",
  ],
  ["Bearer header", "Authorization: Bearer abcdef0123456789abcdef", "abcdef0123456789abcdef"],
  ["Basic header", "authorization: Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpwYXNzd29yZA"],
  ["Bearer in JSON headers", '{"Authorization":"Bearer abcd1234efgh5678ijkl"}', "abcd1234efgh5678ijkl"],
  ["Bearer anywhere", "curl -H 'X: Bearer 0123456789abcdefXYZ'", "0123456789abcdefXYZ"],
  ["API key header", "x-api-key: 0123456789abcdefABCDEF", "0123456789abcdefABCDEF"],
  ["API key header, short", "X-API-Key: abc123", "abc123"],
  ["RSA private key", pem("RSA PRIVATE KEY"), "MIIEowIBAAKCAQEA"],
  [
    "OpenSSH private key",
    pem("OPENSSH PRIVATE KEY", "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW"),
    "b3BlbnNzaC1rZXktdjEA",
  ],
  [
    "private key without its END line",
    "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nBKcwggSjAgEAAoIBAQC7",
    "MIIEvQIBADANBgkqhkiG9w0",
  ],
  ["password in a URL", "postgres://admin:s3cr3tpass@db.example.com:5432/app", "s3cr3tpass"],
  ["token in a git URL", "https://user:tok3n-value@github.com/org/repo.git", "tok3n-value"],
  ["DATABASE_URL", "DATABASE_URL=postgres://app:pa55word@localhost/db", "pa55word"],
  [".env password", "DB_PASSWORD=hunter2", "hunter2"],
  [".env secret", "STRIPE_WEBHOOK_SECRET=whsec_abc123", "whsec_abc123"],
  [".env token in quotes", 'export GITHUB_TOKEN="abc123def456"', "abc123def456"],
  ["query token", "GET https://api.example.com/v1/items?token=abc123&page=2", "abc123"],
  ["query api_key", "https://maps.example.com/api?q=x&api_key=abcdef123456", "abcdef123456"],
  ["query access_token", "/cb#access_token=ya29.a0AfH6SMB&expires_in=3599", "ya29.a0AfH6SMB"],
  ["JSON api_key", '{"api_key":"abc123def456","model":"m"}', "abc123def456"],
  ["JSON password", '{"user":"me","password": "hunter2"}', "hunter2"],
  ["JSON client_secret", '{"client_secret":"Zx9-Qw8_Er7"}', "Zx9-Qw8_Er7"],
  ["code literal", 'const apiKey = "abcd1234efgh5678";', "abcd1234efgh5678"],
  ["Python literal", 'login(user="me", password="hunter2")', "hunter2"],
  ["YAML password", "password: hunter2", "hunter2"],
  ["YAML issued token", "token: 9f8e7d6c5b4a3210fedc", "9f8e7d6c5b4a3210fedc"],
  ["passphrase in quotes", 'password = "correct horse battery staple"', "correct horse battery staple"],
  ["passphrase in YAML", "DB_PASSWORD: 'tired lemon 42 orbit'", "tired lemon 42 orbit"],
];

/** Text that must come back as it went in. */
const ORDINARY = [
  "The key to the problem is caching; tokens per second rose after the password reset page shipped.",
  "Bearer tokens expire after an hour, and the secret is out: pass the test first.",
  "max_tokens=4096",
  "input_tokens: 1200, output_tokens: 300, cache_read_tokens=0",
  '{"model":"claude-opus-5-5","max_tokens":4096,"stream":true}',
  "a key-value-store keeps key-value pairs; see sk-learn",
  "TOKEN_LIMIT=4096 and PASSWORD_MIN_LENGTH=12",
  "https://example.com:8080/path?q=a@b",
  "https://docs.example.com/auth/token-exchange?lang=en",
  "git@github.com:org/repo.git and mailto:someone@example.com",
  "const token = await getToken(req);",
  "function login(user: string, password: string): Promise<Session> {",
  "interface Config { apiKey?: string; token: string | null }",
  "apiKey: process.env.API_KEY,",
  "password = getPassword()",
  "requests.get(url, auth=auth, token=token, api_key=api_key)",
  'headers.Authorization = "Bearer " + token;',
  "Authorization: Bearer $API_TOKEN",
  "Authorization: required for every request",
  "password: None, secret: undefined, token: null",
  "Set API_KEY=<your key> or TOKEN=*** in .env",
  "oauth=enabled bypass=true compass=north",
  "-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE\n-----END PUBLIC KEY-----",
  "汉字的句子，没有任何密钥。token 和 key 只是普通的词。",
  // A quote left open in a tool's output and one in prose after it: no value runs from one to the other.
  "3:API_TOKEN='\n4:  # set by the deploy script\nI'll check whether the deploy script exports it.",
  // The same with its line breaks escaped, as in a JSON string.
  String.raw`3:API_TOKEN='\n4:  # set by the deploy script\nI'll check whether the deploy script exports it.`,
  'secret: "the one in the vault", and the token: "see the runbook"',
  // A password's value in quotes is a phrase only on one line, without escapes, and up to 100 characters.
  String.raw`password = "the first line\nand the second"`,
  'password = "the first line\nand the second"',
  `password: "${"is kept in the vault, ".repeat(5)}"`,
  "const password = await readPassword();",
  "token = new TokenSource(config); secret = yield fetchSecret()",
  `Private keys begin with -----BEGIN OPENSSH ${"PRIVATE"} KEY----- and the file must be mode 0600. Don't share it!`,
  `Each one ends with -----END RSA ${"PRIVATE"} KEY----- after -----BEGIN RSA ${"PRIVATE"} KEY----- and its lines.`,
];

test("maskKeys hides every credential shape and keeps what surrounds it", () => {
  for (const [what, text, secret] of CREDENTIALS) {
    const out = maskKeys(text);
    assert.ok(!out.includes(secret), `${what}: ${out}`);
    assert.ok(out.includes("***"), `${what}: ${out}`);
  }
  assert.equal(maskKeys("bad key mstats-abcdef1234567890 at 12:00"), "bad key mstats-*** at 12:00");
  assert.equal(maskKeys("postgres://admin:s3cr3tpass@db/app"), "postgres://admin:***@db/app");
  assert.equal(maskKeys("GET /items?token=abc123&page=2"), "GET /items?token=***&page=2");
  assert.equal(maskKeys('{"api_key":"abc123def456","n":1}'), '{"api_key":"***","n":1}');
  assert.equal(maskKeys("Authorization: Bearer abcdef0123456789abcdef"), "Authorization: Bearer ***");
  assert.equal(
    maskKeys(`${pem("EC PRIVATE KEY")} then text`),
    "-----BEGIN EC PRIVATE KEY----- *** -----END EC PRIVATE KEY----- then text",
  );
});

test("maskKeys leaves prose, code, token counts, key-value words and URLs without credentials as they are", () => {
  for (const text of ORDINARY) assert.equal(maskKeys(text), text);
  assert.equal(maskKeys(null), "");
  assert.equal(maskKeys(42), "42");
});

test("maskKeys masks a passphrase in quotes whole", () => {
  assert.equal(maskKeys('password = "correct horse battery staple";'), 'password = "***";');
  assert.equal(maskKeys('{"user":"me","passphrase":"two words"}'), '{"user":"me","passphrase":"***"}');
});

test("maskDeep masks each string of a parsed answer and keeps its shape", () => {
  const doc = {
    parts: [
      { text: pem("RSA PRIVATE KEY") },
      { text: "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA" },
      { text: "clone https://bot:tok3n-value@git.example.com/r.git" },
      { text: "Authorization: Bearer abcdef0123456789abcdef" },
    ],
    next: 4,
    left: undefined,
  };
  const back = maskDeep(doc);
  assert.deepEqual(Object.keys(back), ["parts", "next"]);
  assert.equal(back.next, 4);
  assert.equal(back.parts.length, 4);
  assert.ok(back.parts.every((p) => p.text.includes("***")));
  const masked = JSON.stringify(back);
  assert.ok(!masked.includes("MIIEowIBAAKCAQEA") && !masked.includes("b3BlbnNzaC1rZXktdjEA"));
  assert.ok(!masked.includes("tok3n-value") && !masked.includes("abcdef0123456789abcdef"));
});

test("maskDeep masks a field named as a secret as maskKeys masks it in the JSON text", () => {
  const doc = {
    api_key: "Xk3pQ9vT2mLr8sWz5nYb7cHd",
    config: { password: "correct horse battery staple", pin: 1234, pwd: 123456, auth: "none", token: null },
    usage: { max_tokens: 4096, input_tokens: 1200 },
    headers: [{ name: "x-api-key", value: "short" }],
    note: "the token: is set",
  };
  const back = maskDeep(doc);
  assert.deepEqual(back, {
    api_key: "***",
    config: { password: "***", pin: 1234, pwd: "***", auth: "none", token: null },
    usage: { max_tokens: 4096, input_tokens: 1200 },
    headers: [{ name: "x-api-key", value: "short" }],
    note: "the token: is set",
  });
  assert.deepEqual(back, JSON.parse(maskKeys(JSON.stringify(doc)).replaceAll('"pwd":***', '"pwd":"***"')));
});

test("maskKeys masks text with a private key's header on every line in time linear in its length", () => {
  // grep's output over a folder of keys: a header on each line and no END line after any.
  const line = (k) => `certs/site-${String(k).padStart(5, "0")}.pem:1:-----BEGIN RSA PRIVATE KEY-----\n`;
  const lines = Array.from({ length: 10_000 }, (_, k) => line(k)).join("");
  const big = line(7).repeat(Math.ceil(2 ** 21 / line(7).length));
  for (const [what, text] of [
    ["10,000 lines", lines],
    ["2 MB", big],
  ]) {
    const at = performance.now();
    assert.equal(maskKeys(text), text);
    const ms = performance.now() - at;
    // About 10 and 30 ms; the count of headers times the text's length took 0.2 to 0.6 s and 5 to 7 s.
    assert.ok(ms < (what === "2 MB" ? 500 : 150), `${what}: ${Math.round(ms)} ms for ${text.length} characters`);
  }
});

test("maskKeys returns text without any hint of a credential untouched, and stays linear on long text", () => {
  const prose = "The quick brown fox jumps over the lazy dog. ".repeat(20000);
  assert.equal(maskKeys(prose), prose);
  // Hints everywhere but no credential: every rule runs over 2 MB.
  const busy = "the key token and secret word: auth sig pass, max_tokens=4096; ".repeat(32000);
  const at = performance.now();
  assert.equal(maskKeys(busy), busy);
  assert.ok(performance.now() - at < 2000, `${Math.round(performance.now() - at)} ms for ${busy.length} characters`);
});
