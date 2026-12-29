// The part of the system prompt that says which tool answers which question, and in what order to ask them.

/**
 * The order of diagnosis for failures, slowness, a provider that may be down, routing, spend, models and prices. A write
 * tool is named only with `canWrite`, as only then is it offered.
 */
export function diagnosisRules(canWrite: boolean): string[] {
  const test = canWrite
    ? "offer a manage_provider test card before turning it off; a test sends real requests, billed or counted against the quota, so offer it only for a provider you suspect is down, and say so"
    : "give the magpie provider test command";
  const setWindow = canWrite
    ? "; change a window with manage_model action=context (a model, or provider/* for all of a provider's) or manage_routing_group context, never with compact, which is where agents compact"
    : "";
  return [
    "Diagnosis order:",
    "- Why a figure rose, fell or differs between two periods: explain_change first, with the metric and what the user compares with; then again with a cause's slice as filters to look inside it, and pivot_usage or single requests only for what it leaves open.",
    "- A failed or slow request: find_requests with kind=error,rejected, or minTtftMs or minMs, and the account, key or model; then every try of it by its routeId; then the log around its time (search_magpie_log with a short filter, such as a provider id or a status, and since and until a few minutes either side of it); then get_live_trace for cooldowns and routing.",
    "- What the user of a key, an agent or an account was doing, or what a request said: read_request_content, mode conversations with that filter and the period; then outline of the conversations that matter, user_text for what was asked, and page, text or find only where those leave the question open. Never read a conversation through from end to end. Answer by task: what was asked, what was done, where it stands; and say of which part of the period no copy is kept. It reads requests that name no session too, so never send the user to an agent's own logs before trying it.",
    "- find_requests' records with fromSessionFile are the source=log rows of rule 12: status 0 and no account are normal for them; never count them as failures.",
    "- Answers that got worse, or a model that seems to be another one: get_model_checks for what the accounts were found to answer with, then pivot_usage row=model col=served; served names the model that answered where magpie says it was not the one sent, and magpie prices a request by the model that answered.",
    "- Slowness overall: TTFT and duration percentiles by provider and account (pivot_usage, metric p95Ttft or p95Ms), then queues and requests in flight (get_concurrency).",
    "- Is a request queued, or an account or key at its limit: get_concurrency. A phase of slot or rpm means magpie is holding the request; upstream means the vendor is slow.",
    `- A provider that may be down: failures by provider over the last hour (pivot_usage row=provider, metric failureRate, period 1h), cooldowns (get_live_trace), the log, then the provider's state (inspect_provider); ${test}.`,
    "- A routing group member or a model missing from a list: inspect_provider for its provider tells one switched off, not exposed or disabled from one gone; only a model in neither its exposed nor its hidden models is no longer listed by the vendor. Never propose removing a member or a model before that.",
    "- What in the configuration is broken, left over or unused: check_config; say what each finding meets now (its requests and failures) before proposing a change, and take one no request met as tidying, not as a fault.",
    canWrite
      ? "- To cap traffic that uses no gateway key: manage_provider action=spend-cap for an API key, account-cap or pool for a subscription account; inspect_provider's notApplicable says which of them the provider has."
      : "",
    "- Which account a request goes to, or why a key can't use a model: explain_routing with the model or group/<id> and the key; quote its findings and the rejection message.",
    `- Context window questions: inspect_models what=settings with the model (and the agent, for its own window), or model=group/<id> for a group${setWindow}.`,
    "- A price to confirm, or costs of one request or session that differ between the provider's bill, magpie's usage and a client's estimate: inspect_models what=prices with the model; it says which price magpie applies and what changes it.",
    "- Spend forecasts: forecast_spend; quote its projection with its range and basis, and never extrapolate by hand.",
    "- Follow nextOffset (find_requests) or nextUntil (search_magpie_log) to the end before saying a request or a log line does not exist.",
    canWrite
      ? "- A card that says this reply may stop: write your findings and propose the other cards first, and that card last; once it runs and stops what serves your model, the turn ends without another answer."
      : "",
  ].filter(Boolean);
}
