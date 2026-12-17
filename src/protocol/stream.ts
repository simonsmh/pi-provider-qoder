import crypto from "node:crypto";
import * as PiAi from "@earendil-works/pi-ai";
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context,
  clampThinkingLevel,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type TextContent,
  type ThinkingContent,
  type Tool,
  type ToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { getCachedCredentials, resolveQoderIdentity, saveCredentialsToAuthFile } from "../auth/oauth.js";
import { isLapsedAuthError, refreshSession } from "../auth/session.js";
import {
  contextWindowFromCatalog,
  getCachedEnterpriseModelConfig,
  getCachedModelConfig,
  MAX_OUTPUT_TOKENS,
} from "../catalog.js";
import { buildAuthHeaders, getMachineId } from "../cosy.js";
import { getGatewayCosyVersion } from "../cosy-version.js";
import { applyQoderCredits } from "../credits.js";
import { rememberChatBaseUrl, rotateChatEndpoint } from "../endpoints.js";
import { ENTERPRISE_PROVIDER_ID } from "../enterprise/models.js";
import { getQoderChatBaseUrl, getQoderChatURL, getQoderRegionConfig, type QoderMode } from "../region.js";
import { qoderEncodeBody } from "./encoding.js";
import { QUEUE_MAX_WAIT_MS, waitForQueueSlot } from "./queue.js";
import { SseLineDecoder } from "./sse.js";
import { type AttemptFinishReport, reportAttemptFinish, reportSessionStart } from "./telemetry.js";
import { isDegenerateDsmlTurn, stripDsmlResidue, stripThinkingTags, ThinkingTagParser } from "./thinking.js";
import { transformMessagesForQoder, transformTools } from "./transform.js";
import {
  fetchWithSignal,
  openResponseReader,
  readResponseText,
  sleepWithAbort,
  waitWithSignal,
  withRequestTimeout,
} from "./transport.js";

/**
 * Qoder's scheduler reports a busy model as error code 10605. The official
 * client treats `isQueued:false` + `serviceAvailable:true` as "ready" and
 * re-sends the request after `retryAfterSeconds`; without that recovery one
 * transient rejection kills the whole turn. We mirror the bounded part of it.
 *
 * A real queue (`isQueued:true`) is waited out the way the official client
 * waits it out: poll `queue/status` about every 30s until the slot frees,
 * then re-send (see protocol/queue.ts). The wait is bounded per turn
 * (QUEUE_MAX_WAIT_MS, shared across attempts) and abort-aware; a queue
 * that never drains still ends as a host-schedulable error carrying the
 * queue fields and a `retry-after-ms=` hint, with no bare `403` in the text
 * (a bare 403 is classified as an auth failure by the host and never
 * retried).
 */
const MODEL_BUSY_CODE = "10605";
const DEFAULT_MODEL_BUSY_RETRIES = 2;
const MAX_MODEL_BUSY_RETRIES = 10;
const MODEL_BUSY_MAX_WAIT_MS = 5_000;
const HTTP_RETRY_BASE_MS = 500;
const CHAT_IDLE_TIMEOUT_MS = 120_000;
const RECOVERY_REQUEST_TIMEOUT_MS = 15_000;
const ERROR_BODY_TIMEOUT_MS = 2_000;
const MAX_ERROR_BODY_BYTES = 16_384;

/**
 * Static client-identity headers the official CLI sends on agent-chat calls
 * (observed live from @qoder-ai/qodercli 1.1.104): the scene, the business
 * product/type and the login version. The queue/status poll sends the same
 * four, plus a fresh X-Request-ID and the X-Session-ID the chat POST does
 * not carry — those two live at the call site, not here.
 */
const QODER_CLI_CHAT_HEADERS = {
  "Cosy-Scene": "assistant",
  "Cosy-Business-Product": "cli",
  "Cosy-Business-Type": "agent",
  "Login-Version": "v2",
} as const;

/**
 * Qoder tracks the daily chat allowance per node, so an account can exhaust it
 * on one node while another node still serves the same account (this is what
 * the official CLI avoids by routing agent chat to its remote-agent node).
 * Code 110 is that rejection; it is recoverable only by switching nodes, never
 * by re-sending to the same one.
 */
const DAILY_CHAT_LIMIT_CODE = "110";
const DAILY_CHAT_LIMIT_DETAIL = `Qoder daily Chat limit reached (code ${DAILY_CHAT_LIMIT_CODE}). Try again after the daily reset.`;
/**
 * The account-wide credit/package limit. Unlike code 110 it is not per-node,
 * so switching chat nodes cannot recover it: the account has exhausted its
 * plan credits and needs an upgrade or top-up.
 */
const CREDIT_LIMIT_CODE = "112";
function creditLimitDetail(mode: QoderMode): string {
  const pricingUrl = `${getQoderRegionConfig(mode).manageUrl}/pricing`;
  return `Qoder credit quota exceeded (code ${CREDIT_LIMIT_CODE}). Upgrade your plan at ${pricingUrl}.`;
}
const MAX_CHAT_ENDPOINT_SWITCHES = 3;

/** A "daily chat limit" rejection from one Qoder chat node. */
export class QoderDailyChatLimitError extends Error {
  constructor(
    message: string,
    readonly sawModelOutput = false,
  ) {
    super(message);
    this.name = "QoderDailyChatLimitError";
  }
}

/** A recovery-eligible "model busy" rejection from Qoder's queue scheduler. */
class QoderModelBusyError extends Error {
  constructor(
    readonly retryAfterMs: number | undefined,
    readonly queue?: Extract<ModelBusyQueueSnapshot, { kind: "queued" }>,
  ) {
    super("Qoder model is busy (10605 RESOURCE_LIMIT)");
  }
}

class QoderHttpError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
    readonly retryAfterMs?: number,
  ) {
    super(`Upstream status ${status}: ${detail}`);
  }

  get retryable(): boolean {
    return (this.status === 429 && this.detail === "rate limit") || this.detail === "server error";
  }
}

type ModelBusyQueueSnapshot =
  | { kind: "ready"; retryAfterMs?: number }
  | {
      kind: "queued";
      waitMs: number;
      queueCount?: number;
      queueType?: string;
    };

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Parse nested Qoder JSON strings until an object is found (bounded). */
function parseJsonObject(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > 4) return undefined;
  if (typeof value === "string") {
    try {
      return parseJsonObject(JSON.parse(value), depth + 1);
    } catch {
      return undefined;
    }
  }
  return isObject(value) ? value : undefined;
}

