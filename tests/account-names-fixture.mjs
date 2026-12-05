// magpie's account list as the account-name tests read it, with the cases a real gateway's list was observed to have: aliases, the same email on
// two providers, one alias on two providers, one alias twice within a provider, and an upstream key.
export const ACCOUNTS = [
  {
    provider: "claude",
    kind: "account",
    id: "c1",
    pin: "claude/c1",
    user: "ann@mail.test",
    label: "work",
    providerName: "Claude",
  },
  {
    provider: "claude",
    kind: "account",
    id: "c2",
    pin: "claude/c2",
    user: "bob@mail.test",
    label: "bob@mail.test",
    providerName: "Claude",
  },
  {
    provider: "codex",
    kind: "account",
    id: "x1",
    user: "ann@mail.test",
    label: "ann@mail.test",
    providerName: "ChatGPT",
  },
  { provider: "codex", kind: "account", id: "x2", user: "cat@mail.test", label: "tn", providerName: "ChatGPT" },
  { provider: "workbuddy", kind: "account", id: "w1", user: "Cat", label: "tn", providerName: "WorkBuddy" },
  { provider: "claude", kind: "account", id: "c3", user: "dan.one@mail.test", label: "team", providerName: "Claude" },
  { provider: "claude", kind: "account", id: "c4", user: "dave@mail.test", label: "team", providerName: "Claude" },
  { provider: "anthropic", kind: "key", id: "fp1", user: "", label: "prod key", providerName: "Anthropic" },
];
