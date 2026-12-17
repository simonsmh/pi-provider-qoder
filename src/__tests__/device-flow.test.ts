import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDeviceFlow } from "../auth/device.js";

const DEVICE_TOKEN = {
  token: "dt-1",
  refresh_token: "drt-1",
  user_id: "user-1",
  expires_in: 3600,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

describe("device flow job-token trade fallback", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const callbacks = (signal?: AbortSignal) => ({ onAuth: vi.fn(), onProgress: vi.fn(), signal });

  function stubFetch(trade: (init?: RequestInit) => Response | Promise<Response>): void {
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/v1/deviceToken/poll")) return json(DEVICE_TOKEN);
      if (url.includes("/api/v1/userinfo")) return json({ id: "user-1", email: "a@b.com", name: "Test" });
      if (url.includes("/api/v1/me/jobToken")) return trade(init);
      throw new Error(`unexpected fetch ${url}`);
    }) as unknown as typeof fetch;
  }

  async function run(signal?: AbortSignal): Promise<Awaited<ReturnType<typeof runDeviceFlow>>> {
    const pending = runDeviceFlow("global", callbacks(signal));
    // pollDeviceToken waits 2s before the first poll.
    await vi.advanceTimersByTimeAsync(2000);
    return pending;
  }

  it("uses the job token when the trade succeeds", async () => {
    stubFetch(() => json({ token: "jt-1", refresh_token: "jrt-1", expires_in: 86400000 }));

    const session = await run();

    expect(session.access).toBe("jt-1");
    expect(session.refresh).toBe("jrt-1");
    expect(session.deviceChat).toBeUndefined();
  });

  it("falls back to the device token on global when the trade is refused", async () => {
    stubFetch(() => json({ errorCode: "BadRequest", errorMessage: "Bad request" }, 400));

    const session = await run();

    expect(session.access).toBe("dt-1");
    expect(session.refresh).toBe("drt-1");
    expect(session.deviceChat).toBe(true);
    expect(session.deviceToken).toBe("dt-1");
    expect(session.deviceRefresh).toBe("drt-1");
  });

  it("falls back to the device token on global when the trade throws", async () => {
    stubFetch(() => {
      throw new Error("network down");
    });

    const session = await run();

    expect(session.access).toBe("dt-1");
    expect(session.deviceChat).toBe(true);
  });

  it("propagates cancellation when aborted during the job-token trade", async () => {
    const controller = new AbortController();
    stubFetch((init) => {
      controller.abort();
      expect(init?.signal?.aborted).toBe(true);
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    });

    const pending = runDeviceFlow("global", callbacks(controller.signal));
    const expectation = expect(pending).rejects.toThrow("Login cancelled");
    await vi.advanceTimersByTimeAsync(2000);
    await expectation;
  });
});
