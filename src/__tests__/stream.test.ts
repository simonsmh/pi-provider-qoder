import { getEventListeners } from "node:events";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Context,
  Model,
  ToolCall,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import * as PiAi from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getCachedCredentials, resolveQoderIdentity, saveCredentialsToAuthFile } from "../auth/oauth.js";
import { clearQoderModelsMemCache } from "../catalog.js";
import type { QoderUsage } from "../credits.js";
import { resolveRequestContext, streamQoder } from "../protocol/stream.js";
import { clearTelemetrySessionCache } from "../protocol/telemetry.js";
import { loadLiveFixture } from "./live-fixture.js";

// Pin the identity so the mocked fetch below only ever serves the chat request.
// Without a resolved identity, streamQoder fetches /userinfo first and consumes
// the mock response, leaving the chat read to fail on a locked stream.
vi.mock("../auth/oauth.js", () => ({
  resolveQoderIdentity: vi.fn().mockResolvedValue({
    access: "fake",
    userID: "test-user",
    email: "test@example.com",
    name: "Test User",
    machineID: "test-machine",
    refresh: "",
    expires: 0,
  }),
  getCachedCredentials: vi.fn().mockReturnValue(null),
  saveCredentialsToAuthFile: vi.fn(),
}));

/**
 * Build a single SSE `data:` line carrying a Qoder envelope:
 *   { headers, body: <JSON string>, statusCodeValue, statusCode }
 * The server wraps the OpenAI-style chunk inside `body` as a JSON string.
 */
function sseEnvelope(body: object, statusCodeValue = 200, statusCode = "OK"): string {
  return (
    "data:" +
    JSON.stringify({
      headers: { "Content-Type": ["application/json"] },
      body: JSON.stringify(body),
      statusCodeValue,
      statusCode,
    }) +
    "\n\n"
  );
}

const DONE_SSE =
  "data:" +
  JSON.stringify({
    headers: { "Content-Type": ["application/json"] },
    body: "[DONE]",
    statusCodeValue: 200,
    statusCode: "OK",
  }) +
  "\n\n";

/**
 * A well-formed envelope whose inner chunk is cut short — what a proxy or the
 * gateway leaves behind when it truncates one upstream payload.
 */
function sseTruncatedPayload(body: object): string {
  const envelope = JSON.parse(sseEnvelope(body).slice("data:".length).trim()) as {
    headers: unknown;
    body: string;
    statusCodeValue: number;
    statusCode: string;
  };
  return (
    "data:" +
    JSON.stringify({ ...envelope, body: envelope.body.slice(0, Math.max(1, envelope.body.length - 12)) }) +
    "\n\n"
  );
}

function chunk(delta: object, extra: object = {}): object {
  return {
    choices: [{ delta, index: 0 }],
    created: 1,
    id: "test-id",
    model: "auto",
    object: "chat.completion.chunk",
    ...extra,
  };
}

function finishChunk(finish_reason: string, extra: object = {}): object {
  return {
    choices: [{ finish_reason, index: 0 }],
    created: 1,
    id: "test-id",
    model: "auto",
    object: "chat.completion.chunk",
    usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
    ...extra,
  };
}

const SUCCESS_SSE = loadLiveFixture("global").interactions.chat.response.body as string;

const BLOCKED_SSE = sseEnvelope(
  { code: "provider_error", message: "Session blocked", request_id: "r", type: "provider_error" },
  406,
  "Not Acceptable",
);

function mockFetch(body: string): typeof fetch {
  const response = new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
  return vi.fn(async () => response) as unknown as typeof fetch;
}

function makeModel(provider = "qoder", id = "Ultimate"): Model<Api> {
  return { id, api: "qoder-api" as Api, provider } as Model<Api>;
}

function makeContext(): Context {
  return {
    systemPrompt: "test",
    messages: [{ role: "user", content: "hi" }],
    tools: [],
  } as unknown as Context;
}

/**
 * Build the TranscriptContext pi-ai >=0.86 actually hands providers: the system
 * prompt and tool declarations are folded into a leading system message by
 * normalizeContext(), and there are NO top-level `systemPrompt` / `tools`
 * fields. This is the shape that regressed tool binding in 0.4.5.
 */
