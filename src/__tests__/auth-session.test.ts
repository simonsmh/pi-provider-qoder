import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseDeviceTokenExpiry, parseJobTokenExpiry } from "../auth/expiry.js";
import { clearQoderAuthMemCache, getCachedCredentials } from "../auth/oauth.js";
import {
  isLapsedAuthError,
  normalizeSession,
  type QoderSession,
  refreshDeviceToken,
  refreshDeviceTokenPair,
  refreshSession,
  SignInGone,
} from "../auth/session.js";
import { fetchQoderUsageForMode } from "../auth/usage.js";

function jobSession(overrides: Partial<QoderSession> = {}): QoderSession {
  return {
    access: "jt-old",
    refresh: "jrt-old",
    expires: Date.now() + 3600000,
    userID: "user-1",
    email: "test@example.com",
    name: "Test User",
    machineID: "machine-1",
    ...overrides,
  } as QoderSession;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

beforeEach(() => {
  clearQoderAuthMemCache();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearQoderAuthMemCache();
});

// ── Expiry parsing ───────────────────────────────────────────────────────

describe("parseJobTokenExpiry", () => {
  it("prefers expire_time as a date, then epoch seconds, then expires_in ms", () => {
    const future = new Date(Date.now() + 2 * 3600000).toISOString();
    expect(parseJobTokenExpiry({ expire_time: future })).toBe(Date.parse(future));
    const epochSeconds = Math.floor((Date.now() + 3600000) / 1000);
    expect(parseJobTokenExpiry({ expires_at: epochSeconds })).toBe(epochSeconds * 1000);
    const before = Date.now();
    const at = parseJobTokenExpiry({ expires_in: 86400000 });
    expect(at - before).toBeGreaterThanOrEqual(86400000 - 1000);
    expect(at - before).toBeLessThanOrEqual(86400000 + 1000);
  });

  it("falls back to one day when Qoder says no end", () => {
    const before = Date.now();
    const at = parseJobTokenExpiry({});
    expect(at - before).toBeGreaterThanOrEqual(24 * 3600000 - 1000);
  });

  it("ignores an end already past", () => {
    const before = Date.now();
    const at = parseJobTokenExpiry({ expires_at: "2020-01-01T00:00:00Z", expires_in: 3600000 });
    expect(at - before).toBeGreaterThanOrEqual(3600000 - 1000);
  });
});

describe("parseDeviceTokenExpiry", () => {
  it("reads expires_in as seconds, not milliseconds", () => {
    const before = Date.now();
    const at = parseDeviceTokenExpiry({ expires_in: 3600 });
    expect(at - before).toBeGreaterThanOrEqual(3600000 - 1000);
    expect(at - before).toBeLessThanOrEqual(3600000 + 1000);
  });
});

// ── normalizeSession ─────────────────────────────────────────────────────

describe("normalizeSession", () => {
  it("unpacks a legacy PAT refresh string into a PAT session", () => {
    const session = normalizeSession({
      access: "jt-1",
      refresh: "pat|pt-secret|jrt-1|user-1|machine-1",
      expires: 0,
    } as never);
    expect(session.refresh).toBe("jrt-1");
    expect(session.pat).toBe("pt-secret");
    expect(session.patAuth).toBe(true);
    expect(session.userID).toBe("user-1");
  });

  it("unpacks a legacy device refresh string into a deviceChat session", () => {
    const session = normalizeSession({
      access: "dt-1",
      refresh: "dt-refresh|user-1|machine-1",
      expires: 0,
    } as never);
    expect(session.refresh).toBe("dt-refresh");
    expect(session.deviceToken).toBe("dt-1");
    expect(session.deviceRefresh).toBe("dt-refresh");
    expect(session.deviceChat).toBe(true);
    expect(session.legacyDevice).toBe(true);
  });

  it("leaves a unified session untouched", () => {
    const session = jobSession({ deviceToken: "dt-1", pat: "pt-1", patAuth: true });
    expect(normalizeSession(session)).toEqual(session);
  });
});

// ── isLapsedAuthError ────────────────────────────────────────────────────

describe("isLapsedAuthError", () => {
  it("matches code 105 and 'Login expired', but not 10605", () => {
    expect(isLapsedAuthError(new Error('{"code":"105","message":"Login expired"}'))).toBe(true);
    expect(isLapsedAuthError(new Error("Qoder API request failed: 403 Forbidden. Response: Login expired"))).toBe(true);
    expect(isLapsedAuthError(new Error("Qoder model is busy (10605 RESOURCE_LIMIT)"))).toBe(false);
    expect(isLapsedAuthError(new Error("Qoder API request failed: 500"))).toBe(false);
  });
});

// ── refreshSession ───────────────────────────────────────────────────────

describe("refreshSession", () => {
  it("renews a job token through /api/v1/jobToken/refresh", async () => {
    const fetchMock = vi.fn(async (url: unknown, init?: { body?: unknown }) => {
      expect(String(url)).toBe("https://openapi.qoder.sh/api/v1/jobToken/refresh");
      expect(JSON.parse(String(init?.body))).toEqual({ refresh_token: "jrt-old" });
      return jsonResponse({ token: "jt-new", refresh_token: "jrt-new", expires_in: 86400000 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const renewed = await refreshSession(jobSession(), "global");

    expect(renewed.access).toBe("jt-new");
    expect(renewed.refresh).toBe("jrt-new");
    expect(renewed.expires).toBeGreaterThan(Date.now());
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("re-exchanges the PAT when the job refresh lapses", async () => {
    const fetchMock = vi.fn(async (url: unknown) => {
      const u = String(url);
      if (u.endsWith("/api/v1/jobToken/refresh")) return jsonResponse({ message: "expired" }, 401);
      if (u.endsWith("/api/v1/jobToken/exchange"))
        return jsonResponse({ token: "jt-pat", refresh_token: "jrt-pat", expires_in: 86400000 });
      if (u.endsWith("/api/v1/userinfo"))
        return jsonResponse({ id: "user-1", email: "test@example.com", name: "Test User" });
      throw new Error(`unexpected fetch ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const renewed = await refreshSession(jobSession({ pat: "pt-abc", patAuth: true }), "global");

    expect(renewed.access).toBe("jt-pat");
    expect(renewed.refresh).toBe("jrt-pat");
    expect(renewed.pat).toBe("pt-abc");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([400, 401, 403])("throws SignInGone when the job refresh returns %i with no fallback", async (status) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ errorCode: "BadRequest", errorMessage: "Bad request" }, status)),
    );

    await expect(refreshSession(jobSession(), "global")).rejects.toBeInstanceOf(SignInGone);
    await expect(refreshSession(jobSession(), "global")).rejects.toMatchObject({ expired: true });
  });

  it("re-exchanges the PAT when job refresh rejects the token with 400", async () => {
    const fetchMock = vi.fn(async (url: unknown) => {
      const u = String(url);
      if (u.endsWith("/api/v1/jobToken/refresh")) return jsonResponse({ errorCode: "BadRequest" }, 400);
      if (u.endsWith("/api/v1/jobToken/exchange"))
        return jsonResponse({ token: "jt-pat", refresh_token: "jrt-pat", expires_in: 86400000 });
      if (u.endsWith("/api/v1/userinfo"))
        return jsonResponse({ id: "user-1", email: "test@example.com", name: "Test User" });
      throw new Error(`unexpected fetch ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const renewed = await refreshSession(jobSession({ pat: "pt-abc", patAuth: true }), "global");
    expect(renewed.access).toBe("jt-pat");
    expect(renewed.refresh).toBe("jrt-pat");
  });

  it.each([400, 401, 403])(
    "treats device refresh %i as SignInGone for chat and refused for usage-only",
    async (status) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => jsonResponse({ errorCode: "DeviceRefreshTokenPrefixInvalid" }, status)),
      );

      const session = jobSession({
        access: "dt-old",
        refresh: "bad-refresh",
        deviceToken: "dt-old",
        deviceRefresh: "bad-refresh",
        deviceChat: true,
      });
      await expect(refreshSession(session, "global")).rejects.toBeInstanceOf(SignInGone);

      const usageErr = await refreshDeviceTokenPair(session, "global", false).catch((e: unknown) => e);
      expect(usageErr).not.toBeInstanceOf(SignInGone);
      expect(usageErr).toMatchObject({ refused: true });
    },
  );

  it("keeps 5xx refresh failures transient (not SignInGone)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ message: "unavailable" }, 503)),
    );

    const err = await refreshSession(jobSession(), "global").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(SignInGone);
  });

  it.each([
    ["global", "https://openapi.qoder.sh/api/v1/deviceToken/refresh"],
    ["cn", "https://openapi.qoder.com.cn/api/v1/deviceToken/refresh"],
  ] as const)("renews a %s deviceChat session through /api/v1/deviceToken/refresh", async (mode, expectedUrl) => {
    const fetchMock = vi.fn(async (url: unknown) => {
      expect(String(url)).toBe(expectedUrl);
      return jsonResponse({ token: "dt-new", refresh_token: "drt-new", expires_in: 3600 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const renewed = await refreshSession(
      jobSession({
        access: "dt-old",
        refresh: "drt-old",
        deviceToken: "dt-old",
        deviceRefresh: "drt-old",
        deviceChat: true,
      }),
      mode,
    );

    expect(renewed.access).toBe("dt-new");
    expect(renewed.deviceToken).toBe("dt-new");
    expect(renewed.deviceRefresh).toBe("drt-new");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("trades a legacy device login for a job token on its first refresh", async () => {
    const fetchMock = vi.fn(async (url: unknown) => {
      const u = String(url);
      if (u.endsWith("/api/v1/me/jobToken"))
        return jsonResponse({ token: "jt-traded", refresh_token: "jrt-traded", expires_in: 86400000 });
      throw new Error(`unexpected fetch ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const legacy = normalizeSession({
      access: "dt-legacy",
      refresh: "drt-legacy|user-1|machine-1",
      expires: 0,
    } as never);
    const renewed = await refreshSession(legacy, "global");

    expect(renewed.access).toBe("jt-traded");
    expect(renewed.refresh).toBe("jrt-traded");
    expect(renewed.deviceChat).toBe(false);
    expect(renewed.deviceToken).toBe("dt-legacy");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("shares one in-flight renewal between concurrent callers", async () => {
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls++;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return jsonResponse({ token: "jt-new", refresh_token: "jrt-new", expires_in: 86400000 });
      }),
    );

    const [a, b] = await Promise.all([refreshSession(jobSession(), "global"), refreshSession(jobSession(), "global")]);

    expect(a.access).toBe("jt-new");
    expect(b.access).toBe("jt-new");
    expect(calls).toBe(1);
  });

  it("times out a stalled shared renewal and clears it for the next caller", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const stalled = new Response(new ReadableStream<Uint8Array>({ cancel }));
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(stalled)
      .mockResolvedValueOnce(jsonResponse({ token: "jt-new", refresh_token: "jrt-new" }));
    vi.stubGlobal("fetch", fetchMock);
    const first = refreshSession(jobSession(), "global");
    expect(refreshSession(jobSession(), "global")).toBe(first);
    const failure = expect(first).rejects.toThrow(/timed out.*credential renewal/i);
    await vi.advanceTimersByTimeAsync(30_000);
    await failure;
    expect(cancel).toHaveBeenCalledOnce();
    expect(stalled.body?.locked).toBe(false);
    await expect(refreshSession(jobSession(), "global")).resolves.toMatchObject({ access: "jt-new" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not spend a refresh token twice: a stale credential follows the renewal", async () => {
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls++;
        return jsonResponse({ token: "jt-new", refresh_token: "jrt-new", expires_in: 86400000 });
      }),
    );

    const first = await refreshSession(jobSession(), "global");
    expect(first.access).toBe("jt-new");
    // The same stale credential again: the spent token's renewal is reused.
    const second = await refreshSession(jobSession(), "global");
    expect(second.access).toBe("jt-new");
    expect(calls).toBe(1);
  });
});

// ── Usage device-token rotation ──────────────────────────────────────────

describe("usage device-token rotation", () => {
  const quotaPayload = { userQuota: { total: 100, used: 10, remaining: 90, unit: "credits" } };

  it("syncs access, refresh, and expires in auth.json when rotating a deviceChat session", async () => {
    const fetchMock = vi.fn(async (url: unknown, init?: { headers?: Record<string, string> }) => {
      const u = String(url);
      if (u.endsWith("/api/v2/quota/usage")) {
        const auth = init?.headers?.Authorization;
        if (auth === "Bearer dt-old") return jsonResponse({ message: "expired" }, 401);
        if (auth === "Bearer dt-new") return jsonResponse(quotaPayload);
      }
      if (u.endsWith("/api/v1/deviceToken/refresh")) {
        return jsonResponse({ token: "dt-new", refresh_token: "drt-new", expires_in: 7200 });
      }
      throw new Error(`unexpected fetch ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const oldExpires = Date.now() - 1000;
    const session = jobSession({
      access: "dt-old",
      refresh: "drt-old",
      expires: oldExpires,
      deviceToken: "dt-old",
      deviceRefresh: "drt-old",
      deviceChat: true,
    });

    const usage = await fetchQoderUsageForMode(session, "global");
    expect(usage.summary).toBe("90.00 credits remaining");

    const persisted = getCachedCredentials("", "qoder");
    expect(persisted).toMatchObject({
      access: "dt-new",
      refresh: "drt-new",
      deviceToken: "dt-new",
      deviceRefresh: "drt-new",
      deviceChat: true,
    });
    expect(persisted?.expires).toBeGreaterThan(oldExpires);
  });

  it("shares one in-flight renewal between usage and chat for a deviceChat session", async () => {
    let refreshCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown, init?: { headers?: Record<string, string> }) => {
        const u = String(url);
        if (u.endsWith("/api/v2/quota/usage")) {
          return init?.headers?.Authorization === "Bearer dt-new"
            ? jsonResponse(quotaPayload)
            : jsonResponse({ message: "expired" }, 401);
        }
        if (u.endsWith("/api/v1/deviceToken/refresh")) {
          refreshCalls++;
          await new Promise((resolve) => setTimeout(resolve, 10));
          return jsonResponse({ token: "dt-new", refresh_token: "drt-new", expires_in: 3600 });
        }
        throw new Error(`unexpected fetch ${u}`);
      }),
    );

    const session = jobSession({
      access: "dt-old",
      refresh: "drt-old",
      deviceToken: "dt-old",
      deviceRefresh: "drt-old",
      deviceChat: true,
    });

    const [usage, chatRenewed] = await Promise.all([
      fetchQoderUsageForMode(session, "global"),
      refreshSession(session, "global"),
    ]);

    expect(usage.summary).toBe("90.00 credits remaining");
    expect(chatRenewed.access).toBe("dt-new");
    expect(chatRenewed.refresh).toBe("drt-new");
    expect(refreshCalls).toBe(1);

    // A later chat refresh with the already-spent token reuses the renewal instead of double-spending.
    const followUp = await refreshSession(session, "global");
    expect(followUp.access).toBe("dt-new");
    expect(refreshCalls).toBe(1);
  });

  it("throws SignInGone when a deviceChat device refresh is refused", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ message: "expired" }, 401)),
    );

    const session = jobSession({
      access: "dt-old",
      refresh: "drt-old",
      deviceToken: "dt-old",
      deviceRefresh: "drt-old",
      deviceChat: true,
    });

    await expect(fetchQoderUsageForMode(session, "global")).rejects.toBeInstanceOf(SignInGone);
  });

  it("rotates only deviceToken/deviceRefresh behind a single-flight lock for job-token sessions", async () => {
    let refreshCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown, init?: { headers?: Record<string, string> }) => {
        const u = String(url);
        if (u.endsWith("/api/v2/quota/usage")) {
          return init?.headers?.Authorization === "Bearer dt-new"
            ? jsonResponse(quotaPayload)
            : jsonResponse({ message: "expired" }, 401);
        }
        if (u.endsWith("/api/v1/deviceToken/refresh")) {
          refreshCalls++;
          await new Promise((resolve) => setTimeout(resolve, 10));
          return jsonResponse({ token: "dt-new", refresh_token: "drt-new", expires_in: 3600 });
        }
        throw new Error(`unexpected fetch ${u}`);
      }),
    );

    const session = jobSession({
      access: "jt-live",
      refresh: "jrt-live",
      deviceToken: "dt-old",
      deviceRefresh: "drt-old",
    });

    const [a, b] = await Promise.all([
      fetchQoderUsageForMode(session, "global"),
      fetchQoderUsageForMode(session, "global"),
    ]);

    expect(a.summary).toBe("90.00 credits remaining");
    expect(b.summary).toBe("90.00 credits remaining");
    expect(refreshCalls).toBe(1);

    const persisted = getCachedCredentials("", "qoder");
    expect(persisted).toMatchObject({
      access: "jt-live",
      refresh: "jrt-live",
      deviceToken: "dt-new",
      deviceRefresh: "drt-new",
    });

    // Follow-up caller with a newer job token and stale deviceRefresh follows spent cache without clobbering access.
    const newerJob = jobSession({
      access: "jt-newer",
      refresh: "jrt-newer",
      deviceToken: "dt-old",
      deviceRefresh: "drt-old",
    });
    const reused = await refreshDeviceToken(newerJob, "global");
    expect(reused.access).toBe("jt-newer");
    expect(reused.refresh).toBe("jrt-newer");
    expect(reused.deviceToken).toBe("dt-new");
    expect(reused.deviceRefresh).toBe("drt-new");
    expect(refreshCalls).toBe(1);
  });

  it("keeps the account-page refusal error for job-token sessions when device refresh is refused", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ message: "expired" }, 401)),
    );

    const session = jobSession({
      access: "jt-live",
      refresh: "jrt-live",
      deviceToken: "dt-old",
      deviceRefresh: "drt-old",
    });

    const err = await fetchQoderUsageForMode(session, "global").catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(SignInGone);
    expect(err).toMatchObject({ refused: true });
    expect((err as Error).message).toContain("chat still works");
  });

  it("lets an aborted usage caller stop waiting without cancelling the shared renewal", async () => {
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let refreshCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown, init?: { headers?: Record<string, string> }) => {
        const u = String(url);
        if (u.endsWith("/api/v2/quota/usage")) {
          return init?.headers?.Authorization === "Bearer dt-new"
            ? jsonResponse(quotaPayload)
            : jsonResponse({ message: "expired" }, 401);
        }
        if (u.endsWith("/api/v1/deviceToken/refresh")) {
          refreshCalls++;
          await refreshGate;
          return jsonResponse({ token: "dt-new", refresh_token: "drt-new", expires_in: 3600 });
        }
        throw new Error(`unexpected fetch ${u}`);
      }),
    );

    const session = jobSession({
      access: "dt-old",
      refresh: "drt-old",
      deviceToken: "dt-old",
      deviceRefresh: "drt-old",
      deviceChat: true,
    });
    const controller = new AbortController();
    const abortedUsage = fetchQoderUsageForMode(session, "global", controller.signal);
    const chatRenewal = refreshSession(session, "global");

    await Promise.resolve();
    controller.abort(new Error("caller aborted"));
    await expect(abortedUsage).rejects.toThrow("caller aborted");

    releaseRefresh();
    const renewed = await chatRenewal;
    expect(renewed.access).toBe("dt-new");
    expect(refreshCalls).toBe(1);
  });
});
