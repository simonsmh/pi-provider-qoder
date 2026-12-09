import { afterEach, describe, expect, it, vi } from "vitest";
import { buildQueueStatusURL, parseQueueStatus, waitForQueueSlot } from "../protocol/queue.js";

const BASE = "https://api1.qoder.sh/";
const HEADERS = () => ({ Authorization: "Bearer fake", "Cosy-User": "user-1" });

function queueBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    subCode: "RESOURCE_LIMIT",
    isQueued: true,
    modelKey: "qfmodel",
    queueType: "p4",
    queueCount: 1,
    waitTime: 60,
    retryAfterSeconds: 60,
    serviceAvailable: true,
    errorCode: 0,
    ...overrides,
  });
}

describe("parseQueueStatus", () => {
  it("reads a queued status", () => {
    expect(parseQueueStatus(JSON.parse(queueBody()))).toEqual({
      isQueued: true,
      retryAfterSeconds: 60,
      waitTime: 60,
      serviceAvailable: true,
      queueCount: 1,
      queueType: "p4",
    });
  });

  it("reads a ready status", () => {
    expect(parseQueueStatus(JSON.parse(queueBody({ isQueued: false })))).toMatchObject({ isQueued: false });
  });

  it("rejects bodies without the queue flag", () => {
    expect(parseQueueStatus({})).toBeUndefined();
    expect(parseQueueStatus("queued")).toBeUndefined();
    expect(parseQueueStatus(null)).toBeUndefined();
    expect(parseQueueStatus(JSON.parse(queueBody({ isQueued: "yes" })))).toBeUndefined();
  });
});

describe("buildQueueStatusURL", () => {
  it("builds the CLI's queue/status URL", () => {
    expect(buildQueueStatusURL(BASE, "set-1", "qfmodel", "p4")).toBe(
      "https://api1.qoder.sh/algo/api/v2/service/ask/queue/status?requestSetId=set-1&modelKey=qfmodel&queueType=p4",
    );
  });

  it("omits an absent queue type and tolerates a missing trailing slash", () => {
    expect(buildQueueStatusURL("https://api1.qoder.sh", "set-1", "qfmodel")).toBe(
      "https://api1.qoder.sh/algo/api/v2/service/ask/queue/status?requestSetId=set-1&modelKey=qfmodel",
    );
  });
});

describe("waitForQueueSlot", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function mockStatusSequence(bodies: string[]): void {
    const queue = [...bodies];
    globalThis.fetch = vi.fn(async () => {
      const body = queue.length > 1 ? queue.shift() : queue[0];
      if (body === undefined) throw new Error("mock queue status is empty");
      return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
  }

  it("is ready on the first poll without sleeping", async () => {
    vi.useFakeTimers();
    mockStatusSequence([queueBody({ isQueued: false })]);
    const result = await waitForQueueSlot({
      baseUrl: BASE,
      recordID: "set-1",
      modelKey: "qfmodel",
      queueType: "p4",
      buildHeaders: HEADERS,
    });

    expect(result).toEqual({ ready: true, waitedMs: 0 });
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(globalThis.fetch).mock.calls[0][0] as string).toContain("queue/status");
  });

  it("counts a stalled status request against the queue budget", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const response = new Response(new ReadableStream<Uint8Array>({ cancel }));
    globalThis.fetch = vi.fn(async () => response);
    const pending = waitForQueueSlot({
      baseUrl: BASE,
      recordID: "set-1",
      modelKey: "qfmodel",
      buildHeaders: HEADERS,
      maxWaitMs: 100,
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(cancel).toHaveBeenCalledOnce();
    expect(response.body?.locked).toBe(false);
    await expect(pending).resolves.toEqual({ ready: false, waitedMs: 100 });
    expect(globalThis.fetch).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("polls until the slot frees", async () => {
    vi.useFakeTimers();
    mockStatusSequence([queueBody(), queueBody({ isQueued: false })]);
    const pending = waitForQueueSlot({
      baseUrl: BASE,
      recordID: "set-1",
      modelKey: "qfmodel",
      queueType: "p4",
      buildHeaders: HEADERS,
      pollIntervalMs: 30_000,
    });

    await vi.advanceTimersByTimeAsync(29_999);
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ ready: true, waitedMs: 30_000 });
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(2);
  });

  it("returns false when the budget runs out", async () => {
    vi.useFakeTimers();
    mockStatusSequence([queueBody()]);
    const pending = waitForQueueSlot({
      baseUrl: BASE,
      recordID: "set-1",
      modelKey: "qfmodel",
      queueType: "p4",
      buildHeaders: HEADERS,
      maxWaitMs: 1000,
      pollIntervalMs: 100,
    });

    await vi.advanceTimersByTimeAsync(1000);
    await expect(pending).resolves.toEqual({ ready: false, waitedMs: 1000 });
    // Polls at 0, 100, …, 900 ms.
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(10);
  });

  it("returns false immediately when the model reports itself unavailable", async () => {
    vi.useFakeTimers();
    mockStatusSequence([queueBody({ serviceAvailable: false })]);
    const result = await waitForQueueSlot({
      baseUrl: BASE,
      recordID: "set-1",
      modelKey: "qfmodel",
      queueType: "p4",
      buildHeaders: HEADERS,
    });

    expect(result).toEqual({ ready: false, waitedMs: 0 });
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1);
  });

  it("rides out transient poll failures, then gives up on a dead endpoint", async () => {
    vi.useFakeTimers();
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls += 1;
      if (calls <= 2) return new Response("boom", { status: 503 });
      return new Response(queueBody({ isQueued: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const pending = waitForQueueSlot({
      baseUrl: BASE,
      recordID: "set-1",
      modelKey: "qfmodel",
      queueType: "p4",
      buildHeaders: HEADERS,
      pollIntervalMs: 100,
    });

    await vi.advanceTimersByTimeAsync(200);
    await expect(pending).resolves.toEqual({ ready: true, waitedMs: 200 });
    expect(calls).toBe(3);

    // Three failures in a row: stop burning the budget on a dead endpoint.
    calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls += 1;
      return new Response("boom", { status: 503 });
    }) as unknown as typeof fetch;
    const failed = waitForQueueSlot({
      baseUrl: BASE,
      recordID: "set-1",
      modelKey: "qfmodel",
      queueType: "p4",
      buildHeaders: HEADERS,
      maxWaitMs: 60_000,
      pollIntervalMs: 100,
    });
    await vi.advanceTimersByTimeAsync(300);
    await expect(failed).resolves.toEqual({ ready: false, waitedMs: 200 });
    expect(calls).toBe(3);
  });

  it("aborts while waiting", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    mockStatusSequence([queueBody()]);
    const pending = waitForQueueSlot({
      baseUrl: BASE,
      recordID: "set-1",
      modelKey: "qfmodel",
      queueType: "p4",
      buildHeaders: HEADERS,
      signal: controller.signal,
      pollIntervalMs: 30_000,
    });

    // Attach the rejection handler before aborting: an unobserved rejection
    // between abort() and the assertion reads as an unhandled error.
    const assertion = expect(pending).rejects.toThrow("Aborted");
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await vi.advanceTimersByTimeAsync(5000);
    await assertion;
  });
});
