import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type ToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { ZERO_COST } from "../catalog.js";
import { renderTranscript, splitTranscript } from "./history.js";
import { ENTERPRISE_API, ENTERPRISE_PROVIDER_ID, getSdkModelId, trackEnterpriseTurn } from "./models.js";
import { loadZod, type QoderAgentSdk, type SdkMessage, type SdkStreamEvent, type SdkUsage } from "./sdk.js";
import { createToolServer, hostNote } from "./tools.js";

const debugEnabled = (): boolean => process.env.PI_PROVIDER_QODER_ENTERPRISE_DEBUG === "1";

interface PendingBlock {
  kind: "thinking";
  contentIndex: number;
}

interface PendingToolUse {
  id: string;
  name: string;
  json: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseArguments(json: string): ToolCall["arguments"] {
  try {
    const parsed: unknown = JSON.parse(json || "{}");
    return isRecord(parsed) ? (parsed as ToolCall["arguments"]) : {};
  } catch {
    return {};
  }
}

function applyUsage(usage: AssistantMessage["usage"], reported: SdkUsage | undefined): void {
  if (!reported) return;
  usage.input = reported.input_tokens ?? usage.input;
  usage.output = reported.output_tokens ?? usage.output;
  usage.cacheRead = reported.cache_read_input_tokens ?? usage.cacheRead;
  usage.cacheWrite = reported.cache_creation_input_tokens ?? usage.cacheWrite;
}

/**
 * One pi turn is one runtime `query()` limited to a single model turn. The
 * runtime ignores `tools: []` (its built-ins stay available) and runs its own
 * agent loop, so without `maxTurns: 1` it would execute tool calls itself and
 * the model would repeat them. pi keeps the loop: tool_use blocks come back
 * as pi tool calls and the results are rendered into the next prompt.
 */
export function streamQoderEnterprise(
  sdk: QoderAgentSdk,
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const output: AssistantMessage = {
    role: "assistant",
    content: [],
    api: ENTERPRISE_API,
    provider: ENTERPRISE_PROVIDER_ID,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { ...ZERO_COST, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };

  // The model's text is merged into a single block, whichever runtime block it
  // arrived in, so tool_use blocks between text do not split it.
  let textIndex = -1;
  let textEnded = false;
  const thinking = new Map<number, PendingBlock>();
  const toolUses = new Map<number, PendingToolUse>();
  const toolCalls: ToolCall[] = [];
  // Only pi's own tools are relayed. The runtime keeps built-in tools (such as
  // mcp_list) available even with `tools: []`, and pi cannot execute those.
  let knownToolNames = new Set<string>();

  const emitThinking = (contentIndex: number, delta: string): void => {
    const block = output.content[contentIndex];
    if (block?.type !== "thinking") return;
    block.thinking += delta;
    stream.push({ type: "thinking_delta", contentIndex, delta, partial: output });
  };

  const emitText = (delta: string): void => {
    if (textIndex < 0) {
      textIndex = output.content.length;
      output.content.push({ type: "text", text: "" });
      stream.push({ type: "text_start", contentIndex: textIndex, partial: output });
    }
    (output.content[textIndex] as { text: string }).text += delta;
    stream.push({ type: "text_delta", contentIndex: textIndex, delta, partial: output });
  };

  const endText = (): void => {
    if (textIndex < 0 || textEnded) return;
    textEnded = true;
    stream.push({
      type: "text_end",
      contentIndex: textIndex,
      content: (output.content[textIndex] as { text: string }).text,
      partial: output,
    });
  };

  const onBlockStart = (event: SdkStreamEvent): void => {
    const index = event.index ?? -1;
    const block = event.content_block;
    if (event.type !== "content_block_start" || !block) return;
    if (block.type === "thinking") {
      const contentIndex = output.content.length;
      output.content.push({ type: "thinking", thinking: "" });
      thinking.set(index, { kind: "thinking", contentIndex });
      stream.push({ type: "thinking_start", contentIndex, partial: output });
      if (block.thinking) emitThinking(contentIndex, block.thinking);
    } else if (block.type === "tool_use" && typeof block.name === "string") {
      const input = isRecord(block.input) && Object.keys(block.input).length > 0 ? JSON.stringify(block.input) : "";
      toolUses.set(index, { id: block.id ?? `call_${index}`, name: block.name, json: input });
    }
  };

  const onBlockDelta = (event: SdkStreamEvent): void => {
    const index = event.index ?? -1;
    const delta = event.delta;
    if (event.type !== "content_block_delta" || !delta) return;
    const pendingThinking = thinking.get(index);
    if (pendingThinking && delta.type === "thinking_delta" && delta.thinking) {
      emitThinking(pendingThinking.contentIndex, delta.thinking);
    } else if (delta.type === "text_delta" && delta.text) {
      emitText(delta.text);
    } else if (delta.type === "input_json_delta" && delta.partial_json) {
      const pending = toolUses.get(index);
      if (pending) pending.json += delta.partial_json;
    }
  };

  const onBlockStop = (event: SdkStreamEvent): void => {
    const index = event.index ?? -1;
    if (event.type !== "content_block_stop") return;
    const pendingThinking = thinking.get(index);
    if (pendingThinking) {
      thinking.delete(index);
      const block = output.content[pendingThinking.contentIndex];
      stream.push({
        type: "thinking_end",
        contentIndex: pendingThinking.contentIndex,
        content: block?.type === "thinking" ? block.thinking : "",
        partial: output,
      });
      return;
    }
    const pending = toolUses.get(index);
    if (!pending) return;
    toolUses.delete(index);
    if (knownToolNames.has(pending.name)) {
      toolCalls.push({ type: "toolCall", id: pending.id, name: pending.name, arguments: parseArguments(pending.json) });
    }
  };

  const fail = (message: string, reason: "error" | "aborted"): void => {
    output.stopReason = reason;
    output.errorMessage = message;
    stream.push({ type: "error", reason, error: output });
    try {
      stream.end();
    } catch {
      // Already ended.
    }
  };

  const run = async (): Promise<void> => {
    stream.push({ type: "start", partial: output });
    const abortController = new AbortController();
    const forwardAbort = (): void => abortController.abort();
    options?.signal?.addEventListener("abort", forwardAbort, { once: true });
    if (options?.signal?.aborted) abortController.abort();
    try {
      const z = await loadZod();
      const { messages, systemText, tools } = splitTranscript(context);
      knownToolNames = new Set(tools.map((tool) => tool.name));
      const systemPrompt = [systemText.trim(), hostNote(tools)].filter(Boolean).join("\n\n");
      const sdkStream = sdk.query({
        prompt: renderTranscript(messages),
        options: {
          auth: sdk.qodercliAuth(),
          model: getSdkModelId(model.id),
          cwd: process.cwd(),
          tools: [],
          allowedTools: [],
          settingSources: [],
          strictMcpConfig: true,
          mcpServers: createToolServer(z, sdk, tools),
          persistSession: false,
          includePartialMessages: true,
          maxTurns: 1,
          abortController,
          ...(systemPrompt ? { systemPrompt } : {}),
        },
      });
      let result: SdkMessage | null = null;
      let stopReason: string | null = null;
      let sawStream = false;
      for await (const message of sdkStream) {
        if (message.event) {
          sawStream = true;
          const event = message.event;
          if (event.type === "content_block_start") onBlockStart(event);
          else if (event.type === "content_block_delta") onBlockDelta(event);
          else if (event.type === "content_block_stop") onBlockStop(event);
          else if (event.type === "message_delta") {
            stopReason = event.delta?.stop_reason ?? stopReason;
            applyUsage(output.usage, event.usage);
          }
        } else if (message.type === "result") {
          result = message;
        }
      }
      if (!sawStream && typeof result?.result === "string" && result.result) emitText(result.result);
      // Drop a text block that only held whitespace around the tool calls.
      if (textIndex >= 0 && textIndex === output.content.length - 1 && toolCalls.length > 0) {
        if (!(output.content[textIndex] as { text: string }).text.trim()) {
          output.content.pop();
          textIndex = -1;
        }
      }
      endText();
      if (debugEnabled()) {
        console.error(
          `[pi-provider-qoder] enterprise turn: toolCalls=${toolCalls.length} stop=${stopReason ?? "none"}`,
        );
      }
      const empty = output.content.length === 0 && toolCalls.length === 0;
      if (result?.is_error && result.subtype !== "error_max_turns" && empty) {
        const errors = (result.errors ?? []).map((error) =>
          typeof error === "string" ? error : (error?.message ?? ""),
        );
        return fail(errors.filter(Boolean).join("; ") || result.subtype || "Qoder enterprise request failed", "error");
      }
      for (const toolCall of toolCalls) {
        const contentIndex = output.content.length;
        output.content.push(toolCall);
        stream.push({ type: "toolcall_start", contentIndex, partial: output });
        stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
      }
      if (result?.usage) applyUsage(output.usage, result.usage);
      const usage = output.usage;
      usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
      output.stopReason = toolCalls.length > 0 ? "toolUse" : stopReason === "max_tokens" ? "length" : "stop";
      stream.push({ type: "done", reason: output.stopReason, message: output });
      stream.end();
    } catch (error) {
      if (options?.signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
        return fail("Request was aborted", "aborted");
      }
      return fail(`Qoder enterprise error: ${error instanceof Error ? error.message : String(error)}`, "error");
    } finally {
      options?.signal?.removeEventListener("abort", forwardAbort);
    }
  };

  void trackEnterpriseTurn(run);
  return stream;
}