function makeTranscriptContext(): TranscriptContext {
  return PiAi.normalizeContext({
    systemPrompt: "you are helpful",
    messages: [{ role: "user", content: "hi" }],
    tools: [
      {
        name: "read",
        description: "read a file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
    ],
  } as unknown as Context);
}

/** Reverse the Qoder body encoding and parse the request JSON. */
interface DecodedQoderBody {
  tools: Array<{ type: string; function: { name: string; description?: string; parameters?: unknown } }>;
  messages: Array<{ role: string; content?: unknown }>;
  [key: string]: unknown;
}

function decodeQoderBody(init: RequestInit | undefined): DecodedQoderBody {
  const custom = "_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!";
  const standard = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const encoded = Buffer.from(init?.body as Uint8Array).toString("utf8");
  const rearranged = [...encoded]
    .map((character) => (character === "$" ? "=" : standard[custom.indexOf(character)] || character))
    .join("");
  const third = Math.floor(rearranged.length / 3);
  const base64 =
    rearranged.slice(rearranged.length - third) +
    rearranged.slice(third, rearranged.length - third) +
    rearranged.slice(0, third);
  return JSON.parse(Buffer.from(base64, "base64").toString("utf8")) as DecodedQoderBody;
}

async function consume(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
  const events: AssistantMessageEvent[] = [];
  for await (const ev of stream) {
    events.push(ev);
    if (ev.type === "done" || ev.type === "error") break;
  }
  return events;
}

describe("streamQoder", () => {
  const originalFetch = globalThis.fetch;
  const originalCnPat = process.env.QODERCN_PERSONAL_ACCESS_TOKEN;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalCnPat === undefined) delete process.env.QODERCN_PERSONAL_ACCESS_TOKEN;
    else process.env.QODERCN_PERSONAL_ACCESS_TOKEN = originalCnPat;
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("replays a recorded-format SSE fixture into text + stop", async () => {
    globalThis.fetch = mockFetch(SUCCESS_SSE);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    expect(done, "expected a done event").toBeDefined();
    const msg = (done as { message: AssistantMessage }).message;
    expect(msg.stopReason).toBe("stop");
    const text = msg.content.find((c) => c.type === "text");
    expect(text && "text" in text ? text.text : "").toBe("OK");
  });

  it("reports an explicit error event without reflecting its payload", async () => {
    const secret = "synthetic-private-event-data";
    globalThis.fetch = mockFetch(`event: error\ndata: {"message":"${secret}"}\n\n`);
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    expect(events.at(-1)).toMatchObject({ type: "error", error: { errorMessage: /upstream error event/i } });
    expect(JSON.stringify(events.at(-1))).not.toContain(secret);
  });

  it("cancels an idle reader and removes abort listeners even if cancellation never settles", async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const body = new ReadableStream<Uint8Array>({ cancel });
    globalThis.fetch = vi.fn(async () => new Response(body));
    const pending = consume(
      streamQoder(makeModel(), makeContext(), { apiKey: "fake", signal: caller.signal, timeoutMs: 50 }),
    );
    await vi.advanceTimersByTimeAsync(50);
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    expect((await pending).at(-1)).toMatchObject({ type: "error", error: { errorMessage: /timed out/i } });
  });

  it("cancels a pending reader immediately on caller abort and discards the abort reason", async () => {
    const caller = new AbortController();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sseEnvelope(chunk({ content: "first" }))));
      },
      cancel,
    });
    globalThis.fetch = vi.fn(async () => new Response(body));
    const events = [];
    for await (const event of streamQoder(makeModel(), makeContext(), { apiKey: "fake", signal: caller.signal })) {
      events.push(event);
      if (event.type === "text_delta") caller.abort(new Error("synthetic-private-abort-data"));
    }
    expect(events.at(-1)).toMatchObject({ type: "error", reason: "aborted", error: { errorMessage: "Aborted" } });
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
  });

  it("bounds a cold identity lookup before any chat request is sent", async () => {
    vi.useFakeTimers();
    vi.mocked(resolveQoderIdentity).mockImplementationOnce(
      (_token, _provider, _mode, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    globalThis.fetch = vi.fn();
    const pending = consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake", timeoutMs: 50 }));
    await vi.advanceTimersByTimeAsync(50);
    expect((await pending).at(-1)).toMatchObject({ type: "error", error: { errorMessage: /timed out.*identity/i } });
    expect(globalThis.fetch).toHaveBeenCalledTimes(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps raw upstream diagnostics out of HTTP errors and SSE debug logs", async () => {
    vi.stubEnv("QODER_DEBUG", "1");
    const secret = "synthetic-private-key";
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    globalThis.fetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(`Authorization: Bearer ${secret}`, { status: 400, statusText: secret }))
      .mockResolvedValueOnce(
        new Response(
          `data: {"body":"Authorization: Bearer ${secret}"}\n\nevent: error\ndata: {"message":"${secret}"}\n\n`,
        ),
      );
    const http = await consume(streamQoder(makeModel(), makeContext(), { apiKey: secret }));
    const sse = await consume(streamQoder(makeModel(), makeContext(), { apiKey: secret }));
    expect(http.at(-1)).toMatchObject({ type: "error", error: { errorMessage: /400/ } });
    expect(sse.at(-1)).toMatchObject({ type: "error", error: { errorMessage: /upstream error event/i } });
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify([http.at(-1), sse.at(-1), log.mock.calls])).not.toMatch(
      /synthetic-private-key|Authorization/,
    );
  });

  it("renews once and retries after a 105 Login expired rejection", async () => {
    vi.mocked(getCachedCredentials).mockReturnValueOnce({
      access: "jt-old",
      refresh: "jrt-old",
      expires: Date.now() + 3600000,
      userID: "test-user",
      email: "test@example.com",
      name: "Test User",
      machineID: "test-machine",
    } as never);
    let chatCalls = 0;
    globalThis.fetch = vi.fn(async (url: unknown) => {
      const u = String(url);
      if (u.includes("/api/v1/jobToken/refresh")) {
        return new Response(JSON.stringify({ token: "jt-new", refresh_token: "jrt-new", expires_in: 86400000 }), {
          status: 200,
        });
      }
      chatCalls++;
      if (chatCalls === 1) {
        return new Response('{"code":"105","message":"Login expired"}', { status: 403 });
      }
      return new Response(SUCCESS_SSE, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;

    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "jt-old" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    expect(done, "expected a done event after the renewal").toBeDefined();
    const msg = (done as { message: AssistantMessage }).message;
    expect(msg.stopReason).toBe("stop");
    expect(chatCalls).toBe(2);
    expect(saveCredentialsToAuthFile).toHaveBeenCalledWith("qoder", expect.objectContaining({ access: "jt-new" }));
  });

  it("mirrors the official CLI's business block, ids, context length and chat headers", async () => {
    globalThis.fetch = mockFetch(SUCCESS_SSE);
    await consume(streamQoder(makeModel("qoder", "Ultimate"), makeContext(), { apiKey: "fake" }));

    const init = vi.mocked(globalThis.fetch).mock.calls[0][1];
    const headers = init?.headers as Record<string, string>;
    // Static client-identity headers the CLI sends on agent-chat calls.
    expect(headers).toEqual(
      expect.objectContaining({
        "Cosy-Scene": "assistant",
        "Cosy-Business-Product": "cli",
        "Cosy-Business-Type": "agent",
        "Login-Version": "v2",
      }),
    );
    // The chat POST does not carry the queue poll's per-request ids.
    expect(headers["X-Request-ID"]).toBeUndefined();
    expect(headers["X-Session-ID"]).toBeUndefined();

    const body = decodeQoderBody(init);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    expect(body.request_id as string).toMatch(uuid);
    expect(body.chat_record_id as string).toMatch(uuid);
    expect(body.request_set_id as string).toMatch(uuid);
    // session_id keeps its stable hash prefix (prompt-cache affinity across
    // turns in one agent session) in front of a fresh UUID; the CLI, with no
    // cross-turn session, sends a bare UUID instead.
    expect(body.session_id as string).toMatch(/^[0-9a-f]{16}-[0-9a-f-]{36}$/);
    const business = body.business as Record<string, unknown>;
    expect(business.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(business.id).toBe(body.request_set_id);
    expect(business.model_key).toBe("ultimate");
    const parameters = body.parameters as Record<string, unknown>;
    expect(parameters.context_length).toBe(1000000);
  });

  it("reports session start and attempt finish like the official CLI", async () => {
    // Telemetry is off by default in this suite (see setup.ts); opt in here.
    delete process.env.QODER_DISABLE_TELEMETRY;
    clearTelemetrySessionCache();
    try {
      globalThis.fetch = mockFetch(SUCCESS_SSE);
      await consume(streamQoder(makeModel("qoder", "Ultimate"), makeContext(), { apiKey: "fake" }));
      // The telemetry calls are fire-and-forget; let them land.
      await new Promise((resolve) => setTimeout(resolve, 10));

      const urls = vi.mocked(globalThis.fetch).mock.calls.map((call) => call[0] as string);
      expect(urls.some((url) => url.endsWith("sash/api/v1/metrics/events"))).toBe(true);
      expect(urls.some((url) => url.endsWith("service/ask/finish"))).toBe(true);
      expect(urls.some((url) => url.endsWith("service/business/finish"))).toBe(true);
    } finally {
      process.env.QODER_DISABLE_TELEMETRY = "1";
      clearTelemetrySessionCache();
    }
  });

  it("sends the internal upstream key for a friendly model id", async () => {
    globalThis.fetch = mockFetch(SUCCESS_SSE);
    await consume(streamQoder(makeModel("qoder", "Ultimate"), makeContext(), { apiKey: "fake" }));

    const init = vi.mocked(globalThis.fetch).mock.calls[0][1];
    expect(init?.headers).toEqual(expect.objectContaining({ "X-Model-Key": "ultimate" }));

    const custom = "_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!";
    const standard = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const encoded = Buffer.from(init?.body as Uint8Array).toString("utf8");
    const rearranged = [...encoded]
      .map((character) => (character === "$" ? "=" : standard[custom.indexOf(character)] || character))
      .join("");
    const third = Math.floor(rearranged.length / 3);
    const base64 =
      rearranged.slice(rearranged.length - third) +
      rearranged.slice(third, rearranged.length - third) +
      rearranged.slice(0, third);
    const body = JSON.parse(Buffer.from(base64, "base64").toString("utf8")) as {
      chat_context: { extra: { modelConfig: { key: string } } };
      model_config: { key: string };
    };
    expect(body.chat_context.extra.modelConfig.key).toBe("ultimate");
    expect(body.model_config.key).toBe("ultimate");
  });

  it("sends full disable signals when thinking is off", async () => {
    globalThis.fetch = mockFetch(SUCCESS_SSE);
    const offOptions = { apiKey: "fake", reasoning: "off" } as unknown as Parameters<typeof streamQoder>[2];
    await consume(streamQoder(makeModel("qoder", "Ultimate"), makeContext(), offOptions));

    const body = decodeQoderBody(vi.mocked(globalThis.fetch).mock.calls[0][1]);
    const parameters = body.parameters as Record<string, unknown>;
    expect(parameters.enable_thinking).toBe(false);
    expect(parameters.reasoning_effort).toBe("none");
    expect(body.model_config).toMatchObject({ is_reasoning: false });
    expect(body.chat_context).toMatchObject({ extra: { modelConfig: { is_reasoning: false } } });
  });

  it("honors the host's disableReasoning flag as off", async () => {
    globalThis.fetch = mockFetch(SUCCESS_SSE);
    const offOptions = { apiKey: "fake", disableReasoning: true } as unknown as Parameters<typeof streamQoder>[2];
    await consume(streamQoder(makeModel("qoder", "Ultimate"), makeContext(), offOptions));

    const body = decodeQoderBody(vi.mocked(globalThis.fetch).mock.calls[0][1]);
    const parameters = body.parameters as Record<string, unknown>;
    expect(parameters.enable_thinking).toBe(false);
    expect(parameters.reasoning_effort).toBe("none");
    expect(body.model_config).toMatchObject({ is_reasoning: false });
  });

  it("disables thinking when reasoning is omitted (pi's off signal", async () => {
    globalThis.fetch = mockFetch(SUCCESS_SSE);
    await consume(streamQoder(makeModel("qoder", "Ultimate"), makeContext(), { apiKey: "fake" }));

    const body = decodeQoderBody(vi.mocked(globalThis.fetch).mock.calls[0][1]);
    const parameters = body.parameters as Record<string, unknown>;
    expect(parameters.enable_thinking).toBe(false);
    expect(parameters.reasoning_effort).toBe("none");
    expect(body.model_config).toMatchObject({ is_reasoning: false });
    expect(body.chat_context).toMatchObject({ extra: { modelConfig: { is_reasoning: false } } });
  });

  function seedModelCache(configs: Record<string, unknown>): string {
    const path = join(process.env.HOME as string, ".pi", "agent", "qoder-models-cache.json");
    writeFileSync(path, JSON.stringify({ models: [], configs, updatedAt: Date.now() }));
    clearQoderModelsMemCache();
    return path;
  }

  function unseedModelCache(path: string): void {
    rmSync(path, { force: true });
    clearQoderModelsMemCache();
  }

  it("sends reasoning_effort none when the catalog advertises a disabled branch", async () => {
    const path = seedModelCache({
      Ultimate: {
        key: "ultimate",
        display_name: "Ultimate",
        is_reasoning: true,
        thinking_config: { disabled: { description: "Disable thinking" }, enabled: { efforts: { high: {} } } },
      },
    });
    try {
      globalThis.fetch = mockFetch(SUCCESS_SSE);
      const offOptions = { apiKey: "fake", reasoning: "off" } as unknown as Parameters<typeof streamQoder>[2];
      await consume(streamQoder(makeModel("qoder", "Ultimate"), makeContext(), offOptions));

      const body = decodeQoderBody(vi.mocked(globalThis.fetch).mock.calls[0][1]);
      const parameters = body.parameters as Record<string, unknown>;
      expect(parameters.enable_thinking).toBe(false);
      expect(parameters.reasoning_effort).toBe("none");
      expect(body.model_config).toMatchObject({ is_reasoning: false });
    } finally {
      unseedModelCache(path);
    }
  });

  it("omits reasoning_effort none when the catalog shows no disabled branch", async () => {
    const path = seedModelCache({
      Sonus: {
        key: "smodel",
        display_name: "Sonus",
        is_reasoning: true,
        thinking_config: { enabled: { efforts: { high: {} } } },
      },
    });
    try {
      globalThis.fetch = mockFetch(SUCCESS_SSE);
      const offOptions = { apiKey: "fake", reasoning: "off" } as unknown as Parameters<typeof streamQoder>[2];
      await consume(streamQoder(makeModel("qoder", "Sonus"), makeContext(), offOptions));

      const body = decodeQoderBody(vi.mocked(globalThis.fetch).mock.calls[0][1]);
      const parameters = body.parameters as Record<string, unknown>;
      // Upstreams without a disabled branch (e.g. Sonus) reject
      // reasoning_effort "none" with a 400; the effort signal must be omitted
      // while the other disable signals still go out.
      expect(parameters.enable_thinking).toBe(false);
      expect(parameters.reasoning_effort).toBeUndefined();
      expect(body.model_config).toMatchObject({ is_reasoning: false });
      expect(body.chat_context).toMatchObject({ extra: { modelConfig: { is_reasoning: false } } });
    } finally {
      unseedModelCache(path);
    }
  });

  it("binds tools delivered via the transcript system message (pi-ai >=0.86)", async () => {
    globalThis.fetch = mockFetch(SUCCESS_SSE);
    await consume(streamQoder(makeModel(), makeTranscriptContext(), { apiKey: "fake" }));

    const init = vi.mocked(globalThis.fetch).mock.calls[0][1];
    const body = decodeQoderBody(init);

    // The tool declared on the transcript's leading system message must reach
    // the request as a structured OpenAI function — not be dropped to `[]`,
    // which is what made the model free-form ChatML tool calls as plain text.
    expect(Array.isArray(body.tools)).toBe(true);
    expect(body.tools).toHaveLength(1);
    expect(body.tools[0]).toMatchObject({
      type: "function",
      function: { name: "read", description: "read a file" },
    });

    // The system prompt is recovered from the transcript and re-injected as a
    // leading role:system message (Qoder ignores the top-level `system` field).
    expect(body.messages[0]).toMatchObject({ role: "system", content: "you are helpful" });
    expect(body.messages.some((m: { role: string }) => m.role === "user")).toBe(true);
  });

  it("binds chat hosts to provider ids even when only a CN PAT is set", async () => {
    process.env.QODERCN_PERSONAL_ACCESS_TOKEN = "pt-cn-only";

    globalThis.fetch = mockFetch(SUCCESS_SSE);
    await consume(streamQoder(makeModel("qoder"), makeContext(), { apiKey: "fake" }));
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringMatching(/^https:\/\/api3\.qoder\.sh\//),
      expect.any(Object),
    );

    globalThis.fetch = mockFetch(SUCCESS_SSE);
    await consume(streamQoder(makeModel("qoder-cn", "Qwen3.7-Plus"), makeContext(), { apiKey: "fake" }));
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringMatching(/^https:\/\/gateway\.qoder\.com\.cn\//),
      expect.any(Object),
    );
  });

  it("surfaces an upstream 406 'Session blocked' as an error event, not a silent stop", async () => {
    globalThis.fetch = mockFetch(BLOCKED_SSE);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const err = events.find((e) => e.type === "error");
    expect(err, "expected an error event").toBeDefined();
    const msg = (err as { error: AssistantMessage }).error;
    expect(msg.stopReason).toBe("error");
    expect(msg.errorMessage).toMatch(/Session blocked/);
    expect(msg.errorMessage).toMatch(/406/);
    // Must NOT emit a silent done/stop.
    expect(events.find((e) => e.type === "done")).toBeUndefined();
  });

  it("preserves finish_reason=length instead of overwriting to stop", async () => {
    const sse =
      sseEnvelope(chunk({ content: "partial", role: "assistant" })) + sseEnvelope(finishChunk("length")) + DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    expect(msg.stopReason).toBe("length");
  });

  it("captures usage, responseId and responseModel from the finish chunk", async () => {
    const sse =
      sseEnvelope(chunk({ content: "OK", role: "assistant" })) +
      sseEnvelope(
        finishChunk("stop", {
          id: "chatcmpl-abc123",
          model: "qmodel_latest",
          usage: {
            credits: 0.000613272,
            original_credits: 0.001226544,
            billable: true,
            prompt_tokens: 42,
            completion_tokens: 7,
            total_tokens: 49,
            completion_tokens_details: { reasoning_tokens: 3 },
            // prompt_tokens (42) INCLUDES cached_tokens (5) per OpenAI
            // semantics; pi-core expects `input` to exclude them
            // (promptTokens = input + cacheRead + cacheWrite), so input =
            // 42 - 5 - 10 = 27. cacheable_tokens is a capacity metric, not a
            // write count, and must not be mapped to cacheWrite.
            prompt_tokens_details: { cacheable_tokens: 99, cache_write_tokens: 10, cached_tokens: 5 },
          },
        }),
      ) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    expect(msg.responseId).toBe("chatcmpl-abc123");
    expect(msg.responseModel).toBe("qmodel_latest");
    expect(msg.usage.input).toBe(27);
    expect(msg.usage.output).toBe(7);
    expect(msg.usage.totalTokens).toBe(49);
    expect(msg.usage.cacheRead).toBe(5);
    expect(msg.usage.cacheWrite).toBe(10);
    const creditUsage = msg.usage as QoderUsage;
    expect(creditUsage.credits).toBe(0.000613272);
    expect(creditUsage.original_credits).toBe(0.001226544);
    expect(creditUsage.billable).toBe(true);
    expect(creditUsage.charged_credits).toBe(0.000613272);
    expect(msg.usage.cost.total).toBe(0);
  });

  it("emits a done event with reason=length when finish_reason is length", async () => {
    const sse =
      sseEnvelope(chunk({ content: "partial", role: "assistant" })) + sseEnvelope(finishChunk("length")) + DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    expect(done, "expected a done event").toBeDefined();
    expect((done as { reason: string }).reason).toBe("length");
  });

  it("reports a tool_use stop reason when the stream emits tool calls", async () => {
    const sse =
      sseEnvelope(
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "call_1",
              function: { name: "bash", arguments: '{"command":"ls"}' },
            },
          ],
        }),
      ) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    expect(msg.stopReason).toBe("toolUse");
    const toolCall = msg.content.find((c) => c.type === "toolCall");
    expect(toolCall).toBeDefined();
  });

  it("reports a lost upstream payload as a retryable turn, not a bad tool call", async () => {
    // The closing argument fragment never arrives: the accumulated text stays
    // invalid JSON. The turn must surface as a transient stream failure with no
    // half-built tool call, so the host can replay it.
    const sse =
      sseEnvelope(
        chunk({
          tool_calls: [{ index: 0, id: "call_1", function: { name: "bash", arguments: '{"command":"echo hello ' } }],
        }),
      ) +
      sseTruncatedPayload(chunk({ tool_calls: [{ index: 0, function: { arguments: 'world","i":"run"}' } }] })) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const err = events.find((e) => e.type === "error");
    expect(err, "expected an error event").toBeDefined();
    const msg = (err as { error: AssistantMessage }).error;
    // pi-ai vetoes retries on "invalid" wording and retries on "server error".
    expect(msg.errorMessage).toMatch(/server error/i);
    expect(msg.errorMessage).not.toMatch(/invalid/i);
    // Assert against the real classifier, not just the wording: the host
    // replays the turn only when pi-ai classifies the message retryable.
    expect(PiAi.isRetryableAssistantError(msg)).toBe(true);
    expect(msg.content.find((c) => c.type === "toolCall")).toBeUndefined();
    expect(events.find((e) => e.type === "done")).toBeUndefined();
  });

  it("keeps a 403-character lost payload retryable, with no bare 403 in the message", async () => {
    // Codex review on PR #52: if the accumulated argument length happens to
    // be 403, a classified message carrying that count lets a host that
    // vetoes bare 403 as an auth failure turn this retryable failure into a
    // non-retryable one. The terminal message must therefore carry no
    // status-code-like token at all.
    const argument = '{"command":"echo hello '.padEnd(403, " ");
    expect(argument.length).toBe(403);
    const sse =
      sseEnvelope(
        chunk({
          tool_calls: [{ index: 0, id: "call_1", function: { name: "bash", arguments: argument } }],
        }),
      ) +
      sseTruncatedPayload(chunk({ tool_calls: [{ index: 0, function: { arguments: 'world","i":"run"}' } }] })) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const err = events.find((e) => e.type === "error");
    expect(err, "expected an error event").toBeDefined();
    const msg = (err as { error: AssistantMessage }).error;
    expect(msg.errorMessage).toMatch(/server error/i);
    expect(msg.errorMessage).not.toMatch(/\b403\b/);
    expect(PiAi.isRetryableAssistantError(msg)).toBe(true);
    expect(msg.content.find((c) => c.type === "toolCall")).toBeUndefined();
    expect(events.find((e) => e.type === "done")).toBeUndefined();
  });

  it("does not invalidate queued tool-call partials when reporting a lost payload", async () => {
    // Codex review on PR #52: withdrawing the provisional blocks by splicing
    // output.content would break toolcall_start/delta events already queued
    // with partial: output, since those events index into that same object.
    // The terminal error must therefore be a separate, tool-call-free
    // message, leaving the queued partials intact.
    const sse =
      sseEnvelope(
        chunk({
          tool_calls: [{ index: 0, id: "call_1", function: { name: "bash", arguments: '{"command":"echo hello ' } }],
        }),
      ) +
      sseTruncatedPayload(chunk({ tool_calls: [{ index: 0, function: { arguments: 'world","i":"run"}' } }] })) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const start = events.find((e) => e.type === "toolcall_start") as unknown as {
      contentIndex: number;
      partial: AssistantMessage;
    };
    expect(start, "expected a toolcall_start event").toBeDefined();
    const queued = start.partial.content[start.contentIndex];
    expect(queued?.type).toBe("toolCall");
    expect((queued as ToolCall).id).toBe("call_1");

    const err = events.find((e) => e.type === "error") as { error: AssistantMessage };
    expect(err.error).not.toBe(start.partial);
    expect(err.error.content.find((c) => c.type === "toolCall")).toBeUndefined();
    expect(err.error.errorMessage).toMatch(/server error/i);
  });

  it("keeps the lost payload retryable after the turn already streamed text", async () => {
    // 2026-11-05 incident: the turn had already emitted visible text before the
    // argument stream was cut, and the old visible-output gate downgraded the
    // failure to the non-retryable "Invalid or incomplete tool-call JSON", so
    // nothing replayed it. A lost payload is a transport failure regardless of
    // what text preceded it; a host replaying the turn drops the failed
    // assistant message from the context it re-sends.
    const sse =
      sseEnvelope(chunk({ content: "派两个子代理并行。", role: "assistant" })) +
      sseEnvelope(
        chunk({
          tool_calls: [{ index: 0, id: "call_1", function: { name: "bash", arguments: '{"command":"echo hello ' } }],
        }),
      ) +
      sseTruncatedPayload(chunk({ tool_calls: [{ index: 0, function: { arguments: 'world","i":"run"}' } }] })) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const err = events.find((e) => e.type === "error") as { error: AssistantMessage };
    expect(err, "expected an error event").toBeDefined();
    expect(err.error.stopReason).toBe("error");
    expect(err.error.errorMessage).toMatch(/server error/i);
    expect(PiAi.isRetryableAssistantError(err.error)).toBe(true);
    expect(err.error.content.find((c) => c.type === "toolCall")).toBeUndefined();
    expect(err.error.content.find((c) => c.type === "text")).toBeDefined();
  });

  it("reports a lost payload as the retryable transport error when the tool-call identity never arrived", async () => {
    // Same lost-payload turn, different way of giving up on the call: the
    // identity check fails before the arguments are even parsed. Both sites must
    // classify the turn the same way, so a dropped payload cannot end it as a
    // non-retryable argument error.
    const sse =
      sseEnvelope(chunk({ tool_calls: [{ index: 0, function: { arguments: '{"command":"echo hello ' } }] })) +
      sseTruncatedPayload(chunk({ tool_calls: [{ index: 0, function: { arguments: 'world"}' } }] })) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const err = events.find((e) => e.type === "error") as { error: AssistantMessage };
    expect(err, "expected an error event").toBeDefined();
    expect(err.error.errorMessage).toMatch(/server error/i);
    expect(PiAi.isRetryableAssistantError(err.error)).toBe(true);
    expect(err.error.content.find((c) => c.type === "toolCall")).toBeUndefined();
    expect(events.find((e) => e.type === "done")).toBeUndefined();
  });

  it("reports a lost payload as the retryable transport error when junk arrives after the argument object closed", async () => {
    // Same lost-payload turn, third way of giving up on the call: the
    // argument object already closed, so a later fragment is trailing junk
    // and appendToolArguments rejects it mid-stream. It must classify the
    // same way as the final validation loop.
    const sse =
      sseEnvelope(
        chunk({
          tool_calls: [{ index: 0, id: "call_1", function: { name: "read", arguments: '{"command":"echo hi"}' } }],
        }),
      ) +
      sseTruncatedPayload(chunk({ tool_calls: [{ index: 0, function: { arguments: 'world"}' } }] })) +
      sseEnvelope(chunk({ tool_calls: [{ index: 0, function: { arguments: "xyz" } }] })) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const err = events.find((e) => e.type === "error") as { error: AssistantMessage };
    expect(err, "expected an error event").toBeDefined();
    expect(err.error.errorMessage).toMatch(/server error/i);
    expect(PiAi.isRetryableAssistantError(err.error)).toBe(true);
    expect(err.error.content.find((c) => c.type === "toolCall")).toBeUndefined();
    expect(events.find((e) => e.type === "done")).toBeUndefined();
  });

  it("reports a lost payload as the retryable transport error when a new call retires an unparseable one mid-stream", async () => {
    // Same lost-payload turn, fourth way of giving up on the call: the first
    // call's arguments closed structurally but never parse, and a second call
    // arriving on the same index retires it mid-stream, so parseToolArguments
    // rejects it before the finish chunk. It must classify the same way.
    const sse =
      sseEnvelope(
        chunk({ tool_calls: [{ index: 0, id: "call_1", function: { name: "read", arguments: '{"a":}' } }] }),
      ) +
      sseTruncatedPayload(chunk({ tool_calls: [{ index: 0, function: { arguments: 'world"}' } }] })) +
      sseEnvelope(chunk({ tool_calls: [{ index: 0, id: "call_2", function: { name: "read", arguments: "" } }] })) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const err = events.find((e) => e.type === "error") as { error: AssistantMessage };
    expect(err, "expected an error event").toBeDefined();
    expect(err.error.errorMessage).toMatch(/server error/i);
    expect(PiAi.isRetryableAssistantError(err.error)).toBe(true);
    expect(err.error.content.find((c) => c.type === "toolCall")).toBeUndefined();
    expect(events.find((e) => e.type === "done")).toBeUndefined();
  });

  it("reports aborted, not a retryable server error, when cancelled during cleanup after a lost payload", async () => {
    // Codex review on PR #52: if the caller aborts while reader.cancel()
    // cleanup runs after a dropped payload, the direct terminal path must
    // not hardcode a retry-classified server error — cancellation keeps
    // its `aborted` classification via the outer catch. Reproduce that
    // timing deterministically: the fake reader aborts the controller from
    // cancel(), exactly when the real cleanup would run.
    const controller = new AbortController();
    const sse =
      sseEnvelope(
        chunk({
          tool_calls: [{ index: 0, id: "call_1", function: { name: "bash", arguments: '{"command":"echo hello ' } }],
        }),
      ) +
      sseTruncatedPayload(chunk({ tool_calls: [{ index: 0, function: { arguments: 'world","i":"run"}' } }] })) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    const encoder = new TextEncoder();
    const encoded = encoder.encode(sse);
    let delivered = false;
    const fakeReader = {
      read: async () => {
        if (!delivered) {
          delivered = true;
          return { done: false, value: encoded };
        }
        return { done: true, value: undefined };
      },
      cancel: async () => {
        controller.abort();
      },
      releaseLock: () => {},
    };
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      body: { getReader: () => fakeReader },
    })) as unknown as typeof fetch;
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake", signal: controller.signal });
    const events = await consume(stream);

    const err = events.find((e) => e.type === "error") as { error: AssistantMessage; reason: string };
    expect(err, "expected an error event").toBeDefined();
    expect(err.error.stopReason).toBe("aborted");
    expect(err.reason).toBe("aborted");
    expect(PiAi.isRetryableAssistantError(err.error)).toBe(false);
    expect(events.find((e) => e.type === "done")).toBeUndefined();
  });

  it("keeps the plain argument error when no payload was lost", async () => {
    const sse =
      sseEnvelope(
        chunk({
          tool_calls: [{ index: 0, id: "call_1", function: { name: "bash", arguments: '{"command":' } }],
        }),
      ) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const err = events.find((e) => e.type === "error");
    const msg = (err as { error: AssistantMessage }).error;
    expect(msg.errorMessage).toMatch(/Invalid or incomplete tool-call JSON/);
  });

  it("assembles reasoning chunks before the final answer", async () => {
    const sse =
      sseEnvelope(chunk({ reasoning_content: "check " })) +
      sseEnvelope(chunk({ reasoning_content: "twice" })) +
      sseEnvelope(chunk({ content: "done" })) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake", reasoning: "high" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };

    expect(done.message.content).toEqual([
      { type: "thinking", thinking: "check twice" },
      { type: "text", text: "done" },
    ]);
    expect(events.map((event) => event.type)).toContain("thinking_delta");
  });

  it("reports a degenerate turn instead of a silent stop", async () => {
    // The gateway failed to parse the model's tool call and leaked its DSML
    // markup into reasoning_content: the turn carries no text and no tool call,
    // and finish_reason is still "stop". Reading that as a finished task ended
    // the agent turn with nothing to show and nothing to retry.
    const sse =
      sseEnvelope(chunk({ reasoning_content: "Let me look.</invoke>\n</invoke>\n</invoke>" })) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake", reasoning: "high" }));

    const error = events.find((event) => event.type === "error") as { error: AssistantMessage };
    expect(error, "expected an error event").toBeDefined();
    expect(error.error.errorMessage).toMatch(/degenerate model output/);
    expect(events.find((event) => event.type === "done")).toBeUndefined();
  });

  it("keeps a normal turn and strips the residue from its thinking", async () => {
    const sse =
      sseEnvelope(chunk({ reasoning_content: "thinking</invoke>\n</invoke>" })) +
      sseEnvelope(chunk({ content: "the answer" })) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake", reasoning: "high" }));

    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };
    expect(done, "expected a done event").toBeDefined();
    const thinking = done.message.content.find((block) => block.type === "thinking") as { thinking: string };
    expect(thinking.thinking).toBe("thinking\n");
    expect(done.message.content.find((block) => block.type === "text")).toMatchObject({ text: "the answer" });
  });

  it("assembles parallel tool calls by their stream indexes", async () => {
    const sse =
      sseEnvelope(
        chunk({
          tool_calls: [
            { index: 0, id: "call_a", function: { name: "read", arguments: '{"path":' } },
            { index: 1, id: "call_b", function: { name: "search", arguments: '{"query":' } },
          ],
        }),
      ) +
      sseEnvelope(
        chunk({
          tool_calls: [
            { index: 0, function: { arguments: '"/a"}' } },
            { index: 1, function: { arguments: '"needle"}' } },
          ],
        }),
      ) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };
    const calls = done.message.content.filter((block): block is ToolCall => block.type === "toolCall");

    expect(calls).toEqual([
      { type: "toolCall", id: "call_a", name: "read", arguments: { path: "/a" } },
      { type: "toolCall", id: "call_b", name: "search", arguments: { query: "needle" } },
    ]);
  });

  it("preserves text emitted before and after a tool call", async () => {
    const sse =
      sseEnvelope(chunk({ content: "before" })) +
      sseEnvelope(chunk({ tool_calls: [{ index: 0, id: "call_1", function: { name: "lookup", arguments: "{}" } }] })) +
      sseEnvelope(chunk({ content: " after" })) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };

    expect(done.message.content).toEqual([
      { type: "text", text: "before after" },
      { type: "toolCall", id: "call_1", name: "lookup", arguments: {} },
    ]);
  });

  it("emits a tool call that arrives with no arguments", async () => {
    // A no-argument tool, or a model that sends id+name and stops. The block
    // used to be created only inside `if (tc.function?.arguments)`, so this
    // produced a toolCallsState entry and NO content block — and the finalizer
    // then set stopReason "toolUse" on a message with no tool call in it. pi's
    // agent loop had nothing to execute and the turn ended silently, mid-task.
    const sse =
      sseEnvelope(
        chunk({
          tool_calls: [{ index: 0, id: "call_1", function: { name: "advisor", arguments: "" } }],
        }),
      ) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    const toolCall = msg.content.find((c) => c.type === "toolCall") as ToolCall | undefined;
    expect(toolCall, "a named tool call must reach the message even with no arguments").toBeDefined();
    expect(toolCall?.name).toBe("advisor");
    expect(toolCall?.id).toBe("call_1");
    expect(toolCall?.arguments).toEqual({});
    expect(msg.stopReason).toBe("toolUse");
  });

  it("picks up an id and name that arrive after the block is open", async () => {
    // Streamed the other way round: arguments first, identity later.
    const sse =
      sseEnvelope(chunk({ tool_calls: [{ index: 0, function: { name: "bash", arguments: '{"comm' } }] })) +
      sseEnvelope(chunk({ tool_calls: [{ index: 0, id: "call_9", function: { arguments: 'and":"ls"}' } }] })) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    const toolCall = msg.content.find((c) => c.type === "toolCall") as ToolCall | undefined;
    expect(toolCall?.id).toBe("call_9");
    expect(toolCall?.name).toBe("bash");
    expect(toolCall?.arguments).toEqual({ command: "ls" });
  });

  it("does not claim toolUse when no tool call reached the message", async () => {
    // A malformed stream: a tool_calls delta with neither id nor name. Better a
    // clean "stop" than a message that says toolUse and carries nothing, which
    // the agent loop cannot act on and cannot report.
    const sse =
      sseEnvelope(chunk({ content: "thinking about it", role: "assistant" })) +
      sseEnvelope(chunk({ tool_calls: [{ index: 0, function: {} }] })) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    expect(msg.content.find((c) => c.type === "toolCall")).toBeUndefined();
    expect(msg.stopReason).toBe("stop");
  });
  it("finishes when the gateway sends [DONE] but keeps the body open", async () => {
    // Qoder's gateway does not always close the HTTP body after the sentinel.
    // The read loop used to keep awaiting reader.read() until the socket went
    // away, so a fully streamed reply never produced a done event and the
    // agent appeared to hang with no error.
    const sse = sseEnvelope(chunk({ content: "OK", role: "assistant" })) + sseEnvelope(finishChunk("stop")) + DONE_SSE;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sse));
        // Deliberately never call controller.close().
      },
      cancel() {
        cancelled = true;
      },
    });
    globalThis.fetch = vi.fn(
      async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
    ) as unknown as typeof fetch;

    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    expect(done, "expected a done event even though the body stayed open").toBeDefined();
    const msg = (done as { message: AssistantMessage }).message;
    expect(msg.stopReason).toBe("stop");
    const text = msg.content.find((c) => c.type === "text");
    expect(text && "text" in text ? text.text : "").toBe("OK");
    // The reader is released rather than left holding the connection.
    expect(cancelled).toBe(true);
  });

  it("finishes on a bare 'data: [DONE]' line with the body left open", async () => {
    // Same sentinel, unwrapped.
    const sse = `${sseEnvelope(chunk({ content: "hi", role: "assistant" }))}data: [DONE]\n\n`;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sse));
      },
    });
    globalThis.fetch = vi.fn(
      async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
    ) as unknown as typeof fetch;

    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    expect(done, "expected a done event for the bare sentinel").toBeDefined();
    const msg = (done as { message: AssistantMessage }).message;
    const text = msg.content.find((c) => c.type === "text");
    expect(text && "text" in text ? text.text : "").toBe("hi");
  });

  it.each(["\n", "\r\n", "\r"])("flushes a fragmented EOF finish frame with %j delimiters", async (eol) => {
    const sse = (sseEnvelope(chunk({ content: "caf\u00e9 \u{1f600}" })) + sseEnvelope(finishChunk("length"))).trimEnd();
    const bytes = new TextEncoder().encode(sse.replaceAll("\n", eol));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    globalThis.fetch = vi.fn(async () => new Response(body));
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    expect(events.at(-1)).toMatchObject({
      type: "done",
      reason: "length",
      message: { content: [{ type: "text", text: "caf\u00e9 \u{1f600}" }], usage: { totalTokens: 2 } },
    });
    expect(body.locked).toBe(false);
  });

  it("accepts a complete DONE payload at EOF without a trailing newline", async () => {
    globalThis.fetch = mockFetch(`${sseEnvelope(chunk({ content: "OK" }))}data: [DONE]`);
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    expect(events.at(-1)).toMatchObject({ type: "done", message: { content: [{ type: "text", text: "OK" }] } });
  });

  it("rejects invalid UTF-8 in tool arguments instead of executing replacement characters", async () => {
    const sse =
      sseEnvelope(
        chunk({ tool_calls: [{ index: 0, id: "call_1", function: { name: "read", arguments: '{"path":"x"}' } }] }),
      ) + DONE_SSE;
    const bytes = new TextEncoder().encode(sse);
    bytes[sse.indexOf("x")] = 0xff;
    globalThis.fetch = vi.fn(async () => new Response(bytes));
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    expect(events.some((event) => event.type === "toolcall_end" || event.type === "done")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "error", error: { errorMessage: /malformed UTF-8/i } });
  });

  it.each(["", `: heartbeat\n\nevent: ping\ndata: null\n\n${DONE_SSE}`])(
    "reports an empty or heartbeat-only response as a provider error",
    async (sse) => {
      globalThis.fetch = mockFetch(sse);
      const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
      expect(events.at(-1)).toMatchObject({ type: "error", error: { errorMessage: /server error/i } });
    },
  );

  it("skips unknown events while preserving a valid text reply", async () => {
    globalThis.fetch = mockFetch(
      ': heartbeat\n\nevent: ping\ndata: {"type":"ping"}\n\ndata: null\n\n' +
        sseEnvelope(chunk({ content: "OK" })) +
        DONE_SSE,
    );
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    expect(events.at(-1)).toMatchObject({ type: "done", message: { content: [{ type: "text", text: "OK" }] } });
  });

  it("turns content filtering into a host-compatible error without releasing tool calls", async () => {
    globalThis.fetch = mockFetch(
      sseEnvelope(chunk({ tool_calls: [{ index: 0, id: "call_1", function: { name: "read", arguments: "{}" } }] })) +
        sseEnvelope(finishChunk("content_filter")) +
        DONE_SSE,
    );
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    expect(events.some((event) => event.type === "toolcall_end" || event.type === "done")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "error", error: { content: [], errorMessage: /content filter/i } });
  });

  it.each(["eof", "read error"])(
    "rejects a tool call whose stream ends with %s before a finish marker",
    async (end) => {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) {
            if (end === "eof") controller.close();
            else controller.error(new Error("simulated socket failure"));
            return;
          }
          sent = true;
          const sse = sseEnvelope(
            chunk({ tool_calls: [{ index: 0, id: "call_1", function: { name: "read", arguments: "{}" } }] }),
          );
          controller.enqueue(new TextEncoder().encode(sse));
        },
      });
      globalThis.fetch = vi.fn(async () => new Response(body));
      const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
      expect(events.some((event) => event.type === "toolcall_end" || event.type === "done")).toBe(false);
      const terminal = events.at(-1);
      expect(terminal?.type).toBe("error");
      if (terminal?.type !== "error") throw new Error("expected error");
      expect(PiAi.isRetryableAssistantError(terminal.error)).toBe(true);
      expect(terminal.error.content).toEqual([]);
      expect(terminal.error.errorMessage).not.toContain("simulated socket failure");
      expect(body.locked).toBe(false);
    },
  );

  it("rejects a dropped frame even when later text and the finish marker are valid", async () => {
    globalThis.fetch = mockFetch(
      sseEnvelope(chunk({ content: "before" })) +
        'data: {"statusCodeValue":200,"body":\n\n' +
        sseEnvelope(chunk({ content: "after" })) +
        DONE_SSE,
    );
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    expect(events.at(-1)).toMatchObject({ type: "error", error: { errorMessage: /unparseable upstream payload/i } });
  });

  it.each([null, { index: 0, id: 0 }, { index: -1 }, { index: 0, function: [] }])(
    "rejects malformed tool-call entries %j without publishing an executable batch",
    async (malformed) => {
      const valid = { index: 0, id: "call_1", function: { name: "read", arguments: "{}" } };
      globalThis.fetch = mockFetch(
        sseEnvelope(chunk({ tool_calls: [valid] })) + sseEnvelope(chunk({ tool_calls: [malformed] })) + DONE_SSE,
      );
      const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
      expect(events.some((event) => event.type === "toolcall_end" || event.type === "done")).toBe(false);
      expect(events.at(-1)).toMatchObject({ type: "error", error: { content: [], errorMessage: /tool-call/i } });
    },
  );

  it("rejects text truncated before a finish marker", async () => {
    globalThis.fetch = mockFetch(sseEnvelope(chunk({ content: "partial text" })));
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    expect(events.at(-1)).toMatchObject({
      type: "error",
      error: { content: [{ type: "text", text: "partial text" }], errorMessage: /without a finish marker/i },
    });
  });

  it("reports aborted when the request is cancelled before streaming starts", async () => {
    const controller = new AbortController();
    globalThis.fetch = vi.fn(
      (_url: URL | RequestInfo, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          if (init?.signal?.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
          }
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
            once: true,
          });
        }),
    ) as unknown as typeof fetch;

    const eventsPromise = consume(
      streamQoder(makeModel(), makeContext(), { apiKey: "fake", signal: controller.signal }),
    );
    controller.abort();
    const events = await eventsPromise;

    const error = events.find((event) => event.type === "error") as { error: AssistantMessage };
    expect(error.error.stopReason).toBe("aborted");
    expect(events.find((event) => event.type === "done")).toBeUndefined();
  });
});