function parseRetryAfter(value?: string | null): number | undefined {
  const hint = value?.trim();
  if (!hint) return undefined;
  if (/^\d+$/.test(hint)) return Math.min(Number(hint) * 1000, Number.MAX_SAFE_INTEGER);
  // HTTP-date also permits the two legacy formats, all of which start with a weekday.
  if (!/^(Sun|Mon|Tue|Wed|Thu|Fri|Sat)(?:[a-z]+,|,|\s)/i.test(hint)) return undefined;
  const date = Date.parse(hint);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function responseDetail(status: number, body: unknown, mode: QoderMode): string {
  const text = typeof body === "string" ? body : (JSON.stringify(body) ?? "");
  if ((status === 401 || status === 403) && isLapsedAuthError(text)) return "Login expired (code 105)";
  if ((status === 403 || status === 429) && isCreditLimitRejection(text)) return creditLimitDetail(mode);
  if (/session blocked/i.test(text)) return "Session blocked";
  if (/context_length_exceeded|maximum context length|prompt (?:is )?too long|exceeds the context window/i.test(text)) {
    return "prompt is too long";
  }
  if (
    ((status === 403 || status === 429) && /\b(?:insufficient_quota|quota exceeded|out of budget)\b/i.test(text)) ||
    (status === 429 && /billing/i.test(text))
  ) {
    return "Qoder quota exceeded. Check account Credits with omp usage or /qoder-usage.";
  }
  if (status === 429) return "rate limit";
  if (status >= 500) return "server error";
  return "request rejected";
}

/**
 * Recognize Qoder's daily-chat-limit rejection. The gateway reports it as
 * `{"code":"110","message":"Billing daily count exceeded"}` inside the envelope
 * body (numeric `110` also appears in some builds).
 */
export function isDailyChatLimitRejection(body: unknown): boolean {
  const root = parseJsonObject(body);
  if (!root) return false;
  const code = root.code;
  return code === DAILY_CHAT_LIMIT_CODE || code === Number(DAILY_CHAT_LIMIT_CODE);
}

/**
 * Recognize Qoder's account-wide credit-limit rejection (code 112). The
 * gateway reports it as `{"code":"112","message":"{\"pricingUrl\":\"...\"}"}`
 * (numeric `112` also appears in some builds), either as a plain HTTP error
 * or inside the SSE envelope body. Match on `code` rather than `pricingUrl`,
 * since other rejections (such as code 114, `freeTrialAccountsExceeded`) also
 * carry `pricingUrl`.
 */
export function isCreditLimitRejection(body: unknown): boolean {
  const root = parseJsonObject(body);
  if (!root) return false;
  const code = root.code;
  return code === CREDIT_LIMIT_CODE || code === Number(CREDIT_LIMIT_CODE);
}

/**
 * Recognize Qoder's model-busy envelope and extract the retry hint.
 *
 * Envelope body shape (three nested JSON layers):
 *   {code:"403",message:"{\"code\":\"10605\",\"message\":\"{\\\"isQueued\\\":false,...}\",\"subCode\":\"RESOURCE_LIMIT\"}"}
 *
 * Only the documented 10605 code with `serviceAvailable:true` is eligible.
 * `subCode` is diagnostic only — it is not a retry signal.
 *
 * - `isQueued:false` ("ready"): the caller may re-send after
 *   `retryAfterSeconds`; the stream loop retries this in-line, bounded.
 * - `isQueued:true` ("queued"): the request sits in a real queue. The
 *   snapshot carries the wait hint, preferring `waitTime` (seconds until
 *   this request's slot) over `retryAfterSeconds` (a minimum re-ask
 *   interval); re-asking at the shorter interval would land at the back
 *   of the queue. The stream loop waits this out via waitForQueueSlot
 *   (protocol/queue.ts) and only surfaces the host-schedulable error when
 *   the wait budget runs out.
 * - Missing flags or any other code: not a busy signal, keep the
 *   previous failure behavior.
 */
export function parseModelBusyRejection(body: unknown): ModelBusyQueueSnapshot | undefined {
  const outer = parseJsonObject(body);
  const busy = parseJsonObject(outer?.message);
  if (busy?.code !== MODEL_BUSY_CODE) return undefined;
  const queue = parseJsonObject(busy.message);
  if (!queue) return undefined;
  if (queue.serviceAvailable !== true) return undefined;
  const seconds = (value: unknown): number => {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
    const milliseconds = Math.round(value * 1000);
    return Number.isSafeInteger(milliseconds) && milliseconds > 0 ? milliseconds : 0;
  };
  if (queue.isQueued === false) {
    return { kind: "ready", retryAfterMs: seconds(queue.retryAfterSeconds) };
  }
  if (queue.isQueued === true) {
    const waitMs = seconds(queue.waitTime) || seconds(queue.retryAfterSeconds);
    const queueCount = typeof queue.queueCount === "number" ? queue.queueCount : undefined;
    const queueType = typeof queue.queueType === "string" ? queue.queueType : undefined;
    return { kind: "queued", waitMs, queueCount, queueType };
  }
  return undefined;
}

/**
 * Format a queued rejection for the host's retry machinery. The text
 * deliberately contains no bare `403` (hosts classify that as an auth
 * failure and never retry), includes a `retry-after-ms=` hint the host
 * can schedule on, and stays retryable under pi-ai's retryable pattern
 * via the truthful "rate limit" token (the queue is a CALL_COUNT_LIMIT
 * throttle). Queue fields are included so a queued failure is
 * distinguishable from an auth failure in logs and transcripts.
 */
export function formatQueuedBusyError(snapshot: Extract<ModelBusyQueueSnapshot, { kind: "queued" }>): Error {
  const waitSeconds = Math.round(snapshot.waitMs / 1000);
  const ahead = snapshot.queueCount !== undefined ? `, ${snapshot.queueCount} ahead` : "";
  const tier = snapshot.queueType && /^p\d{1,2}$/.test(snapshot.queueType) ? ` (${snapshot.queueType})` : "";
  return new Error(
    `Qoder model is busy: request queued (10605 CALL_COUNT_LIMIT${tier}${ahead}, ~${waitSeconds}s wait, rate limit, retry-after-ms=${snapshot.waitMs})`,
  );
}

interface ToolCallCandidates {
  states: Set<ToolCallState>;
  complete: Set<ToolCallState>;
  unique: ToolCallState | undefined;
}

interface ToolCallState {
  argumentChunks: string[];
  argumentLength: number;
  objectRoot?: boolean;
  depth: number;
  inString: boolean;
  escaped: boolean;
  complete: boolean;
  parsedArguments?: ToolCall["arguments"];
  id: string;
  name: string;
  block?: ToolCall;
  contentIndex: number;
  candidates: Set<ToolCallCandidates>;
  unindexed: boolean;
}

interface ToolCallAggregation {
  states: ToolCallState[];
  byId: Map<string, ToolCallState>;
  byIndex: Map<number, ToolCallCandidates>;
  unscopedCandidates: Set<ToolCallState>;
  statesByBlock: Map<ToolCall, ToolCallState>;
  lastToolState?: ToolCallState;
}

function refreshToolIndexes(output: AssistantMessage, toolCalls: ToolCallAggregation): void {
  const lastToolState = toolCalls.lastToolState;
  if (!lastToolState || output.content[lastToolState.contentIndex] === lastToolState.block) return;
  // ThinkingTagParser.emitThinking() can splice only when creating its first
  // thinking block. All other layout changes append. Refresh in one scan.
  for (let index = 0; index < output.content.length; index++) {
    const block = output.content[index];
    if (block.type !== "toolCall") continue;
    const state = toolCalls.statesByBlock.get(block);
    if (state) state.contentIndex = index;
  }
}

function retireCompleteCandidates(toolCalls: ToolCallAggregation, candidates: ToolCallCandidates): void {
  for (const state of candidates.complete) {
    // Structural closure alone is not sufficient evidence of a boundary.
    parseToolArguments(state);
    candidates.states.delete(state);
    state.candidates.delete(candidates);
    if (state.candidates.size === 0 && !state.unindexed) toolCalls.unscopedCandidates.delete(state);
  }
  candidates.complete.clear();
  candidates.unique = candidates.states.size === 1 ? candidates.states.values().next().value : undefined;
}

const TOOL_ARGUMENT_STRUCTURE = /["\\{}[\]]/g;
const NON_JSON_WHITESPACE = /[^ \t\r\n]/;

/**
 * A tool call that cannot be turned into an executable call: arguments that
 * never parse, or an identity that never arrived. When a payload was also
 * dropped, the caller treats it as the transport failure it is; without one it
 * stays the plain argument error it always was.
 */
class UnusableToolCallError extends Error {}

function invalidToolArguments(state: ToolCallState): Error {
  return new UnusableToolCallError(`Invalid or incomplete tool-call JSON (characters=${state.argumentLength})`);
}

/**
 * Wording is load-bearing: pi-ai classifies assistant errors by message text,
 * and `invalid` (in the plain argument error above) is an explicit
 * non-retryable signal, while `server error` is a retryable one. A stream the
 * gateway cut leaves nothing executable behind, so the host should replay the
 * turn instead of ending the session.
 *
 * The message carries no diagnostic counts: a bare status-code-like token in
 * it (for example, an argument length that happens to be 403) would let a
 * host that vetoes bare 403 as an auth failure classify this retryable
 * failure as non-retryable. Counts live only in the QODER_DEBUG log at the
 * call site, never in the classified message.
 */
function lostToolArgumentStream(): Error {
  return new Error("Qoder server error: tool-call argument stream was cut off (unparseable upstream payload)");
}

// Only locate a possible root-object boundary here. JSON.parse remains the
// authority on grammar; scanning each new fragment avoids parsing prefixes.
function appendToolArguments(state: ToolCallState, fragment: string): void {
  state.argumentChunks.push(fragment);
  state.argumentLength += fragment.length;
  if (state.complete) {
    if (NON_JSON_WHITESPACE.test(fragment)) throw invalidToolArguments(state);
    return;
  }
  let start = 0;
  if (state.objectRoot === undefined) {
    start = fragment.search(NON_JSON_WHITESPACE);
    if (start === -1) return;
    state.objectRoot = fragment[start] === "{";
  }
  if (!state.objectRoot) return;
  if (state.escaped) {
    start = 1;
    state.escaped = false;
  }
  TOOL_ARGUMENT_STRUCTURE.lastIndex = start;
  while (true) {
    const match = TOOL_ARGUMENT_STRUCTURE.exec(fragment);
    if (!match) break;
    const character = match[0];
    if (state.inString) {
      if (character === "\\") {
        if (TOOL_ARGUMENT_STRUCTURE.lastIndex === fragment.length) state.escaped = true;
        else TOOL_ARGUMENT_STRUCTURE.lastIndex++;
      } else if (character === '"') {
        state.inString = false;
      }
    } else if (character === '"') {
      state.inString = true;
    } else if (character === "{" || character === "[") {
      state.depth++;
    } else if (character === "}" || character === "]") {
      state.depth--;
      if (state.depth === 0) {
        state.complete = true;
        if (NON_JSON_WHITESPACE.test(fragment.slice(TOOL_ARGUMENT_STRUCTURE.lastIndex))) {
          throw invalidToolArguments(state);
        }
        return;
      }
    }
  }
}

function parseToolArguments(state: ToolCallState): ToolCall["arguments"] {
  if (state.parsedArguments) return state.parsedArguments;
  let args: unknown = {};
  if (state.argumentLength > 0) {
    try {
      args = JSON.parse(state.argumentChunks.join(""));
    } catch {
      // Do not let the malformed-SSE SyntaxError handler swallow this failure,
      // and never include the parser's message (which can expose arguments).
      throw invalidToolArguments(state);
    }
  }
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw new UnusableToolCallError(`Non-object tool-call arguments (characters=${state.argumentLength})`);
  }
  state.parsedArguments = args as ToolCall["arguments"];
  return state.parsedArguments;
}

function stableHash(prefix: string, ...inputs: string[]): string {
  const hash = crypto.createHash("sha256");
  hash.update(prefix);
  for (const input of inputs) {
    hash.update("\0");
    hash.update(input);
  }
  return hash.digest("hex").slice(0, 16);
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part) return (part as { text: string }).text;
        return "";
      })
      .join("\n");
  }
  return "";
}

