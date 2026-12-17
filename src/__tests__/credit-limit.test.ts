import type { Api, AssistantMessageEvent, AssistantMessageEventStream, Context, Model } from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { afterEach, describe, expect, it, vi } from "vitest";
import { streamQoder } from "../protocol/stream.js";

vi.mock("../auth/oauth.js", () => ({
  resolveQoderIdentity: vi.fn().mockResolvedValue({
    access: "fake",
    userID: "test-user",
    name: "Test User",
    email: "test@example.com",
    machineID: "test-machine",
    refresh: "",
    expires: Number.MAX_SAFE_INTEGER,
  }),
}));

const CREDIT_LIMIT_BODY = {
  code: "112",
  message: JSON.stringify({ pricingUrl: "https://qoder.com/pricing?client=qoder" }),
};
const GLOBAL_CREDIT_LIMIT_DETAIL =
  "Qoder credit quota exceeded (code 112). Upgrade your plan at https://qoder.com/pricing.";
const CN_CREDIT_LIMIT_DETAIL =
  "Qoder credit quota exceeded (code 112). Upgrade your plan at https://qoder.com.cn/pricing.";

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

const CREDIT_LIMIT_SSE = sseEnvelope(CREDIT_LIMIT_BODY, 403, "FORBIDDEN");

function makeModel(provider: "qoder" | "qoder-cn" = "qoder"): Model<Api> {
  const id = provider === "qoder-cn" ? "Qwen3.7-Max" : "Ultimate";
  return { id, api: "qoder-api" as Api, provider } as Model<Api>;
}

function makeContext(): Context {
  return {
    systemPrompt: "test",
    messages: [{ role: "user", content: "hi" }],
    tools: [],
  } as unknown as Context;
}

async function consume(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
  const events: AssistantMessageEvent[] = [];
  for await (const ev of stream) {
    events.push(ev);
    if (ev.type === "done" || ev.type === "error") break;
  }
  return events;
}

function errorOf(events: AssistantMessageEvent[]): AssistantMessageEvent & { type: "error" } {
  const error = events.find((ev) => ev.type === "error");
  if (error?.type !== "error") throw new Error("expected an error event");
  return error;
}

describe("credit usage limit (code 112)", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it.each(["HTTP", "SSE"])("reports the exhausted credit limit on %s without retrying", async (transport) => {
    globalThis.fetch = vi.fn(async () =>
      transport === "HTTP"
        ? new Response(JSON.stringify(CREDIT_LIMIT_BODY), { status: 403 })
        : new Response(CREDIT_LIMIT_SSE, { status: 200 }),
    ) as unknown as typeof fetch;

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    const error = errorOf(events).error;

    expect(globalThis.fetch).toHaveBeenCalledOnce();
    expect(error.errorMessage).toBe(`Upstream status 403: ${GLOBAL_CREDIT_LIMIT_DETAIL}`);
    expect(isRetryableAssistantError(error)).toBe(false);
  });

  it("recognizes numeric code 112 with a plain text message", async () => {
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify({ code: 112, message: "credit limit" }), { status: 403 }),
    ) as unknown as typeof fetch;

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    const error = errorOf(events).error;

    expect(globalThis.fetch).toHaveBeenCalledOnce();
    expect(error.errorMessage).toBe(`Upstream status 403: ${GLOBAL_CREDIT_LIMIT_DETAIL}`);
    expect(isRetryableAssistantError(error)).toBe(false);
  });

  it("stays non-retryable when code 112 arrives on HTTP 429", async () => {
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify(CREDIT_LIMIT_BODY), { status: 429 }),
    ) as unknown as typeof fetch;

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    const error = errorOf(events).error;

    expect(globalThis.fetch).toHaveBeenCalledOnce();
    expect(error.errorMessage).toBe(`Upstream status 429: ${GLOBAL_CREDIT_LIMIT_DETAIL}`);
    expect(isRetryableAssistantError(error)).toBe(false);
  });

  it("uses the Qoder CN manage URL for qoder-cn", async () => {
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify(CREDIT_LIMIT_BODY), { status: 403 }),
    ) as unknown as typeof fetch;

    const events = await consume(streamQoder(makeModel("qoder-cn"), makeContext(), { apiKey: "fake" }));

    expect(errorOf(events).error.errorMessage).toBe(`Upstream status 403: ${CN_CREDIT_LIMIT_DETAIL}`);
  });

  it.each([
    '{"message":"Billing access denied"}',
    JSON.stringify({ code: "114", message: JSON.stringify({ pricingUrl: "https://qoder.com/pricing?client=qoder" }) }),
  ])("still reports unrelated 403 body %s as request rejected", async (body) => {
    globalThis.fetch = vi.fn(async () => new Response(body, { status: 403 })) as unknown as typeof fetch;

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));

    expect(errorOf(events).error.errorMessage).toBe("Upstream status 403: request rejected");
  });
});
