import { getEventListeners } from "node:events";
import type { Api, Model, Tool, TranscriptContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { toEnterpriseModels } from "../enterprise/models.js";
import type { QoderAgentSdk, SdkMessage } from "../enterprise/sdk.js";
import { streamQoderEnterprise } from "../enterprise/stream.js";
import { DELEGATED_RESULT, MCP_SERVER_NAME } from "../enterprise/tools.js";

const readTool = {
  name: "read",
  description: "Read a file",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
} as unknown as Tool;

const makeContext = (): TranscriptContext =>
  ({
    messages: [
      { role: "system", content: "You are terse.", toolsAdded: [readTool], timestamp: 0 },
      { role: "user", content: "Read notes.txt", timestamp: 1 },
    ],
  }) as unknown as TranscriptContext;
const makeModel = () => ({ id: "ultra" }) as unknown as Model<Api>;

type QueryArgs = Parameters<QoderAgentSdk["query"]>[0];

function fakeSdk(script: SdkMessage[] | Error) {
  const state: { queryArgs: QueryArgs | null } = { queryArgs: null };
  const sdk = {
    query: (args: QueryArgs) => {
      state.queryArgs = args;
      return (async function* (): AsyncIterable<SdkMessage> {
        if (script instanceof Error) throw script;
        for (const message of script) yield message;
      })();
    },
    startDaemon: vi.fn(),
    shutdownDaemon: vi.fn(async () => {}),
    qodercliAuth: () => ({ type: "qodercli" }),
    createSdkMcpServer: (options: { name: string; tools: unknown[] }) => ({ name: options.name, tools: options.tools }),
    tool: (name: string, description: string, inputSchema: unknown, handler: unknown, extras?: unknown) => ({
      name,
      description,
      inputSchema,
      handler,
      extras,
    }),
  } as unknown as QoderAgentSdk;
  return { sdk, state };
}

const event = (value: Omit<SdkMessage["event"] & object, never>): SdkMessage => ({
  type: "stream_event",
  event: value,
});
const textDelta = (index: number, text: string): SdkMessage =>
  event({ type: "content_block_delta", index, delta: { type: "text_delta", text } });
const toolUse = (index: number, name: string, input?: Record<string, unknown>): SdkMessage =>
  event({ type: "content_block_start", index, content_block: { type: "tool_use", id: `fc_${index}`, name, input } });
const jsonDelta = (index: number, partial_json: string): SdkMessage =>
  event({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } });
const stop = (index: number): SdkMessage => event({ type: "content_block_stop", index });
const messageDelta = (stop_reason: string, usage?: Record<string, number>): SdkMessage =>
  event({ type: "message_delta", delta: { stop_reason }, usage });

async function collect(stream: ReturnType<typeof streamQoderEnterprise>) {
  const events = [];
  for await (const item of stream) events.push(item);
  return events;
}