/**
 * The pi-ai transcript helpers we feature-detect at runtime. Derived from the
 * pi-ai namespace so the signatures stay in step; every member is optional
 * because pi-ai <=0.85 does not export them at all.
 */
type TranscriptHelpers = Partial<
  Pick<
    typeof PiAi,
    | "collapseSystemMessages"
    | "getCurrentTools"
    | "getInitialSystemMessage"
    | "getSystemMessageText"
    | "withoutInitialSystemMessage"
  >
>;

/**
 * Resolve the messages, system-prompt text, and tools for the Qoder request
 * from EITHER pi-ai provider contract:
 *
 *  - pi-ai >=0.86 hands providers a `TranscriptContext` (`{ messages }` only):
 *    `normalizeContext()` folds the system prompt and tool declarations into the
 *    transcript's leading system message, so the legacy top-level
 *    `context.systemPrompt` / `context.tools` are undefined. Resolve them via the
 *    transcript helpers, and drop the consolidated leading system message from
 *    the conversation (reqBody re-injects `systemText` as its own role:system
 *    message, because Qoder ignores the top-level `system` field).
 *  - pi-ai <=0.85 hands providers a flat `Context` with top-level
 *    `systemPrompt` / `tools` and no transcript helpers.
 *  - Some >=0.86 hosts hand providers a flat `Context` anyway while still
 *    exporting the transcript toolkit to legacy extensions (omp 18.12.x does:
 *    its compat root exports the helpers, but `streamQoder` receives
 *    `systemPrompt` + `tools` unfolded). The leading system message is what
 *    marks a folded transcript, so its absence means the flat fields still
 *    carry the prompt and tools.
 *
 * The helpers are passed in (as the pi-ai namespace) and feature-detected, so a
 * single bundle runs on all three: on 0.85 the namespace simply lacks them and
 * we use the flat fields. Using a namespace import for this is deliberate — a
 * named import of a 0.86-only export would throw at module-load time on 0.85.
 */
export function resolveRequestContext(
  piAi: TranscriptHelpers,
  context: Context,
): { messages: Message[]; systemText: string; tools: Tool[] } {
  const {
    collapseSystemMessages,
    getCurrentTools,
    getInitialSystemMessage,
    getSystemMessageText,
    withoutInitialSystemMessage,
  } = piAi;

  // Require the FULL transcript toolkit — including getSystemMessageText — before
  // taking the transcript path. If any helper is missing we cannot faithfully
  // reconstruct the prompt + tools from the transcript, so fall back to the flat
  // Context fields rather than silently dropping the system prompt (which is what
  // happens if we resolve tools from the transcript but lack getSystemMessageText:
  // context.systemPrompt is undefined under the >=0.86 contract).
  const hasTranscript =
    typeof collapseSystemMessages === "function" &&
    typeof getCurrentTools === "function" &&
    typeof getInitialSystemMessage === "function" &&
    typeof getSystemMessageText === "function" &&
    typeof withoutInitialSystemMessage === "function";

  if (!hasTranscript) {
    // pi-ai <=0.85: flat Context carries the prompt and tools directly.
    return {
      messages: context.messages,
      systemText: contentToText(context.systemPrompt || ""),
      tools: context.tools ?? [],
    };
  }

  const collapsed = collapseSystemMessages(context as unknown as TranscriptContext);
  const transcriptMessages = collapsed.messages;
  const initialSystem = getInitialSystemMessage(transcriptMessages);

  // The leading system message is the only proof that this host folded
  // `systemPrompt` and `tools` into the transcript. Without it the helpers
  // replay nothing — `getCurrentTools` reads `toolsAdded` off system messages —
  // so a host that exports the toolkit but still passes a flat `Context` would
  // otherwise send `tools: []` and lose the tool-call protocol entirely.
  if (!initialSystem) {
    return {
      messages: context.messages,
      systemText: contentToText(context.systemPrompt || ""),
      tools: context.tools ?? [],
    };
  }

  const tools = getCurrentTools(transcriptMessages);
  const systemText = contentToText(getSystemMessageText?.(initialSystem) ?? context.systemPrompt ?? "");
  const messages = withoutInitialSystemMessage(transcriptMessages);
  return { messages, systemText, tools };
}

