import { basename } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AttemptFinishReport,
  clearTelemetrySessionCache,
  reportAskFinish,
  reportAttemptFinish,
  reportBusinessFinish,
  reportSessionStart,
} from "../protocol/telemetry.js";
import { getQoderBaseUrl, getQoderChatBaseUrl } from "../region.js";

/**
 * The official CLI's usage reporting, decoded from its captured traffic
 * (@qoder-ai/qodercli 1.1.104): one CloudEvents ai.session per invocation,
 * and one ask/business finish pair per chat POST.
 */

const CUSTOM = "_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!";
const STANDARD = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Reverse the Qoder body encoding and parse the finish payload's inner JSON. */
function decodeFinishPayload(init: RequestInit | undefined): Record<string, unknown> {
  const encoded = Buffer.from(init?.body as Uint8Array).toString("utf8");
  const rearranged = [...encoded]
    .map((character) => (character === "$" ? "=" : STANDARD[CUSTOM.indexOf(character)] || character))
    .join("");
  const third = Math.floor(rearranged.length / 3);
  const base64 =
    rearranged.slice(rearranged.length - third) +
    rearranged.slice(third, rearranged.length - third) +
    rearranged.slice(0, third);
  const outer = JSON.parse(Buffer.from(base64, "base64").toString("utf8")) as {
    payload: string;
    encodeVersion: string;
  };
  expect(outer.encodeVersion).toBe("1");
  return JSON.parse(outer.payload) as Record<string, unknown>;
}

function finishReport(overrides: Partial<AttemptFinishReport> = {}): AttemptFinishReport {
  return {
    mode: "global",
    modelKey: "qfmodel",
    requestSetID: "e648b883-03bb-4bae-ad6f-d172fb922b81",
    sessionID: "6e332521-a926-4d0d-87d7-2caad41aa436",
    userID: "01a027d8-3149-7495-b8b7-9c494ad98c24",
    accessToken: "fake",
    name: "Test User",
    email: "test@example.com",
    machineID: "test-machine",
    businessBeginAt: 1796292752419,
    businessName: "Reply with",
    stage: "complete",
    timeConsumedMs: 506517,
    ...overrides,
  };
}

describe("telemetry", () => {
  const originalFetch = globalThis.fetch;
  const originalFlag = process.env.QODER_DISABLE_TELEMETRY;

  beforeEach(() => {
    delete process.env.QODER_DISABLE_TELEMETRY;
    clearTelemetrySessionCache();
    globalThis.fetch = vi.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearTelemetrySessionCache();
    if (originalFlag === undefined) delete process.env.QODER_DISABLE_TELEMETRY;
    else process.env.QODER_DISABLE_TELEMETRY = originalFlag;
    vi.restoreAllMocks();
  });

  it("reports one ai.session event per session", async () => {
    await reportSessionStart({
      mode: "global",
      sessionID: "6e332521-a926-4d0d-87d7-2caad41aa436",
      startedAtMs: 1796292752335,
      accessToken: "fake",
    });

    const calls = vi.mocked(globalThis.fetch).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe(`${getQoderBaseUrl("global")}sash/api/v1/metrics/events`);
    const init = calls[0][1] as RequestInit;
    expect(init.headers).toEqual(
      expect.objectContaining({
        Authorization: "Bearer fake",
        "Cosy-ClientType": "5",
        "Cosy-Version": expect.stringMatching(/^\d+\.\d+\.\d+$/),
      }),
    );
    expect((init.headers as Record<string, string>)["X-Request-ID"]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    const body = JSON.parse(init.body as string) as {
      type: string;
      dataschema: string;
      data: Record<string, unknown>;
    };
    expect(body.type).toBe("ai.session");
    expect(body.dataschema).toBe("urn:qoder:metrics:ai.session:v1");
    expect(body.data["session.id"]).toBe("6e332521-a926-4d0d-87d7-2caad41aa436");
    expect(body.data["qoder.session.started_at_ms"]).toBe(1796292752335);
    expect(body.data["qoder.client.product"]).toBe("cli");
    expect(body.data["qoder.workspace.name"]).toBe(basename(process.cwd()));
    expect(body.data["qoder.workspace.id"]).toMatch(/^[0-9a-f]{64}$/);

    // The same session reports once; a different session reports again.
    await reportSessionStart({
      mode: "global",
      sessionID: "6e332521-a926-4d0d-87d7-2caad41aa436",
      startedAtMs: 1796292752335,
      accessToken: "fake",
    });
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1);
    await reportSessionStart({
      mode: "global",
      sessionID: "other-session",
      startedAtMs: 1796292752335,
      accessToken: "fake",
    });
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(2);
  });

  it("reports ask finish with the attempt's duration", async () => {
    await reportAskFinish(finishReport());

    const calls = vi.mocked(globalThis.fetch).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe(`${getQoderChatBaseUrl("global")}algo/api/v2/service/ask/finish`);
    const payload = decodeFinishPayload(calls[0][1] as RequestInit);
    expect(payload).toEqual({
      model_key: "qfmodel",
      request_set_id: "e648b883-03bb-4bae-ad6f-d172fb922b81",
      user_id: "01a027d8-3149-7495-b8b7-9c494ad98c24",
      time_consumed: 506517,
    });
    const headers = (calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers).toEqual(
      expect.objectContaining({
        "Cosy-Scene": "assistant",
        "Cosy-Business-Product": "cli",
        "Login-Version": "v2",
      }),
    );
  });

  it("reports business finish with the business block and stage", async () => {
    await reportBusinessFinish(finishReport({ stage: "abort" }));

    const calls = vi.mocked(globalThis.fetch).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe(`${getQoderChatBaseUrl("global")}algo/api/v2/service/business/finish`);
    const payload = decodeFinishPayload(calls[0][1] as RequestInit);
    expect(payload.event_type).toBe("BUSINESS_FINISH");
    const eventData = payload.event_data as { session_id: string; business: Record<string, unknown> };
    expect(eventData.session_id).toBe("6e332521-a926-4d0d-87d7-2caad41aa436");
    expect(eventData.business.id).toBe("e648b883-03bb-4bae-ad6f-d172fb922b81");
    expect(eventData.business.model_key).toBe("qfmodel");
    expect(eventData.business.begin_at).toBe(1796292752419);
    expect(eventData.business.stage).toBe("abort");
    expect(eventData.business.name).toBe("Reply with");
    expect(eventData.business.end_at as number).toBeGreaterThanOrEqual(1796292752419);
  });

  it("reports both finish calls for one attempt", async () => {
    await reportAttemptFinish(finishReport());
    const urls = vi.mocked(globalThis.fetch).mock.calls.map((call) => call[0] as string);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("ask/finish");
    expect(urls[1]).toContain("business/finish");
  });

  it("never throws when the telemetry endpoint is down", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    await expect(
      reportSessionStart({
        mode: "global",
        sessionID: "s1",
        startedAtMs: 1,
        accessToken: "fake",
      }),
    ).resolves.toBeUndefined();
    await expect(reportAttemptFinish(finishReport())).resolves.toBeUndefined();
  });

  it("stays silent when disabled or credential-less", async () => {
    process.env.QODER_DISABLE_TELEMETRY = "1";
    await reportSessionStart({
      mode: "global",
      sessionID: "s1",
      startedAtMs: 1,
      accessToken: "fake",
    });
    await reportAttemptFinish(finishReport());
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();

    delete process.env.QODER_DISABLE_TELEMETRY;
    await reportSessionStart({ mode: "global", sessionID: "s1", startedAtMs: 1, accessToken: "" });
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