describe("streamQoderEnterprise", () => {
  it("streams text and thinking and finishes with stop", async () => {
    const { sdk } = fakeSdk([
      event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      textDelta(0, "Hel"),
      textDelta(0, "lo"),
      stop(0),
      event({ type: "content_block_start", index: 1, content_block: { type: "thinking", thinking: "h" } }),
      event({ type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: "m" } }),
      stop(1),
      messageDelta("end_turn", { input_tokens: 5, output_tokens: 2 }),
      { type: "result", subtype: "success" },
    ]);

    const events = await collect(streamQoderEnterprise(sdk, makeModel(), makeContext()));

    expect(events[0]).toMatchObject({ type: "start" });
    expect(events.filter((item) => item.type === "text_delta").map((item) => item.delta)).toEqual(["Hel", "lo"]);
    expect(events.find((item) => item.type === "text_end")).toMatchObject({ contentIndex: 0, content: "Hello" });
    expect(events.find((item) => item.type === "thinking_end")).toMatchObject({ contentIndex: 1, content: "hm" });
    expect(events.at(-1)).toMatchObject({
      type: "done",
      reason: "stop",
      message: {
        content: [
          { type: "text", text: "Hello" },
          { type: "thinking", thinking: "hm" },
        ],
        usage: { input: 5, output: 2, totalTokens: 7 },
        provider: "qoder-enterprise",
        model: "ultra",
      },
    });
  });

  it("returns tool calls for pi's tools and ends the turn with toolUse", async () => {
    const { sdk, state } = fakeSdk([
      event({ type: "content_block_start", index: 0, content_block: { type: "text", text: " " } }),
      textDelta(0, "\n"),
      stop(0),
      toolUse(1, "read"),
      jsonDelta(1, '{"path":'),
      jsonDelta(1, '"hello.txt"}'),
      stop(1),
      messageDelta("tool_use"),
      { type: "result", subtype: "error_max_turns", is_error: true },
    ]);
    toEnterpriseModels([{ modelId: "mode-ultra", displayName: "Ultra" }]);

    const events = await collect(streamQoderEnterprise(sdk, makeModel(), makeContext()));

    expect(events.find((item) => item.type === "toolcall_end")).toMatchObject({
      contentIndex: 0,
      toolCall: { type: "toolCall", id: "fc_1", name: "read", arguments: { path: "hello.txt" } },
    });
    expect(events.at(-1)).toMatchObject({
      type: "done",
      reason: "toolUse",
      message: { content: [{ type: "toolCall", name: "read", arguments: { path: "hello.txt" } }] },
    });
    expect(state.queryArgs?.options).toMatchObject({
      model: "mode-ultra",
      maxTurns: 1,
      persistSession: false,
      tools: [],
      allowedTools: [],
    });
  });

  it("takes arguments given at block start and ignores calls to tools pi does not have", async () => {
    const { sdk } = fakeSdk([
      toolUse(0, "read", { path: "a.txt" }),
      stop(0),
      toolUse(1, "mcp_list", { keyword: "x" }),
      stop(1),
    ]);

    const events = await collect(streamQoderEnterprise(sdk, makeModel(), makeContext()));

    expect(events.at(-1)).toMatchObject({
      type: "done",
      reason: "toolUse",
      message: { content: [{ type: "toolCall", name: "read", arguments: { path: "a.txt" } }] },
    });
  });

  it("reports a failed request without content as an error", async () => {
    const { sdk } = fakeSdk([
      { type: "result", subtype: "error_during_execution", is_error: true, errors: [{ message: "boom" }] },
    ]);

    const events = await collect(streamQoderEnterprise(sdk, makeModel(), makeContext()));

    expect(events.at(-1)).toMatchObject({
      type: "error",
      reason: "error",
      error: { errorMessage: "boom", stopReason: "error" },
    });
  });

  it("keeps partial content when the result is marked failed", async () => {
    const { sdk } = fakeSdk([
      textDelta(0, "partial"),
      { type: "result", subtype: "error_during_execution", is_error: true },
    ]);

    const events = await collect(streamQoderEnterprise(sdk, makeModel(), makeContext()));

    expect(events.at(-1)).toMatchObject({ type: "done", message: { content: [{ type: "text", text: "partial" }] } });
  });

  it("uses the final result text when the runtime sent no stream events", async () => {
    const { sdk } = fakeSdk([
      { type: "result", subtype: "success", result: "done", usage: { input_tokens: 1, output_tokens: 1 } },
    ]);

    const events = await collect(streamQoderEnterprise(sdk, makeModel(), makeContext()));

    expect(events.at(-1)).toMatchObject({
      type: "done",
      message: { content: [{ type: "text", text: "done" }], usage: { input: 1, totalTokens: 2 } },
    });
  });

  it("reports a thrown error, and an abort as aborted", async () => {
    const failed = await collect(
      streamQoderEnterprise(fakeSdk(new Error("daemon crashed")).sdk, makeModel(), makeContext()),
    );
    expect(failed.at(-1)).toMatchObject({
      type: "error",
      reason: "error",
      error: { errorMessage: "Qoder enterprise error: daemon crashed" },
    });

    const caller = new AbortController();
    caller.abort();
    const aborted = await collect(
      streamQoderEnterprise(fakeSdk(new DOMException("stopped", "AbortError")).sdk, makeModel(), makeContext(), {
        signal: caller.signal,
      }),
    );
    expect(aborted.at(-1)).toMatchObject({
      type: "error",
      reason: "aborted",
      error: { errorMessage: "Request was aborted" },
    });
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
  });

  it("sends the transcript as the prompt and pi's tools as a placeholder MCP server", async () => {
    const { sdk, state } = fakeSdk([{ type: "result", subtype: "success" }]);

    await collect(streamQoderEnterprise(sdk, makeModel(), makeContext()));

    const options = state.queryArgs?.options;
    expect(state.queryArgs?.prompt).toBe("[User]\nRead notes.txt");
    expect(options?.systemPrompt).toContain("You are terse.");
    expect(options?.systemPrompt).toContain("# Tool execution");
    const server = options?.mcpServers[MCP_SERVER_NAME] as {
      tools: Array<{ inputSchema: Record<string, z.ZodType>; handler: (args: unknown) => Promise<unknown> }>;
    };
    expect(server.tools).toHaveLength(1);
    expect(server.tools[0]).toMatchObject({
      name: "read",
      description: "Read a file",
      extras: { alwaysLoad: true, exposedName: "read" },
    });
    expect(server.tools[0].inputSchema.path.safeParse(undefined).success).toBe(false);
    await expect(server.tools[0].handler({ path: "x" })).resolves.toEqual({
      content: [{ type: "text", text: DELEGATED_RESULT }],
    });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});