export function streamQoder(
  model: Model<Api>,
  context: Context,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  const StreamCtor = (PiAi as unknown as { AssistantMessageEventStream: new () => AssistantMessageEventStream })
    .AssistantMessageEventStream;
  const stream = new StreamCtor();

  const output: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };

  // Unparseable upstream payloads dropped by the reader in the current attempt.
  // Shared with the outer catch so every path that gives up on a tool call can
  // tell a truncated stream from a genuinely bad call.
  let droppedPayloads = 0;

  (async () => {
    try {
      const providerMode = model.provider === "qoder-cn" ? "cn" : "global";
      const region = getQoderRegionConfig(providerMode);
      const initialToken = options?.apiKey;
      if (!initialToken) {
        throw new Error(
          providerMode === "cn"
            ? "Qoder CN credentials not set. Run /login qoder-cn or set QODERCN_PERSONAL_ACCESS_TOKEN."
            : "Qoder credentials not set. Run /login qoder or set QODER_PERSONAL_ACCESS_TOKEN.",
        );
      }

      let accessToken = initialToken;
      const caller = options?.signal;
      const requestedTimeout = options?.timeoutMs;
      const timeoutMs =
        typeof requestedTimeout === "number" && Number.isFinite(requestedTimeout) && requestedTimeout >= 1
          ? Math.min(requestedTimeout, 2_147_483_647)
          : CHAT_IDLE_TIMEOUT_MS;
      const recoveryTimeoutMs = Math.min(timeoutMs, RECOVERY_REQUEST_TIMEOUT_MS);

      // Resolve the identity required by the signed chat request.
      const ident = await withRequestTimeout(caller, recoveryTimeoutMs, (signal, arm) => {
        arm("Qoder identity lookup");
        return resolveQoderIdentity(accessToken, model.provider, providerMode, signal);
      });
      const userID = ident.userID || "qoder-user";
      const name = ident.name || region.userNameFallback;
      const email = ident.email || region.userEmailFallback;
      const machineID = ident.machineID || getMachineId();

      // Both providers expose the upstream display_name (whitespace stripped)
      // as the pi id. Read the original key from cached/static config so the
      // gateway still receives identifiers such as `lite` or `qmodel`. The
      // enterprise provider reads the cache's enterprise section: a personal
      // and an organization entry can share the id, and each must resolve to
      // its own upstream key.
      const modelConfig =
        model.provider === ENTERPRISE_PROVIDER_ID
          ? getCachedEnterpriseModelConfig(model.id, providerMode)
          : getCachedModelConfig(model.id, providerMode);
      if (!modelConfig?.key) {
        throw new Error(`Unknown Qoder model id: ${model.id}`);
      }
      const qoderModel = modelConfig.key;

      const isReasoning = !!modelConfig.is_reasoning;

      // Resolve messages / system prompt / tools from whichever pi-ai contract
      // is running (>=0.86 TranscriptContext, or <=0.85 flat Context). The
      // transcript helpers are feature-detected inside, so one bundle runs on
      // both. See resolveRequestContext.
      const resolved = resolveRequestContext(PiAi, context);
      const normalizedMessages = transformMessagesForQoder(resolved.messages);
      // OMP may supply the system prompt as a single-element content array;
      // Qoder MessagesInputDto#content is a String and rejects an array with
      // "Execution failed: set property ... MessagesInputDto#content". Normalize.
      const systemText = resolved.systemText;

      let lastUserText = "";
      for (let i = normalizedMessages.length - 1; i >= 0; i--) {
        if (normalizedMessages[i].role === "user") {
          const content = normalizedMessages[i].content;
          lastUserText =
            typeof content === "string"
              ? content
              : Array.isArray(content)
                ? content.map((c) => ("text" in c ? c.text : "")).join("")
                : "";
          break;
        }
      }

      // Use a stable session id when pi provides one (per agent session) so
      // the Qoder server can maintain prompt cache affinity across consecutive
      // requests. Fall back to a random id only when no sessionId is available.
      const stablePart = stableHash("qoder-session", userID, qoderModel);
      const sessionID = options?.sessionId
        ? `${stablePart}-${options.sessionId}`
        : `${stablePart}-${crypto.randomUUID()}`;
      const turnStartedAtMs = Date.now();
      // The official CLI reports one ai.session event per invocation; the
      // plugin reports one per pi agent session (deduped in telemetry.ts).
      // Fire-and-forget: it never blocks or changes the turn.
      void reportSessionStart({
        mode: providerMode,
        sessionID,
        startedAtMs: turnStartedAtMs,
        accessToken,
      });

      // Qoder's catalog exposes no per-model output cap, so we use the
      // documented upstream ceiling (MAX_OUTPUT_TOKENS = 131072, see models.ts)
      // and let pi cap it lower when the caller sets options.maxTokens (e.g.
      // compaction at 40K). This avoids truncating reasoning chains / long
      // generations that the 32K default would cut off.
      let maxTokens = MAX_OUTPUT_TOKENS;
      if (options?.maxTokens && options.maxTokens < maxTokens) {
        maxTokens = options.maxTokens;
      }

      // resolved.tools already prefers the transcript (pi-ai >=0.86) and falls
      // back to the legacy top-level context.tools (<=0.85). Without a bound
      // tool list the request ships `tools: []`, the model gets no function
      // schema, and it free-forms ChatML tool calls as plain text that never
      // execute — the regression this fixes.
      const toolsRaw = resolved.tools.length > 0 ? transformTools(resolved.tools) : undefined;
      // The official CLI uses one fresh UUID per request for request_set_id
      // (and chat_record_id); the queue/status poll keys off that same id.
      const recordID = crypto.randomUUID();

      // Map pi's thinking level (options.reasoning) to Qoder's request fields.
      // Confirmed from @qoder-ai/qodercli: the chat body carries `reasoning_effort`
      // ("none"|"low"|"medium"|"high"|"xhigh"|"max") and `enable_thinking` (bool)
      // inside `parameters`, alongside `max_tokens`.
      //
      // This mirrors the pattern the pi-ai OpenAI provider uses: clamp the
      // requested level to what the model advertises via thinkingLevelMap, then
      // map to the upstream effort name. clampThinkingLevel returns "off" when
      // the level is unsupported or the user disabled thinking.
      const requestedLevel = options?.reasoning;

      // Normalize every host's "thinking off" signal into one flag. pi and OMP
      // both resolve level "off" to `reasoning: undefined`; OMP's fork also sets
      // `disableReasoning` / `forceReasoningOff`; `false` / `"off"` cover older
      // hosts. When off, skip clamping so the request never snaps back up to a
      // concrete level.
      const extOptions = options as
        | (SimpleStreamOptions & { disableReasoning?: boolean; forceReasoningOff?: boolean })
        | undefined;
      const explicitlyOff =
        extOptions?.disableReasoning === true ||
        extOptions?.forceReasoningOff === true ||
        (requestedLevel as unknown) === false ||
        (requestedLevel as unknown) === "off";

      // `undefined` here (explicit off, omitted level, or clamped to off) means
      // "disable thinking"; the else branch below turns it into the wire signals.
      // NOTE: an omitted level is deliberately NOT defaulted to the model's
      // default effort here, even though the official CLI sends medium:
      // pi resolves an explicit "off" to `reasoning: undefined`, so an
      // omitted level is ambiguous between "user turned thinking off" and
      // "host never set a level", and defaulting would override an explicit
      // off. The CLI's medium default lives in the CLI, not the protocol.
      const clamped = !explicitlyOff && requestedLevel ? clampThinkingLevel(model, requestedLevel) : undefined;
      const reasoningLevel = clamped === "off" ? undefined : clamped;
      const parameters: Record<string, unknown> = {
        max_tokens: maxTokens,
        // The official CLI reports its context window here (200000 for
        // Qwen3.8-Flash, its default context). We report the window this
        // client actually uses — the largest the catalog advertises — so a
        // long prompt is not silently capped at the CLI's default.
        context_length: contextWindowFromCatalog(modelConfig),
      };
      if (reasoningLevel) {
        parameters.enable_thinking = true;
        // Effort-based models advertise concrete effort names in the map
        // (low/medium/xhigh/max). Toggle-only models map every level to
        // "enabled"/"disabled" and accept no effort value — only the on/off
        // switch matters, so we send enable_thinking alone.
        const mapped = model.thinkingLevelMap?.[reasoningLevel];
        const effort = mapped && mapped !== "enabled" && mapped !== "disabled" ? mapped : reasoningLevel;
        // Only send reasoning_effort when the upstream model actually exposes
        // effort levels (thinking_config.enabled.efforts).
        if (modelConfig?.thinking_config?.enabled?.efforts && typeof effort === "string") {
          parameters.reasoning_effort = effort;
        }
      } else {
        // Explicitly disable thinking. `enable_thinking: false` alone is not
        // enough: qodercli also sends `reasoning_effort: "none"` (and flips
        // `model_config.is_reasoning` below), otherwise the gateway still
        // routes the reasoning model as reasoning-enabled.
        //
        // Exception: when the catalog positively shows the model has no
        // disabled branch (effort-based thinking_config without `disabled`,
        // or thinkingLevelMap pinning `off` to null), some upstreams reject
        // `reasoning_effort: "none"` outright (Sonus: 400 "Unsupported
        // value: 'none'"). For those, omit the effort signal — the request
        // stays valid and `enable_thinking: false` is the strongest disable
        // the upstream accepts. With no catalog signal either way (static
        // fallback / tests), keep sending "none".
        parameters.enable_thinking = false;
        const tc = modelConfig?.thinking_config;
        const lacksDisabledBranch = (tc?.enabled?.efforts && !tc.disabled) || model.thinkingLevelMap?.off === null;
        if (!lacksDisabledBranch) {
          parameters.reasoning_effort = "none";
        }
      }

      const reqBody: Record<string, unknown> = {
        request_id: crypto.randomUUID(),
        request_set_id: recordID,
        chat_record_id: recordID,
        session_id: sessionID,
        stream: true,
        chat_task: "FREE_INPUT",
        is_reply: true,
        is_retry: false,
        source: 1,
        version: "3",
        session_type: "qodercli",
        agent_id: "agent_common",
        task_id: "common",
        code_language: "",
        chat_prompt: "",
        image_urls: null,
        aliyun_user_type: "",
        // Qoder's server ignores the top-level `system` field (verified: the
        // model never sees it). Inject the system prompt as a leading
        // role:system message instead, which the server does honor.
        system: "",
        messages: systemText ? [{ role: "system", content: systemText }, ...normalizedMessages] : normalizedMessages,
        tools: toolsRaw || [],
        parameters,
        chat_context: {
          chatPrompt: "",
          imageUrls: null,
          extra: {
            context: [],
            modelConfig: {
              key: qoderModel,
              is_reasoning: reasoningLevel ? isReasoning : false,
            },
            originalContent: lastUserText,
          },
          features: [],
          text: lastUserText,
        },
        model_config: reasoningLevel ? modelConfig : { ...modelConfig, is_reasoning: false },
        business: {
          product: "cli",
          // The official CLI reports its own version here (1.1.104 in the
          // capture); the bundled "1.0.0" was never a real CLI version.
          version: getGatewayCosyVersion(),
          type: "agent",
          stage: "start",
          // The CLI reuses the request_set_id as the business id.
          id: recordID,
          model_key: qoderModel,
          name: lastUserText.substring(0, 30),
          begin_at: Date.now(),
        },
      };

      let chatBase = getQoderChatBaseUrl(providerMode);
      let chatURL = getQoderChatURL(providerMode, chatBase);
      // The finish telemetry replays the business block's begin time and name.
      const businessBlock = reqBody.business as { begin_at: number; name: string };
      const businessBeginAt = businessBlock.begin_at;
      const businessName = businessBlock.name;
      const attemptedChatBases = new Set<string>();
      let switchedChatEndpoint = false;
      let chatEndpointSwitches = 0;
      const modelSource = modelConfig.source || "system";

      // A caller-provided retry budget (including an explicit 0) wins; otherwise
      // retry twice, capped at qodercli's own recovery limit. Non-finite values
      // fall back to the default so the caps stay finite.
      const requestedRetries = options?.maxRetries;
      const modelBusyRetries = Math.min(
        Math.max(
          0,
          typeof requestedRetries === "number" && Number.isFinite(requestedRetries)
            ? Math.floor(requestedRetries)
            : DEFAULT_MODEL_BUSY_RETRIES,
        ),
        MAX_MODEL_BUSY_RETRIES,
      );
      // pi's contract: `maxRetryDelayMs: 0` disables the caller cap. The
      // provider's own 5s cap still applies, so a positive retryAfterSeconds is
      // never truncated to zero.
      const requestedMaxWaitMs = options?.maxRetryDelayMs;
      const modelBusyMaxWaitMs =
        typeof requestedMaxWaitMs === "number" && Number.isFinite(requestedMaxWaitMs) && requestedMaxWaitMs > 0
          ? Math.min(MODEL_BUSY_MAX_WAIT_MS, requestedMaxWaitMs)
          : MODEL_BUSY_MAX_WAIT_MS;

      let encodedBytes = qoderEncodeBody(Buffer.from(JSON.stringify(reqBody)));
      const signRequest = () =>
        buildAuthHeaders(encodedBytes, chatURL, {
          userID,
          authToken: accessToken,
          name,
          email,
          machineID,
          // The organization pair goes only on enterprise requests: the
          // personal providers keep sending the empty pair, as before.
          // The identity carries it when the account belongs to an
          // organization (read from user info at login); a session without
          // it sends the empty pair, i.e. today's behaviour.
          ...(model.provider === ENTERPRISE_PROVIDER_ID
            ? {
                organizationId: ident.organizationId,
                organizationName: ident.organizationName,
              }
            : {}),
        });
      let headers = signRequest();
      const prepareRetry = () => {
        // The official CLI rotates these IDs together and keeps request_set_id.
        const nextId = crypto.randomUUID();
        reqBody.request_id = nextId;
        reqBody.chat_record_id = nextId;
        encodedBytes = qoderEncodeBody(Buffer.from(JSON.stringify(reqBody)));
        headers = signRequest();
      };

      const thinkingEnabled = (options?.reasoning as unknown) !== false && (options?.reasoning as unknown) !== "off";

      // Exactly one `start` per logical stream: recovery retries reuse it.
      stream.push({ type: "start", partial: output });

      // Whether this turn already spent its one lapsed-auth renewal (see the
      // relogin branch in the retry loop below).
      let relogged = false;

      // Queue-wait time already spent this turn, shared across attempts so a
      // queue that never drains cannot wait forever (see the queued branch).
      let queueWaitSpentMs = 0;

      // Set inside runAttempt once a chat POST has actually gone out, so the
      // finish telemetry is reported per POST, never for a pre-flight failure.
      let attemptPosted = false;
      let sawModelOutput = false;

      const runAttempt = async (signal: AbortSignal, armTimeout: (phase?: string) => void): Promise<void> => {
        // Reset every mutable output field BEFORE the request: a failed attempt
        // may otherwise leak metadata, usage (including Qoder credits) or a
        // finish_reason into the attempt that succeeds, or into the terminal
        // error when the next attempt fails at fetch/HTTP level.
        output.stopReason = "stop";
        output.errorMessage = undefined;
        output.responseId = undefined;
        output.responseModel = undefined;
        output.usage = {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };

        sawModelOutput = false;
        droppedPayloads = 0;
        armTimeout("response headers");
        const response = await fetchWithSignal(
          chatURL,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "text/event-stream",
              "Cache-Control": "no-cache",
              "Accept-Encoding": "identity",
              "X-Model-Key": qoderModel,
              "X-Model-Source": modelSource,
              ...QODER_CLI_CHAT_HEADERS,
              ...headers,
            },
            body: encodedBytes as unknown as BodyInit,
          },
          signal,
        ).catch(() => {
          signal.throwIfAborted();
          throw new Error("Qoder network error while opening the chat response");
        });
        attemptPosted = true;
        armTimeout();

        if (!response.ok) {
          const hint = parseRetryAfter(response.headers.get("retry-after"));
          let errText = "";
          if (response.status >= 400 && response.status < 500) {
            errText = await withRequestTimeout(
              signal,
              Math.min(timeoutMs, ERROR_BODY_TIMEOUT_MS),
              (bodySignal, arm) => {
                arm("error response body");
                return readResponseText(response.body, bodySignal, MAX_ERROR_BODY_BYTES);
              },
            ).catch(() => {
              signal.throwIfAborted();
              return "";
            });
          } else {
            void response.body?.cancel().catch(() => {});
          }
          if (isDailyChatLimitRejection(errText)) {
            throw new QoderDailyChatLimitError(`Upstream status ${response.status}: ${DAILY_CHAT_LIMIT_DETAIL}`);
          }
          throw new QoderHttpError(response.status, responseDetail(response.status, errText, providerMode), hint);
        }

        const reader = response.body
          ? openResponseReader(response.body, signal, () => armTimeout("response body"))
          : undefined;
        if (!reader) throw new Error("No response body");
        const decoder = new SseLineDecoder();

        let errorEvent = false;
        let contentBlockIndex = -1;
        let thinkingBlockIndex = -1;
        // Tail of the reasoning channel before DSML residue is stripped. Only the
        // tail matters (the degenerate-turn check looks for trailing markup), so
        // this stays bounded instead of growing with the reply.
        let rawReasoningTail = "";
        let toolCalls: ToolCallAggregation | undefined;

        const thinkingParser = thinkingEnabled ? new ThinkingTagParser(output, stream) : null;

        // `data: [DONE]` is the end of the response. Break the read loop too, not
        // just the line loop: Qoder's gateway keeps the HTTP body open after the
        // sentinel, so waiting for `done` from reader.read() hung until the
        // server or the OS eventually closed the socket. The full reply had
        // already been streamed by then, so the agent looked stuck with no error.
        let sawDone = false;
        let sawFinish = false;

        try {
          while (!sawDone) {
            const { done, value } = await reader.read().catch(() => {
              options?.signal?.throwIfAborted();
              throw new Error("Qoder server error: connection lost while reading the response body");
            });

            for (const rawLine of decoder.push(value)) {
              const line = rawLine.trim();

              if (!line.startsWith("data:")) {
                if (line === "") errorEvent = false;
                else if (line.startsWith("event:")) errorEvent = line.slice(6).trim() === "error";
                continue;
              }

              const dataStr = line.substring(5).trim();
              if (!errorEvent && dataStr === "[DONE]") {
                sawDone = true;
                break;
              }

              // Which JSON the SyntaxError came from decides whether the line
              // was noise (envelope) or lost model output (payload).
              let parsePhase: "envelope" | "payload" = "envelope";
              try {
                const envelope = JSON.parse(dataStr) ?? {};

                if (envelope.statusCodeValue && envelope.statusCodeValue !== 200) {
                  const statusValue = envelope.statusCodeValue;
                  const status =
                    typeof statusValue === "string" && /^\d{3}$/.test(statusValue) ? Number(statusValue) : statusValue;
                  if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) {
                    throw new Error("Qoder upstream error event: invalid status");
                  }
                  if (status >= 300 || status < 200) {
                    const busy = parseModelBusyRejection(envelope.body);
                    if (busy) {
                      throw new QoderModelBusyError(
                        busy.kind === "ready" ? busy.retryAfterMs : 0,
                        busy.kind === "queued" ? busy : undefined,
                      );
                    }
                    if (isDailyChatLimitRejection(envelope.body)) {
                      throw new QoderDailyChatLimitError(
                        `Upstream status ${status}: ${DAILY_CHAT_LIMIT_DETAIL}`,
                        sawModelOutput,
                      );
                    }
                    const entries = isObject(envelope.headers) ? Object.entries(envelope.headers) : [];
                    const field = entries.find(([key]) => key.toLowerCase() === "retry-after")?.[1];
                    const value = Array.isArray(field) ? field[0] : field;
                    const hint = parseRetryAfter(
                      typeof value === "string" ? value : response.headers?.get("retry-after"),
                    );
                    throw new QoderHttpError(status, responseDetail(status, envelope.body, providerMode), hint);
                  }
                }

                if (errorEvent || envelope.error || envelope.type === "error") {
                  throw new Error("Qoder upstream error event");
                }

                const innerStr = envelope.body;
                // The gateway sends the sentinel wrapped in an envelope
                // (`body: "[DONE]"`) as well as bare, and both mean the reply is
                // over, so both have to end the read loop.
                if (innerStr === "[DONE]") {
                  sawDone = true;
                  break;
                }
                if (!innerStr) continue;

                parsePhase = "payload";
                const inner = JSON.parse(innerStr);
                if (inner?.error || inner?.type === "error") throw new Error("Qoder upstream error event");
                if (!inner || typeof inner !== "object" || Array.isArray(inner)) {
                  droppedPayloads++;
                  continue;
                }
                if (inner.id) output.responseId = inner.id as string;
                if (inner.model) output.responseModel = inner.model as string;
                if (inner.usage) {
                  applyQoderCredits(output.usage, inner.usage, model.provider === "qoder-cn" ? "qoder-cn" : "qoder");
                  const u = inner.usage as {
                    prompt_tokens?: number;
                    completion_tokens?: number;
                    total_tokens?: number;
                    completion_tokens_details?: { reasoning_tokens?: number };
                    prompt_tokens_details?: {
                      cacheable_tokens?: number;
                      cached_tokens?: number;
                      cache_write_tokens?: number;
                    };
                  };
                  // pi-core computes `promptTokens = input + cacheRead + cacheWrite`
                  // (Anthropic convention: `input` EXCLUDES cached/written tokens).
                  // Qoder follows OpenAI semantics where `prompt_tokens` INCLUDES
                  // `cached_tokens`, so subtract cacheRead (and cache_write_tokens
                  // when reported) to match the contract pi-ai's own OpenAI
                  // provider uses. `cacheable_tokens` is a capacity metric, not a
                  // write count (it is 0 even on first-turn writes), so it is NOT
                  // mapped to cacheWrite.
                  const promptTokens = u.prompt_tokens ?? 0;
                  const cacheReadTokens = u.prompt_tokens_details?.cached_tokens ?? 0;
                  const cacheWriteTokens = u.prompt_tokens_details?.cache_write_tokens ?? 0;
                  output.usage.input = Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens);
                  output.usage.output = u.completion_tokens ?? 0;
                  output.usage.totalTokens = u.total_tokens ?? 0;
                  output.usage.cacheRead = cacheReadTokens;
                  output.usage.cacheWrite = cacheWriteTokens;
                }
                if (inner.choices != null && !Array.isArray(inner.choices)) {
                  droppedPayloads++;
                  continue;
                }
                if (inner.choices?.length > 0) {
                  const choice = inner.choices[0];
                  if (!choice || typeof choice !== "object" || Array.isArray(choice)) {
                    droppedPayloads++;
                    continue;
                  }
                  const delta = choice.delta;

                  if (delta) {
                    // Any raw generation field ends recovery for this stream: a
                    // retry could duplicate text, thinking, or tool arguments
                    // (including fragments still buffered in the tag parser).
                    if (
                      delta.reasoning_content ||
                      delta.content ||
                      (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0)
                    ) {
                      sawModelOutput = true;
                    }
                    // 1. Process reasoning/thinking content (API reasoning)
                    if (delta.reasoning_content) {
                      // Qoder's backend sometimes routes a literal `<thinking>`
                      // opener into reasoning_content (with the matching
                      // `</thinking>` closer landing in the content stream), and
                      // sometimes leaks unparsed DSML tool-call markup there. Strip
                      // both so the thinking block stays clean, matching the SDK's
                      // ContentBlock model.
                      rawReasoningTail = (rawReasoningTail + delta.reasoning_content).slice(-512);
                      const reasoningChunk = stripDsmlResidue(stripThinkingTags(delta.reasoning_content));
                      if (reasoningChunk) {
                        if (thinkingBlockIndex === -1) {
                          thinkingBlockIndex = output.content.length;
                          output.content.push({ type: "thinking", thinking: "" });
                          stream.push({ type: "thinking_start", contentIndex: thinkingBlockIndex, partial: output });
                        }
                        const block = output.content[thinkingBlockIndex] as ThinkingContent;
                        block.thinking += reasoningChunk;
                        stream.push({
                          type: "thinking_delta",
                          contentIndex: thinkingBlockIndex,
                          delta: reasoningChunk,
                          partial: output,
                        });
                      }
                    }

                    // 2. Process text content
                    if (delta.content) {
                      // End API thinking block if active
                      if (thinkingBlockIndex !== -1) {
                        const block = output.content[thinkingBlockIndex] as ThinkingContent;
                        stream.push({
                          type: "thinking_end",
                          contentIndex: thinkingBlockIndex,
                          content: block.thinking,
                          partial: output,
                        });
                        thinkingBlockIndex = -1;
                      }

                      if (thinkingParser) {
                        thinkingParser.processChunk(delta.content);
                        if (toolCalls?.lastToolState) refreshToolIndexes(output, toolCalls);
                      } else {
                        if (contentBlockIndex === -1) {
                          contentBlockIndex = output.content.length;
                          output.content.push({ type: "text", text: "" });
                          stream.push({ type: "text_start", contentIndex: contentBlockIndex, partial: output });
                        }
                        const block = output.content[contentBlockIndex] as TextContent;
                        block.text += delta.content;
                        stream.push({
                          type: "text_delta",
                          contentIndex: contentBlockIndex,
                          delta: delta.content,
                          partial: output,
                        });
                      }
                    }

                    // 3. Process tool calls
                    if (delta.tool_calls != null && !Array.isArray(delta.tool_calls)) {
                      throw new UnusableToolCallError("Invalid tool-call list");
                    }
                    if (Array.isArray(delta.tool_calls)) {
                      for (const tc of delta.tool_calls) {
                        if (
                          !tc ||
                          typeof tc !== "object" ||
                          Array.isArray(tc) ||
                          (tc.index != null && (!Number.isSafeInteger(tc.index) || tc.index < 0)) ||
                          (tc.function != null && (typeof tc.function !== "object" || Array.isArray(tc.function)))
                        ) {
                          throw new UnusableToolCallError("Invalid tool-call entry");
                        }
                        const id = tc.id ?? "";
                        const name = tc.function?.name ?? "";
                        const argDelta = tc.function?.arguments ?? "";
                        if (typeof id !== "string" || typeof name !== "string") {
                          throw new Error("Tool-call identity conflict: invalid metadata");
                        }
                        if (typeof argDelta !== "string") throw new Error("Invalid tool-call argument fragment");
                        if (!id && !name && !argDelta) continue;

                        toolCalls ??= {
                          states: [],
                          byId: new Map(),
                          byIndex: new Map(),
                          unscopedCandidates: new Set(),
                          statesByBlock: new Map(),
                        };
                        const index = typeof tc.index === "number" ? tc.index : undefined;
                        let candidates: ToolCallCandidates | undefined;
                        if (index !== undefined) {
                          candidates = toolCalls.byIndex.get(index);
                          if (!candidates) {
                            candidates = { states: new Set(), complete: new Set(), unique: undefined };
                            toolCalls.byIndex.set(index, candidates);
                          }
                        }
                        let state = id ? toolCalls.byId.get(id) : undefined;
                        let associated = !!state && !!candidates && candidates.states.has(state);
                        if (id && candidates && !associated && candidates.complete.size > 0) {
                          retireCompleteCandidates(toolCalls, candidates);
                        }
                        const available = candidates?.states ?? toolCalls.unscopedCandidates;
                        if (!state) {
                          const only =
                            available.size === 1
                              ? candidates
                                ? candidates.unique
                                : available.values().next().value
                              : undefined;
                          if (!id && available.size > 1) {
                            throw new Error(`Ambiguous tool-call continuation (candidates=${available.size})`);
                          }
                          // An explicit new ID never overwrites another identity.
                          // Only a unique, still-unidentified provisional can bind.
                          if (only && (!id || !only.id)) {
                            state = only;
                            associated = candidates !== undefined;
                          } else {
                            state = {
                              argumentChunks: [],
                              argumentLength: 0,
                              depth: 0,
                              inString: false,
                              escaped: false,
                              complete: false,
                              id: "",
                              name: "",
                              contentIndex: -1,
                              candidates: new Set(),
                              unindexed: index === undefined,
                            };
                            toolCalls.states.push(state);
                          }
                        }
                        if (name && state.name && name !== state.name) {
                          throw new Error("Tool-call identity conflict: inconsistent name");
                        }
                        const newlyIdentified = !!id && !state.id;
                        const newlyNamed = !!name && !state.name;
                        if (newlyIdentified) {
                          state.id = id;
                          toolCalls.byId.set(id, state);
                        }
                        if (newlyNamed) state.name = name;
                        if (!associated) {
                          // Indexed continuations already have all three links.
                          // Unindexed explicit IDs can reactivate retired states.
                          toolCalls.unscopedCandidates.add(state);
                          if (candidates) {
                            state.unindexed = false;
                            state.candidates.add(candidates);
                            candidates.states.add(state);
                            candidates.unique = candidates.states.size === 1 ? state : undefined;
                            if (state.complete && state.id) candidates.complete.add(state);
                          }
                        }

                        const wasComplete = state.complete;
                        if (argDelta) appendToolArguments(state, argDelta);
                        if (state.complete && state.id && (!wasComplete || newlyIdentified)) {
                          // Each association is registered at most once on closure,
                          // not revisited on every fragment or repeated ID.
                          for (const scope of state.candidates) scope.complete.add(state);
                        }

                        if (!state.block && (state.id || state.name)) {
                          state.block = { type: "toolCall", id: state.id, name: state.name, arguments: {} };
                          state.contentIndex = output.content.length;
                          output.content.push(state.block);
                          toolCalls.statesByBlock.set(state.block, state);
                          toolCalls.lastToolState = state;
                          stream.push({ type: "toolcall_start", contentIndex: state.contentIndex, partial: output });
                          // Argument-only provisional fragments have no content
                          // position until this block exists. Replay them in order.
                          for (const fragment of state.argumentChunks) {
                            stream.push({
                              type: "toolcall_delta",
                              contentIndex: state.contentIndex,
                              delta: fragment,
                              partial: output,
                            });
                          }
                        } else if (state.block) {
                          if (newlyIdentified) state.block.id = state.id;
                          if (newlyNamed) state.block.name = state.name;
                          if (argDelta) {
                            stream.push({
                              type: "toolcall_delta",
                              contentIndex: state.contentIndex,
                              delta: argDelta,
                              partial: output,
                            });
                          }
                        }
                      }
                    }
                  }

                  const finishReason = choice.finish_reason;
                  if (finishReason != null && finishReason !== "") {
                    sawFinish = true;
                    switch (finishReason) {
                      case "stop":
                      case "length":
                        output.stopReason = finishReason;
                        break;
                      case "tool_calls":
                      case "function_call":
                      case "toolUse":
                        output.stopReason = "toolUse";
                        break;
                      case "content_filter":
                        throw new Error("Qoder response rejected by content filter");
                      default:
                        throw new Error("Qoder server error: unexpected finish reason");
                    }
                  }
                }
              } catch (e) {
                // A single malformed SSE line shouldn't kill the stream — skip it.
                // But a genuine upstream error (thrown below) must propagate to the
                // outer catch and surface as stopReason="error", not be swallowed.
                if (e instanceof SyntaxError) {
                  if (errorEvent) throw new Error("Qoder upstream error event");
                  // An unparseable envelope is keepalive noise. An unparseable
                  // payload is model output we will never see; it has to be
                  // accounted for, or the turn ends as an unexplained
                  // "invalid arguments" failure that no retry policy covers.
                  if (parsePhase === "payload" || dataStr.startsWith("{")) droppedPayloads += 1;
                  if (process.env.QODER_DEBUG) {
                    console.error("[pi-provider-qoder] skipping malformed SSE line");
                  }
                  continue;
                }
                throw e;
              }
            }
            if (done) break;
          }
        } finally {
          reader.close();
          armTimeout();
          signal.throwIfAborted();
        }

        options?.signal?.throwIfAborted();
        if (!sawDone && !sawFinish) {
          throw new Error("Qoder server error: stream ended without a finish marker");
        }

        if (thinkingParser) {
          thinkingParser.finalize();
          if (toolCalls?.lastToolState) refreshToolIndexes(output, toolCalls);
        }

        if (thinkingBlockIndex !== -1) {
          const block = output.content[thinkingBlockIndex] as ThinkingContent;
          stream.push({
            type: "thinking_end",
            contentIndex: thinkingBlockIndex,
            content: block.thinking,
            partial: output,
          });
        }

        if (toolCalls) {
          // Validate the whole batch before publishing any successful end event.
          for (const state of toolCalls.states) {
            if (!state.id || !state.name) {
              throw new UnusableToolCallError(`Unresolved tool-call identity (characters=${state.argumentLength})`);
            }
            // Validation only: the terminal classification happens once, in the
            // stream's outer catch, so every site that gives up on a call — this
            // loop, the identity check above, and the mid-stream argument
            // accumulator — reports the same failure the same way.
            parseToolArguments(state);
          }
          if (toolCalls.statesByBlock.size > 0 && output.stopReason !== "length") {
            output.stopReason = "toolUse";
          }
        }
        if (droppedPayloads > 0) {
          throw new Error("Qoder server error: unparseable upstream payload");
        }
        if (output.stopReason === "toolUse" && !toolCalls?.statesByBlock.size) {
          throw new Error("Qoder server error: tool-call finish without a tool call");
        }
        // A turn the gateway stripped the tool call out of has no text and no tool
        // call, so `stop` reads as a finished task: the agent loop ends the turn
        // and the work dies with no error to retry. Report it instead.
        if (isDegenerateDsmlTurn(output, rawReasoningTail)) {
          output.stopReason = "error";
          // "server error" is deliberate: pi-ai classifies an assistant error by
          // matching its message (RETRYABLE_PROVIDER_ERROR_PATTERN), and that
          // phrase is what makes the turn retryable instead of a dead end.
          output.errorMessage =
            "Qoder server error: degenerate model output (unparseable DSML tool-call markup, no tool call executed)";
          stream.push({ type: "error", reason: "error", error: output });
          stream.end();
          return;
        }

        if (output.content.length === 0 && output.stopReason !== "length") {
          throw new Error("Qoder server error: empty model response");
        }
        if (toolCalls) {
          // Publish the validated batch in the order calls became identifiable.
          for (const [block, state] of toolCalls.statesByBlock) {
            block.arguments = parseToolArguments(state);
            stream.push({ type: "toolcall_end", contentIndex: state.contentIndex, toolCall: block, partial: output });
          }
        }
        stream.push({
          type: "done",
          reason: output.stopReason as Extract<AssistantMessage["stopReason"], "stop" | "length" | "toolUse">,
          message: output,
        });
        stream.end();
      };

      for (let attempt = 0; ; attempt++) {
        const attemptStartedAt = Date.now();
        attemptPosted = false;
        // The official CLI reports a finish pair per chat POST, even for
        // attempts that end aborted. Fire-and-forget: never delays the turn.
        const finishReport = (stage: AttemptFinishReport["stage"]): void => {
          if (!attemptPosted) return;
          // Narrow the (always-set) token for the nested closure, as above.
          const chatToken = accessToken;
          if (!chatToken) return;
          void reportAttemptFinish({
            mode: providerMode,
            modelKey: qoderModel,
            requestSetID: recordID,
            sessionID,
            userID,
            accessToken: chatToken,
            name,
            email,
            machineID,
            businessBeginAt,
            businessName,
            stage,
            timeConsumedMs: Date.now() - attemptStartedAt,
          });
        };
        try {
          await withRequestTimeout(caller, timeoutMs, runAttempt);
          finishReport(options?.signal?.aborted ? "abort" : "complete");
          if (switchedChatEndpoint) {
            // Only persist a node that actually served a request; a node that
            // failed again during rotation is never written.
            rememberChatBaseUrl(providerMode, chatBase);
          }
          return;
        } catch (e) {
          finishReport(options?.signal?.aborted ? "abort" : "error");
          caller?.throwIfAborted();
          // A chat Qoder answers 401/403 "Login expired" (105) is sent again
          // once, after one renewal — magpie's `relogin`, bounded here to a
          // single retry per turn and only before any model output, so a
          // retry never duplicates streamed text. The renewal runs on the
          // stored session (auth.json); under OMP the host owns the
          // credentials in agent.db instead, so there is nothing to renew
          // from here and the original error stands.
          if (!relogged && !sawModelOutput && e instanceof QoderHttpError && isLapsedAuthError(e)) {
            const stored = getCachedCredentials("", model.provider);
            if (stored?.access) {
              try {
                const renewed = await withRequestTimeout(caller, recoveryTimeoutMs, (signal, arm) => {
                  arm("credential renewal");
                  return waitWithSignal(refreshSession(stored, providerMode), signal);
                });
                caller?.throwIfAborted();
                if (renewed.access && renewed.access !== accessToken) {
                  accessToken = renewed.access;
                  saveCredentialsToAuthFile(model.provider, renewed);
                  relogged = true;
                  prepareRetry();
                  continue;
                }
              } catch {
                caller?.throwIfAborted();
              }
            }
          }
          if (e instanceof QoderDailyChatLimitError) {
            if (!e.sawModelOutput && chatEndpointSwitches < MAX_CHAT_ENDPOINT_SWITCHES) {
              const nextBase = await withRequestTimeout(caller, recoveryTimeoutMs, (signal, arm) => {
                arm("chat endpoint discovery");
                return rotateChatEndpoint(
                  providerMode,
                  { userID, authToken: accessToken, name, email, machineID },
                  attemptedChatBases,
                  signal,
                );
              }).catch(() => {
                caller?.throwIfAborted();
                return undefined;
              });
              if (nextBase) {
                chatEndpointSwitches++;
                switchedChatEndpoint = true;
                chatBase = nextBase;
                chatURL = getQoderChatURL(providerMode, chatBase);
                headers = signRequest();
                continue;
              }
            }
            throw e;
          }
          if (e instanceof QoderHttpError && e.retryable) {
            const hint = e.retryAfterMs;
            if (sawModelOutput || attempt >= modelBusyRetries || (hint !== undefined && hint > modelBusyMaxWaitMs)) {
              const delay = hint === undefined ? "" : `, retry-after-ms=${hint}`;
              const partial = sawModelOutput ? ", after partial output" : "";
              throw new Error(`${e.message} (attempts=${attempt + 1}${delay}${partial})`);
            }
            await sleepWithAbort(hint ?? Math.min(HTTP_RETRY_BASE_MS * 2 ** attempt, modelBusyMaxWaitMs), caller);
            caller?.throwIfAborted();
            prepareRetry();
            continue;
          }
          if (!(e instanceof QoderModelBusyError)) throw e;
          if (sawModelOutput) {
            throw new Error("Qoder model rejected the request after partial output (10605 RESOURCE_LIMIT)");
          }
          if (e.queue) {
            // Release the rejected chat body before waiting on the scheduler.
            const busy = e.queue;
            const remainingQueueMs = QUEUE_MAX_WAIT_MS - queueWaitSpentMs;
            if (remainingQueueMs <= 0) throw formatQueuedBusyError(busy);
            const { ready, waitedMs } = await waitForQueueSlot({
              baseUrl: chatBase,
              recordID,
              modelKey: qoderModel,
              queueType: busy.queueType,
              buildHeaders: (url) => ({
                "Content-Type": "application/json",
                ...QODER_CLI_CHAT_HEADERS,
                ...buildAuthHeaders(null, url, { userID, authToken: accessToken, name, email, machineID }),
                "X-Model-Key": qoderModel,
                "X-Request-ID": crypto.randomUUID(),
                "X-Session-ID": sessionID,
              }),
              signal: caller,
              maxWaitMs: remainingQueueMs,
            });
            queueWaitSpentMs += waitedMs;
            if (!ready) throw formatQueuedBusyError(busy);
          }
          const requestedWaitMs = e.retryAfterMs ?? 0;
          if (attempt >= modelBusyRetries) {
            throw new Error(
              `Qoder server error: model is busy (10605 RESOURCE_LIMIT, retryAfterSeconds=${Math.round(requestedWaitMs / 1000)}, attempts=${attempt + 1})`,
            );
          }
          if (requestedWaitMs > modelBusyMaxWaitMs) {
            throw new Error(
              `Qoder server error: model is busy (10605 RESOURCE_LIMIT, requested delay ${requestedWaitMs}ms exceeds local cap ${modelBusyMaxWaitMs}ms)`,
            );
          }
          await sleepWithAbort(requestedWaitMs, caller);
          caller?.throwIfAborted();
          prepareRetry();
        }
      }
    } catch (e: unknown) {
      const aborted = options?.signal?.aborted === true;
      if (!aborted && droppedPayloads > 0 && e instanceof UnusableToolCallError) {
        // Keep content indexes in earlier partial events intact.
        if (process.env.QODER_DEBUG) {
          console.error("[pi-provider-qoder] lost tool-call argument stream", droppedPayloads);
        }
        const terminal: AssistantMessage = {
          ...output,
          content: output.content.filter((block) => block.type !== "toolCall"),
          stopReason: "error",
          errorMessage: lostToolArgumentStream().message,
        };
        stream.push({ type: "error", reason: "error", error: terminal });
        try {
          stream.end();
        } catch {}
        return;
      }
      // Cancellation outranks recovery: an aborted turn keeps `aborted`, never a
      // retry-classified server error for a turn the user cancelled.
      const reason = aborted ? "aborted" : "error";
      const terminal: AssistantMessage = {
        ...output,
        content: output.content.filter((block) => block.type !== "toolCall"),
        stopReason: reason,
        errorMessage: aborted ? "Aborted" : e instanceof Error ? e.message : "Qoder request failed",
      };
      stream.push({ type: "error", reason, error: terminal });
      try {
        stream.end();
      } catch {}
    }
  })();

  return stream;
}