// Synthetic wire inputs only; snapshots are copied synchronously at push(),
// because SDK partial messages are live references, not historical snapshots.
describe("streamQoder response aggregation contract", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function tool(index: number | undefined, id?: string, name?: string, args?: string): object {
    return { index, id, function: { name, arguments: args } };
  }

  async function run(deltas: object[], finish = "tool_calls", byteSize?: number) {
    const snapshots: AssistantMessageEvent[] = [];
    const StreamCtor = (PiAi as unknown as { AssistantMessageEventStream: new () => AssistantMessageEventStream })
      .AssistantMessageEventStream;
    const prototype = StreamCtor.prototype;
    const push = prototype.push;
    vi.spyOn(prototype, "push").mockImplementation(function (this: AssistantMessageEventStream, event) {
      snapshots.push(structuredClone(event) as AssistantMessageEvent);
      return push.call(this, event);
    });
    const frames = [...deltas.map((delta) => sseEnvelope(chunk(delta))), sseEnvelope(finishChunk(finish)), DONE_SSE];
    const encoder = new TextEncoder();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        if (byteSize) {
          const bytes = encoder.encode(frames.join(""));
          for (let offset = 0; offset < bytes.length; offset += byteSize) {
            controller.enqueue(bytes.slice(offset, offset + byteSize));
          }
        } else {
          for (const frame of frames) controller.enqueue(encoder.encode(frame));
        }
        // Leave open: DONE and all error paths must release the reader.
      },
      cancel() {
        cancelled = true;
      },
    });
    globalThis.fetch = vi.fn(async () => new Response(body)) as unknown as typeof fetch;
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "synthetic" }));
    return { events, snapshots, body, cancelled };
  }

  type Result = Awaited<ReturnType<typeof run>>;
  function success(
    result: Result,
    expected: Array<{ id: string; name: string; arguments: object }>,
    reason = "toolUse",
  ) {
    expect(result.events.filter((event) => event.type === "error")).toEqual([]);
    const done = result.events.filter((event) => event.type === "done");
    expect(done).toHaveLength(1);
    if (done[0].type !== "done") throw new Error("missing done");
    expect(done[0].message.stopReason).toBe(reason);
    expect(done[0].reason).toBe(reason);
    expect(done[0].message.content.filter((block) => block.type === "toolCall")).toEqual(
      expected.map((call) => ({ type: "toolCall", ...call })),
    );
    expect(result.snapshots[0].type).toBe("start");
    expect(result.snapshots.filter((event) => event.type === "toolcall_start")).toHaveLength(expected.length);
    const ends = result.snapshots.filter((event) => event.type === "toolcall_end");
    expect(ends.map((event) => event.toolCall)).toEqual(expected.map((call) => ({ type: "toolCall", ...call })));
    for (const event of result.snapshots) {
      if (event.type === "toolcall_start" || event.type === "toolcall_delta" || event.type === "toolcall_end") {
        expect(event.partial.content[event.contentIndex]?.type).toBe("toolCall");
        if (event.type === "toolcall_end") expect(event.partial.content[event.contentIndex]).toEqual(event.toolCall);
      }
    }
    expect(result.cancelled).toBe(true);
  }

  function failure(result: Result, category: RegExp) {
    expect(result.events.filter((event) => event.type === "done")).toEqual([]);
    expect(result.events.filter((event) => event.type === "error")).toHaveLength(1);
    const error = result.events.find((event) => event.type === "error");
    expect(error?.reason).toBe("error");
    expect(error?.error.stopReason).toBe("error");
    expect(error?.error.errorMessage).toMatch(category);
    expect(error?.error.errorMessage).not.toMatch(/server error|synthetic-private/);
    expect(result.snapshots.filter((event) => event.type === "toolcall_end")).toEqual([]);
    expect(result.cancelled).toBe(true);
  }

  const a = { id: "synthetic_a", name: "lookup", arguments: { path: "/a" } };
  const b = { id: "synthetic_b", name: "lookup", arguments: { path: "/b" } };

  it("C01 preserves stable parallel indexes and ID-less continuations", async () => {
    const result = await run([
      { tool_calls: [tool(7, a.id, a.name, '{"path":'), tool(2, b.id, b.name, '{"path":')] },
      { tool_calls: [tool(2, undefined, undefined, '"/b"}'), tool(7, undefined, undefined, '"/a"}')] },
    ]);
    success(result, [a, b]);
    expect(result.snapshots.filter((event) => event.type === "toolcall_delta")).toHaveLength(4);
  });

  it("C01 positive control preserves ordinary stable parallel indexes", async () => {
    success(
      await run([
        { tool_calls: [tool(0, a.id, a.name, '{"path":'), tool(1, b.id, b.name, '{"path":')] },
        { tool_calls: [tool(1, undefined, undefined, '"/b"}'), tool(0, undefined, undefined, '"/a"}')] },
      ]),
      [a, b],
    );
  });

  it("C02 C03 separates same-index same-name IDs after a complete object", async () => {
    success(
      await run([
        { tool_calls: [tool(0, a.id, a.name, '{"path":"/a"}')] },
        { tool_calls: [tool(0, b.id, b.name, '{"path":')] },
        { tool_calls: [tool(0, undefined, undefined, '"/b"}')] },
      ]),
      [a, b],
    );
  });

  it("C04 routes repeated IDs across index changes without duplicating blocks", async () => {
    success(
      await run([
        { tool_calls: [tool(3, a.id, a.name, '{"path":')] },
        { tool_calls: [tool(9, a.id, a.name, '"/a"}')] },
        { tool_calls: [tool(3, a.id, undefined, " \n")] },
      ]),
      [a],
    );
  });

  it.each(["arguments-first", "name-first"])("C05 binds a unique provisional state: %s", async (order) => {
    const prefix = order === "arguments-first" ? tool(4, undefined, undefined, '{"path":') : tool(4, undefined, a.name);
    const middle =
      order === "arguments-first" ? tool(4, a.id, a.name, '"/a"}') : tool(4, undefined, undefined, '{"path":"/a"}');
    const result = await run([
      { content: "prefix" },
      { tool_calls: [prefix] },
      { tool_calls: [middle] },
      { tool_calls: [tool(4, a.id, a.name)] },
    ]);
    success(result, [a]);
    const deltas = result.snapshots.filter((event) => event.type === "toolcall_delta");
    expect(deltas.map((event) => event.delta).join("")).toBe('{"path":"/a"}');
  });

  it.each([
    ["missing ID", [tool(0, undefined, "lookup", "{}")], /identity|unresolved|missing.*id/i],
    ["missing name", [tool(0, a.id, undefined, "{}")], /identity|unresolved|missing.*name/i],
    ["name conflict", [tool(0, a.id, "lookup", "{"), tool(0, a.id, "other", "}")], /identity|conflict/i],
  ] as const)("C06 rejects %s", async (_label, calls, category) => {
    failure(await run(calls.map((call) => ({ tool_calls: [call] }))), category);
  });

  it("C07 routes explicitly identified interleaving on a reused index", async () => {
    success(
      await run([
        { tool_calls: [tool(0, a.id, a.name, '{"path":'), tool(0, b.id, b.name, '{"path":')] },
        { tool_calls: [tool(0, a.id, undefined, '"/a"}'), tool(0, b.id, undefined, '"/b"}')] },
      ]),
      [a, b],
    );
  });

  it.each(["{", ""])("C08 rejects ambiguous continuation even if later ID arrives (prefix=%j)", async (prefix) => {
    failure(
      await run([
        { tool_calls: [tool(0, a.id, a.name, prefix), tool(0, b.id, b.name, prefix)] },
        { tool_calls: [tool(0, undefined, undefined, '"synthetic-private":1}')] },
        { tool_calls: [tool(0, b.id, undefined, "{}")] },
      ]),
      /ambiguous tool-call continuation/i,
    );
  });

  it("C09 continues a unique call without index", async () => {
    success(
      await run([
        { tool_calls: [tool(5, a.id, a.name, '{"path":')] },
        { tool_calls: [tool(undefined, undefined, undefined, '"/a"}')] },
      ]),
      [a],
    );
  });

  it("C09 routes explicit IDs without indexes among parallel calls", async () => {
    success(
      await run([
        { tool_calls: [tool(undefined, a.id, a.name, '{"path":'), tool(undefined, b.id, b.name, '{"path":')] },
        { tool_calls: [tool(undefined, b.id, undefined, '"/b"}'), tool(undefined, a.id, undefined, '"/a"}')] },
      ]),
      [a, b],
    );
  });

  it("C09 rejects absent index with multiple candidates", async () => {
    failure(
      await run([
        { tool_calls: [tool(0, a.id, a.name, "{"), tool(1, b.id, b.name, "{")] },
        { tool_calls: [tool(undefined, undefined, undefined, "}")] },
      ]),
      /ambiguous tool-call continuation/i,
    );
  });

  it.each([undefined, "", "{}"])("C10 preserves independent no-argument calls (%j)", async (args) => {
    success(await run([{ tool_calls: [tool(0, a.id, a.name, args), tool(0, b.id, b.name, args)] }]), [
      { ...a, arguments: {} },
      { ...b, arguments: {} },
    ]);
  });

  it.each(["{", '{"path":', "{}{}", "{}garbage", "[]", "null", "1", '"text"', "true", " \n\t", '{"x":}', '{"x":1,}'])(
    "C11 rejects non-object or invalid nonempty JSON %j without fallback",
    async (args) => {
      failure(await run([{ tool_calls: [tool(0, a.id, a.name, args)] }]), /json|argument|object|incomplete/i);
    },
  );

  it("C11 accepts trailing whitespace on one stable object", async () => {
    success(
      await run([
        { tool_calls: [tool(0, a.id, a.name, '{"path":"/a"}')] },
        { tool_calls: [tool(0, undefined, undefined, " \n\t")] },
      ]),
      [a],
    );
  });

  it("C12 ignores a completely empty placeholder", async () => {
    const result = await run([{ content: "synthetic text" }, { tool_calls: [tool(0)] }], "stop");
    success(result, [], "stop");
    const done = result.events.find((event) => event.type === "done");
    expect(done?.message.content).toEqual([{ type: "text", text: "synthetic text" }]);
  });

  it.each([false, true])(
    "C13 preserves block identity after tag thinking insertion (API reasoning=%s)",
    async (apiReasoning) => {
      const result = await run([
        ...(apiReasoning ? [{ reasoning_content: "api thought" }] : []),
        { content: "before" },
        { tool_calls: [tool(0, a.id, a.name, '{"path":')] },
        { content: "<thinking>tag thought</thinking>after" },
        { tool_calls: [tool(0, a.id, undefined, '"/a"}')] },
      ]);
      success(result, [a]);
      const done = result.events.find((event) => event.type === "done");
      expect(done?.message.content.filter((block) => block.type !== "toolCall")).toEqual([
        ...(apiReasoning ? [{ type: "thinking", thinking: "api thought" }] : []),
        { type: "thinking", thinking: "tag thought" },
        { type: "text", text: "before" },
        { type: "text", text: "after" },
      ]);
      for (const event of result.snapshots) {
        if (event.type === "toolcall_start" || event.type === "toolcall_delta") {
          expect(event.partial.content[event.contentIndex]).toMatchObject({ type: "toolCall", id: a.id, name: a.name });
        }
      }
      const first = result.snapshots.find((event) => event.type === "toolcall_start");
      expect(
        first?.partial.content.some((block) => block.type === "thinking" && block.thinking === "tag thought"),
      ).toBe(false);
    },
  );

  it.each([undefined, 100000, 17, 1])("C14 preserves UTF-8 and JSON escapes with byte size %s", async (size) => {
    const args = { path: "/合成/😀", value: 'quote" slash\\ newline\n } {' };
    const json = JSON.stringify(args);
    const split = json.indexOf('\\"') + 1;
    success(
      await run(
        [
          { tool_calls: [tool(0, a.id, a.name, json.slice(0, split))] },
          { tool_calls: [tool(0, undefined, undefined, json.slice(split))] },
        ],
        "tool_calls",
        size,
      ),
      [{ ...a, arguments: args }],
    );
  });

  it("C15 validates the whole batch before any successful toolcall_end", async () => {
    failure(
      await run([{ tool_calls: [tool(0, a.id, a.name, "{}"), tool(1, b.id, b.name, '{"synthetic-private":')] }]),
      /json|argument|incomplete/i,
    );
  });

  it("C15 preserves length for a complete tool object", async () => {
    success(await run([{ tool_calls: [tool(0, a.id, a.name, '{"path":"/a"}')] }], "length"), [a], "length");
  });

  it("C15 rejects truncated tool JSON even with length", async () => {
    failure(await run([{ tool_calls: [tool(0, a.id, a.name, '{"path":')] }], "length"), /json|argument|incomplete/i);
  });

  it("C12 C05 initializes provisional arguments after empty placeholders and tag thinking", async () => {
    const result = await run([
      { tool_calls: [tool(0)] },
      { content: "<thinking>initial thought</thinking>ready" },
      { tool_calls: [tool(0, undefined, undefined, '{"path":')] },
      { tool_calls: [tool(0, a.id, a.name, '"/a"}')] },
    ]);
    success(result, [a]);
    const done = result.events.find((event) => event.type === "done");
    expect(done?.message.content.filter((block) => block.type !== "toolCall")).toEqual([
      { type: "thinking", thinking: "initial thought" },
      { type: "text", text: "ready" },
    ]);
    const deltas = result.snapshots.filter((event) => event.type === "toolcall_delta");
    expect(deltas.map((event) => event.delta).join("")).toBe('{"path":"/a"}');
  });

  it("C12 C06 rejects unresolved argument-only state after an empty placeholder", async () => {
    const result = await run([{ tool_calls: [tool(0)] }, { tool_calls: [tool(0, undefined, undefined, "{}")] }]);
    failure(result, /identity|unresolved|missing.*id/i);
    expect(
      result.snapshots.filter((event) => event.type === "toolcall_start" || event.type === "toolcall_delta"),
    ).toEqual([]);
  });

  it("C07 C02 restores a unique index candidate after retiring completed interleaved calls", async () => {
    const c = { id: "synthetic_c", name: "lookup", arguments: { path: "/c" } };
    success(
      await run([
        { tool_calls: [tool(0, a.id, a.name, '{"path":'), tool(0, b.id, b.name, '{"path":')] },
        { tool_calls: [tool(0, a.id, undefined, '"/a"}'), tool(0, b.id, undefined, '"/b"}')] },
        { tool_calls: [tool(0, c.id, c.name, '{"path":')] },
        { tool_calls: [tool(0, undefined, undefined, '"/c"}')] },
      ]),
      [a, b, c],
    );
  });

  it("C04 C09 re-registers a retired ID before subsequent index and global continuations", async () => {
    const c = { id: "synthetic_c", name: "lookup", arguments: { path: "/c" } };
    success(
      await run([
        { tool_calls: [tool(0, a.id, a.name, '{"path":"/a"}')] },
        { tool_calls: [tool(0, b.id, b.name, '{"path":"/b"}')] },
        { tool_calls: [tool(0, a.id, undefined, " ")] },
        { tool_calls: [tool(0, c.id, c.name, '{"path":')] },
        { tool_calls: [tool(0, undefined, undefined, '"/c"}')] },
        { tool_calls: [tool(undefined, undefined, undefined, "\n")] },
      ]),
      [a, b, c],
    );
  });

  it("C05 C02 retires an already-closed provisional after its ID arrives", async () => {
    success(
      await run([
        { tool_calls: [tool(0, undefined, undefined, '{"path":"/a"}')] },
        { tool_calls: [tool(0, a.id, a.name)] },
        { tool_calls: [tool(0, b.id, b.name, '{"path":')] },
        { tool_calls: [tool(0, undefined, undefined, '"/b"}')] },
      ]),
      [a, b],
    );
  });

  it("C04 C05 binds a provisional uniquely after retiring a completed alias from its index", async () => {
    success(
      await run([
        { tool_calls: [tool(0, a.id, a.name, '{"path":"/a"}')] },
        { tool_calls: [tool(1, undefined, undefined, '{"path":')] },
        { tool_calls: [tool(1, a.id, undefined, " ")] },
        { tool_calls: [tool(1, b.id, b.name)] },
        { tool_calls: [tool(1, undefined, undefined, '"/b"}')] },
      ]),
      [a, b],
    );
  });

  it("C04 C09 keeps a globally reactivated retired ID in ambiguity checks", async () => {
    failure(
      await run([
        { tool_calls: [tool(0, a.id, a.name, "{}")] },
        { tool_calls: [tool(0, b.id, b.name, "{}")] },
        { tool_calls: [tool(undefined, a.id, undefined, " ")] },
        { tool_calls: [tool(0, "synthetic_c", "lookup", "{}")] },
        { tool_calls: [tool(undefined, undefined, undefined, " ")] },
      ]),
      /ambiguous tool-call continuation/i,
    );
  });

  it("C15 aborts an in-progress tool response and releases its reader", async () => {
    const controller = new AbortController();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(target) {
        target.enqueue(new TextEncoder().encode(sseEnvelope(chunk({ tool_calls: [tool(0, a.id, a.name, "{")] }))));
        controller.signal.addEventListener("abort", () => target.error(new DOMException("Aborted", "AbortError")));
      },
      cancel() {
        cancelled = true;
      },
    });
    globalThis.fetch = vi.fn(async () => new Response(body)) as unknown as typeof fetch;
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "synthetic", signal: controller.signal });
    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) {
      events.push(event);
      if (event.type === "toolcall_delta") controller.abort();
    }
    expect(events.filter((event) => event.type === "done" || event.type === "toolcall_end")).toEqual([]);
    const errors = events.filter((event) => event.type === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0].error.stopReason).toBe("aborted");
    // An errored ReadableStream need not call its underlying cancel callback,
    // but parser ownership of the reader must still be released.
    expect(cancelled || !body.locked).toBe(true);
  });
});

