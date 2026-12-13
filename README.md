# pi-provider-qoder

A [pi](https://shittycodingagent.ai/) extension that connects pi to Qoder.

```bash
pi install npm:pi-provider-qoder
# or: omp install npm:pi-provider-qoder
```

```bash
pi --provider qoder --model Lite
pi --provider qoder-cn --model Qwen3.7-Plus
```

Inside pi:

```text
/login qoder
/model Qwen3.8-Max
```

## Providers

The two personal providers register together. The enterprise provider is opt-in (see below).

### `qoder` (global)

- `https://api3.qoder.sh/`
- Login: `/login qoder` (browser OAuth or PAT)
- PAT page: https://qoder.com/account/integrations
- Env (first match): `QODER_API_KEY`, `QODER_PERSONAL_ACCESS_TOKEN`, `QODER_PAT`

### `qoder-cn` (China)

- `https://gateway.qoder.com.cn/`
- Login: `/login qoder-cn` (browser OAuth or PAT)
- PAT page: https://qoder.com.cn/account/integrations
- Env (first match): `QODERCN_API_KEY`, `QODERCN_PERSONAL_ACCESS_TOKEN`, `QODERCN_PAT`

A PAT (`pt-...`) is exchanged for a job token. Setting any of those env vars logs the provider in at startup.

Both providers share one login implementation: a PAT prompt first, then the
PKCE device flow on the site's own hosts. The device flow trades the device
token for a job token, which is the chat token; the device token is kept
alongside it for usage reads. Qoder CN's CLI chats on the device token
itself, so when Qoder refuses the trade there the session chats on the
device token instead of failing login. A chat answered `401/403 "Login
expired" (105)` is renewed once and retried; a job refresh that lapses
falls back to re-exchanging the stored PAT.

### `qoder-enterprise` (organization models, opt-in)

Qoder models that belong to an organization are not served by the chat
endpoints above; the official Qoder runtime is the only client that can
reach them. This provider drives that runtime through the official
[`@qoder-ai/qoder-agent-sdk`](https://www.npmjs.com/package/@qoder-ai/qoder-agent-sdk),
so it uses the `qodercli` login rather than `/login`.

```bash
pi install npm:pi-provider-qoder
cd "$(dirname "$(npm root -g)")"   # or the directory holding pi-provider-qoder
npm install @qoder-ai/qoder-agent-sdk
qodercli login
export PI_PROVIDER_QODER_ENTERPRISE=1
pi --provider qoder-enterprise --model ultra
```

The SDK is an optional peer dependency: nothing is installed or downloaded
until you install it yourself, and without the environment variable the
provider is not registered. Install it where Node resolves packages for
`pi-provider-qoder` (the same `node_modules`, or one above it).

- Models: the runtime's catalog, filtered to `source: "organization"`.
  IDs are the lower-cased display name (`ultra`, `qwen4-max`) when it is
  ASCII, otherwise the runtime's id. `/model` lists them.
- `/qoder-enterprise-refresh` reloads the catalog; otherwise it is cached
  for an hour under `~/.pi/agent/qoder-enterprise-models-cache.json`.
- `PI_PROVIDER_QODER_ENTERPRISE_DEBUG=1` logs each turn's tool calls and stop reason.

How it works, and what that costs:

- Every pi turn is one `query()` with `maxTurns: 1`. The conversation so far
  is sent as a single prompt with `[User]`, `[Assistant]` and `[Tool results]`
  sections, so there is no cross-turn prompt caching.
- pi's tools are exposed to the runtime as an in-process MCP server whose
  handlers only acknowledge the call. The model answers with native
  `tool_use` blocks, which come back as pi tool calls; pi still executes
  them under its own permission system.
- Usage and credits are not reported, so cost shows as zero.
- Some models now and then repeat a tool call whose result is already in the
  transcript. pi runs it again like any other call; the next turn answers.


Model IDs are the catalog `display_name` with whitespace stripped. After login, `/model` lists what that region offers.

Examples: `Lite`, `Qwen3.8-Max`, `Qwen3.7-Plus`, `Qwen3.8-Flash`.

Context uses the largest live catalog option (often 1M). Output is 128K.

## Endpoints

| | Global (`qoder`) | China (`qoder-cn`) |
| --- | --- | --- |
| PAT exchange | `https://openapi.qoder.sh/api/v1/jobToken/exchange` | `https://openapi.qoder.com.cn/api/v1/jobToken/exchange` |
| User info | `https://openapi.qoder.sh/api/v1/userinfo` | `https://openapi.qoder.com.cn/api/v1/userinfo` |
| Usage | `https://openapi.qoder.sh/api/v2/quota/usage` | `https://openapi.qoder.com.cn/api/v2/quota/usage` |
| Chat gateway | `https://api3.qoder.sh/` | `https://gateway.qoder.com.cn/` |

Agent chat is not bound to the node in this table. At startup the extension asks
`region/endpoints` for the account's node map and routes chat to the remote-agent node
(`dataNodeMap.remote_agent`), which is the node Qoder's own CLI uses; the model catalog
stays on the inference node. The resolved node is cached in
`~/.pi/agent/qoder-endpoints-cache.json` for one hour.

If a chat request is rejected with `403 code 110 "Billing daily count exceeded"`, the
account has exhausted that node's daily chat allowance — Qoder counts it per node, so
another node in the map can still serve the same account. The extension then switches to
the next candidate (remote-agent, then inference, then security), retries, and persists
whichever node served the request. Discovery failures fall back to the table above.

## Request and account Credits

The footer shows **actual session deductions in Credits**, accumulated from Qoder's
request-level `usage.credits` and `usage.billable` response fields. Tokens are shown
separately and are not used to estimate Credits. A non-billable request contributes zero
to actual deductions even when its reported nominal Credits are positive. Missing
billing metadata is counted as `unknown`, so an incomplete session total is visible.
Global and CN session totals are separate and are rebuilt from stored session entries,
including attributed compaction, summary and tool usage entries.

Account quota is an **account-wide period balance**, including other Qoder clients.
Personal, add-on and organization quota are displayed separately. Account balances may
be rounded or updated later; they do not determine per-request cost.

Assistant `usage` preserves Qoder's `credits`, `original_credits`, and `billable`, and
adds `qoder_provider`, `charged_credits`, and `usd_equivalent`. `charged_credits` is zero
for non-billable calls, or the returned discounted Credits for billable calls; it remains
absent when actual deductions cannot be determined. `usd_equivalent` is a reference
conversion at **$20 / 1,500 Credits**, not a dollar charge. Credits never enter pi's
dollar-denominated `usage.cost` fields. See the [Qoder usage field definitions](https://docs.qoder.com/cli/sdk/cost-usage).

For example, a CN response with `credits: 0.000613272` and `billable: true` contributes
`0.000613272` Credits, while a Global response with `credits: 0.005221428571428571` and
`billable: false` contributes zero. The UI keeps up to eight decimal places; serialized
usage preserves the full returned precision.

A compact session-Credits and account-quota status is shown for the selected Qoder provider.
`/qoder-usage` also shows the session deductions and account quota. For the full
credit footer, opt in for the current pi session:

```text
/qoder-usage footer on
/qoder-usage
/qoder-usage footer off
```

Or start pi with `--qoder-credit-footer`. The custom footer replaces the misleading
`$0.000 (sub)` with labelled session Credits and account-quota rows. Input/output,
cache totals/hit rate, context, model/thinking level, directory, branch, session name,
and other extension statuses remain visible. Existing nonzero dollar charges in mixed
sessions are retained as `session $…` and are not relabelled as Qoder credits.
Narrow terminals wrap quota and put the model on its own line.

pi exposes one custom-footer slot. Enabling this option replaces another custom footer;
leave it off when using a separate footer extension. If another extension takes the slot
later, Qoder stops trying to reclaim it. Disabling restores pi's built-in footer only
while Qoder still owns the slot. The public API does not expose the current auto-compaction
setting, so the custom footer does not add the built-in `(auto)` hint. Alternate hosts without
pi's TUI footer API keep the status/command where supported.

Quota refreshes asynchronously at session start, model selection, before a new agent run,
and after an agent run. The in-memory cache lasts 30 seconds and coalesces simultaneous
requests; agent completion and `/qoder-usage` force a refresh. A local timer marks expired snapshots `[stale]`
without polling. Missing data shows `?`/unavailable, not zero; failed refreshes retain only
the last snapshot for the same account. Personal, add-on and organization quota are separate,
with the API's own units. The command also shows the allowance and expiry when provided.
Credential lookup and quota requests are each bounded to 10 seconds.

There is no dedicated host login/logout event. After changing authentication for an
already-selected model, run `/qoder-usage`; otherwise the next supported lifecycle event
rechecks identity. No account quota is written to disk. Per-request Credits are stored
with the assistant usage in the host's session log.

### `omp usage`

OMP's built-in usage view reads a provider-level `usage` slot, so a logged-in Qoder
account appears there with the same account quota: one row per Credit bucket (user,
add-on, organization), the numeric used/limit/remaining amounts, the plan expiry when
one exists, and the account kind. The read reuses the quota endpoint behind
`/qoder-usage` and is account-wide; a failed quota read shows as missing data and never
marks the credential unhealthy. pi has no such slot, so there `/qoder-usage` remains the
quota view.

### Offline visual preview

```bash
npm ci
npm run demo:credits
```

The demo runs the same footer renderer inside pi-tui with **sample data only**. It makes
no account or model requests. Press `f` (fresh), `s` (stale), `u` (unavailable), `0` (zero
quota), or `q` (quit). It shows both standard and 54-column layouts. Global and CN
quota queries and request-level billing fields have been verified with live calls.

Sanitized billing samples in `src/__fixtures__/billing/usage.json` cover free Global
calls, paid Global/CN calls, and two Kimi-K3 calls totaling 1.03185159 Credits.
Session accounting regression tests use these samples without making live requests.

## Version notices

npm-installed extensions get no update check from the host, so the extension asks the
npm registry once at startup and logs a single line when a newer release exists:

```text
[pi-provider-qoder] 0.6.9 is available (running 0.6.1). Upgrade: omp plugin upgrade pi-provider-qoder
```

Nothing is installed automatically. The request has a 2s timeout, failures are silent,
and `PI_PROVIDER_QODER_SKIP_UPDATE_CHECK=1` turns the check off.

## Marketplace install (automatic updates)

An npm install never self-updates. To let omp keep this extension current, add this
repository as a marketplace and install from it:

```bash
omp plugin marketplace add simonsmh/pi-provider-qoder
omp plugin install pi-provider-qoder@pi-provider-qoder
omp config set marketplace.autoUpdate auto
```

Marketplace installs clone a repository and symlink it — they never run a build — and
`dist/` is gitignored on `main`, so releases publish the built extension to a `dist`
branch (`.github/workflows/dist-branch.yml`). The catalog at `.omp-plugin/marketplace.json`
must declare the released version: `npm run release:sync-marketplace` keeps it in step,
and `prepublishOnly` fails when the two drift.
## Version notices

npm-installed extensions get no update check from the host, so the extension asks the
npm registry once at startup and logs a single line when a newer release exists:

```text
[pi-provider-qoder] 0.6.9 is available (running 0.6.1). Upgrade: omp plugin upgrade pi-provider-qoder
```

Nothing is installed automatically. The request has a 2s timeout, failures are silent,
and `PI_PROVIDER_QODER_SKIP_UPDATE_CHECK=1` turns the check off.

## License

MIT