describe("resolveRequestContext", () => {
  const flatContext = {
    systemPrompt: "legacy prompt",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ name: "bash", description: "run a command", parameters: { type: "object", properties: {} } }],
  } as unknown as Context;

  it("falls back to flat Context fields when transcript helpers are absent (pi-ai <=0.85)", () => {
    // An empty helpers object simulates the pi-ai 0.85 namespace, which exports
    // none of the transcript helpers. The provider must still bind tools and the
    // system prompt from the legacy top-level Context fields instead of crashing
    // or shipping `tools: []`.
    const resolved = resolveRequestContext({}, flatContext);
    expect(resolved.systemText).toBe("legacy prompt");
    expect(resolved.tools.map((t) => t.name)).toEqual(["bash"]);
    expect(resolved.messages).toBe(flatContext.messages);
  });

  it("treats a partial transcript toolkit as legacy (defensive: missing getSystemMessageText)", () => {
    // All transcript helpers except getSystemMessageText. Without the full set we
    // cannot reconstruct the system prompt from the transcript, so the resolver
    // must fall back to the flat Context fields rather than drop the prompt.
    const partial = {
      collapseSystemMessages: PiAi.collapseSystemMessages,
      getCurrentTools: PiAi.getCurrentTools,
      getInitialSystemMessage: PiAi.getInitialSystemMessage,
      withoutInitialSystemMessage: PiAi.withoutInitialSystemMessage,
    };
    const resolved = resolveRequestContext(partial, flatContext);
    expect(resolved.systemText).toBe("legacy prompt");
    expect(resolved.tools.map((t) => t.name)).toEqual(["bash"]);
  });

  it("keeps flat Context tools when the host exports the toolkit but passes a flat Context (omp 18.12.x)", () => {
    // omp 18.12.3 exports the whole transcript toolkit to legacy extensions yet
    // still calls `stream` with `systemPrompt` / `tools` unfolded. Replaying that
    // transcript finds no system message, so the resolver must use the flat
    // fields instead of shipping `tools: []` (the model then invents DSML text
    // markup and every turn ends empty).
    const resolved = resolveRequestContext(PiAi, flatContext);
    expect(resolved.systemText).toBe("legacy prompt");
    expect(resolved.tools.map((t) => t.name)).toEqual(["bash"]);
    expect(resolved.messages).toBe(flatContext.messages);
  });

  it("keeps the flat prompt when a flat Context carries no tools", () => {
    const noTools = { ...flatContext, tools: [] } as unknown as Context;
    const resolved = resolveRequestContext(PiAi, noTools);
    expect(resolved.systemText).toBe("legacy prompt");
    expect(resolved.tools).toEqual([]);
    expect(resolved.messages).toBe(noTools.messages);
  });

  it("resolves tools + prompt from the transcript when helpers are present (pi-ai >=0.86)", () => {
    const transcript = PiAi.normalizeContext({
      systemPrompt: "you are helpful",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "read", description: "read a file", parameters: { type: "object", properties: {} } }],
    } as unknown as Context);

    const resolved = resolveRequestContext(PiAi, transcript);
    expect(resolved.tools.map((t) => t.name)).toEqual(["read"]);
    expect(resolved.systemText).toBe("you are helpful");
    // The consolidated leading system message is dropped from the conversation
    // (reqBody re-injects systemText as its own role:system message).
    expect(resolved.messages.some((m) => m.role === "system")).toBe(false);
    expect(resolved.messages.some((m) => m.role === "user")).toBe(true);
  });
});
