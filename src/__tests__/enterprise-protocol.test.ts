import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  Api,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Context,
  Model,
  OAuthCredentials,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearQoderAuthMemCache, saveCredentialsToAuthFile } from "../auth/oauth.js";
import { credentialsFromPat, fetchUserInfo, parseOrganization } from "../auth/pat.js";
import { normalizeSession } from "../auth/session.js";
import {
  clearQoderModelsMemCache,
  getCachedModelConfig,
  getCachedModels,
  type QoderModelDef,
  updateQoderModelsCache,
} from "../catalog.js";
import { buildAuthHeaders } from "../cosy.js";
import { isEnterpriseEnabled, registerQoderEnterpriseProvider } from "../enterprise/index.js";
import { ENTERPRISE_PROVIDER_ID, enterpriseModelsForProvider, selectEnterpriseModels } from "../enterprise/models.js";
import { streamQoder } from "../protocol/stream.js";
import { loadLiveFixture } from "./live-fixture.js";

// ── parseOrganization ──────────────────────────────────────────────────────

describe("parseOrganization", () => {
  it("reads flat organization_id / organization_name", () => {
    expect(parseOrganization({ organization_id: "org-1", organization_name: "Acme" })).toEqual({
      organizationId: "org-1",
      organizationName: "Acme",
    });
  });

  it("reads a nested organization object", () => {
    expect(parseOrganization({ organization: { id: "org-2", name: "Beta" } })).toEqual({
      organizationId: "org-2",
      organizationName: "Beta",
    });
  });

  it("returns empty strings for a personal account", () => {
    expect(parseOrganization({ id: "u-1", email: "a@b.c", name: "A" })).toEqual({
      organizationId: "",
      organizationName: "",
    });
  });

  it("ignores non-string values and trims whitespace", () => {
    expect(parseOrganization({ organization_id: 42, organization_name: "  Acme  " })).toEqual({
      organizationId: "",
      organizationName: "Acme",
    });
  });
});

// ── fetchUserInfo carries the organization ─────────────────────────────────

describe("fetchUserInfo organization", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubUserinfo(body: unknown): void {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }),
      ),
    );
  }

  it("returns the organization from user info", async () => {
    stubUserinfo({ id: "u-1", email: "a@b.c", name: "A", organization_id: "org-9", organization_name: "Acme" });
    await expect(fetchUserInfo("jt-1", "global")).resolves.toEqual({
      userID: "u-1",
      email: "a@b.c",
      name: "A",
      organizationId: "org-9",
      organizationName: "Acme",
    });
  });

  it("returns empty organization fields for a personal account", async () => {
    stubUserinfo({ id: "u-1", email: "a@b.c", name: "A" });
    await expect(fetchUserInfo("jt-1", "global")).resolves.toEqual({
      userID: "u-1",
      email: "a@b.c",
      name: "A",
      organizationId: "",
      organizationName: "",
    });
  });

  it("carries the organization through a PAT exchange", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/jobToken/exchange")) {
          return new Response(
            JSON.stringify({
              token: "jt-1",
              refresh_token: "jrt-1",
              expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ id: "u-1", email: "a@b.c", name: "A", organization_id: "org-9", organization_name: "Acme" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );
    const creds = (await credentialsFromPat("pt-1", "global")) as unknown as Record<string, unknown>;
    expect(creds.organizationId).toBe("org-9");
    expect(creds.organizationName).toBe("Acme");
  });
});

// ── Session keeps the organization ─────────────────────────────────────────

describe("QoderSession organization", () => {
  it("normalizeSession preserves organization fields", () => {
    const session = normalizeSession({
      access: "jt-1",
      refresh: "jrt-1",
      userID: "u-1",
      email: "a@b.c",
      name: "A",
      machineID: "m-1",
      organizationId: "org-9",
      organizationName: "Acme",
    } as unknown as OAuthCredentials);
    expect(session.organizationId).toBe("org-9");
    expect(session.organizationName).toBe("Acme");
  });
});

// ── COSY organization headers ──────────────────────────────────────────────

describe("COSY organization headers", () => {
  const base = {
    userID: "u-1",
    authToken: "jt-1",
    name: "A",
    email: "a@b.c",
    machineID: "m-1",
  };

  it("sends the organization pair when the credential carries one", () => {
    const headers = buildAuthHeaders(null, "https://api3.qoder.sh/algo/api/v2/model/list", {
      ...base,
      organizationId: "org-9",
      organizationName: "Acme",
    });
    expect(headers["Cosy-Organization-Id"]).toBe("org-9");
    expect(headers["Cosy-Organization-Tags"]).toBe("Acme");
  });

  it("sends the empty pair without an organization (personal behaviour)", () => {
    const headers = buildAuthHeaders(null, "https://api3.qoder.sh/algo/api/v2/model/list", base);
    expect(headers["Cosy-Organization-Id"]).toBe("");
    expect(headers["Cosy-Organization-Tags"]).toBe("");
  });
});

// ── Enterprise model selection ─────────────────────────────────────────────

describe("enterprise model selection", () => {
  const cachePath = () => join(process.env.HOME as string, ".pi", "agent", "qoder-models-cache.json");

  function modelDef(id: string, name: string): QoderModelDef {
    return {
      id,
      name,
      api: "qoder-api",
      provider: "qoder",
      baseUrl: "https://api3.qoder.sh/",
      reasoning: false,
      supportsEffort: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 131072,
    };
  }

  function seedModelCache(withOrg: boolean): void {
    clearQoderModelsMemCache();
    mkdirSync(join(process.env.HOME as string, ".pi", "agent"), { recursive: true });
    const models = withOrg
      ? [
          modelDef("UltraOrg", "Ultra Org"),
          modelDef("FastPersonal", "Fast Personal"),
          modelDef("NoSource", "No Source"),
        ]
      : [modelDef("FastPersonal", "Fast Personal"), modelDef("NoSource", "No Source")];
    const configs: Record<string, Record<string, unknown>> = {
      FastPersonal: { key: "fast", display_name: "Fast Personal", source: "personal", enable: true },
      NoSource: { key: "nosrc", display_name: "No Source", enable: true },
    };
    if (withOrg) {
      // Cached shape of a real byok_enterprise entry, as updateQoderModelsCache
      // stores it: mode-<hex> key, format and server_scene kept as served.
      configs.UltraOrg = {
        key: "mode-0123abcd",
        display_name: "Ultra Org",
        source: "organization",
        enable: true,
        format: "responses",
        server_scene: "byok_enterprise",
      };
    }
    writeFileSync(cachePath(), JSON.stringify({ updatedAt: Date.now(), models, configs }), "utf-8");
    clearQoderModelsMemCache();
  }

  it("selects only source=organization models from the shared cache", () => {
    seedModelCache(true);
    const selected = selectEnterpriseModels(
      [modelDef("UltraOrg", "Ultra Org"), modelDef("FastPersonal", "Fast Personal"), modelDef("NoSource", "No Source")],
      "global",
    );
    expect(selected.map((m) => m.id)).toEqual(["UltraOrg"]);
  });

  it("lists the organization models as qoder-enterprise models", () => {
    seedModelCache(true);
    const models = enterpriseModelsForProvider();
    expect(models.map((m) => m.id)).toEqual(["UltraOrg"]);
    expect(models[0]?.provider).toBe("qoder-enterprise");
    expect(models[0]?.baseUrl).toBe("https://api3.qoder.sh/");
  });

  it("lists nothing when the cache has no organization models", () => {
    seedModelCache(false);
    expect(enterpriseModelsForProvider()).toEqual([]);
  });
});

// ── Catalog merge: byok_enterprise ─────────────────────────────────────────
//
// Measured on an organization account (2026-12-14): /model/list puts the
// source=organization entries in the top-level `byok_enterprise` array
// (with an empty `byok_enterprise_multimodal` beside it), not in the chat
// scene, which holds only personal system models. updateQoderModelsCache
// must merge that array or qoder-enterprise lists 0 models.

describe("enterprise catalog merge (byok_enterprise)", () => {
  const cachePath = () => join(process.env.HOME as string, ".pi", "agent", "qoder-models-cache.json");

  const personalEntry = { key: "fast", display_name: "Fast Personal", source: "system", enable: true };
  const orgEntry = {
    key: "mode-0123abcd",
    display_name: "Ultra Org",
    source: "organization",
    enable: true,
    format: "responses",
    server_scene: "byok_enterprise",
    is_reasoning: true,
    context_config: {
      "200K": { token_count: 200_000, is_default: true },
      "400K": { token_count: 400_000 },
    },
  };
  const secondOrgEntry = {
    key: "mode-4567efab",
    display_name: "Second Org",
    source: "organization",
    enable: true,
    format: "openai",
    server_scene: "byok_enterprise",
  };

  beforeEach(() => {
    clearQoderModelsMemCache();
    rmSync(cachePath(), { force: true });
    clearQoderModelsMemCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubModelList(body: unknown): void {
    // URL-aware: updateQoderModelsCache first refreshes the COSY version
    // from repo.qoder.com; that call must not consume the catalog fixture.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown) =>
        String(url).includes("repo.qoder.com")
          ? new Response("[]", { status: 200 })
          : new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }),
      ),
    );
  }

  it("merges byok_enterprise organization entries into the cache", async () => {
    stubModelList({
      chat: [personalEntry],
      byok_enterprise: [orgEntry, secondOrgEntry],
      byok_enterprise_multimodal: [],
    });

    await updateQoderModelsCache("jt-1", "u-1", "A", "a@b.c", "global");

    const models = getCachedModels("global");
    expect(models.map((m) => m.id)).toEqual(["FastPersonal", "UltraOrg", "SecondOrg"]);
    // Same per-entry handling as chat entries: reasoning and the largest
    // advertised context window carry over.
    expect(models.find((m) => m.id === "UltraOrg")?.reasoning).toBe(true);
    expect(models.find((m) => m.id === "UltraOrg")?.contextWindow).toBe(400_000);
    // Stored as served, no invented fields.
    const cache = JSON.parse(readFileSync(cachePath(), "utf-8"));
    expect(cache.configs.UltraOrg).toEqual(orgEntry);
    expect(cache.configs.SecondOrg).toEqual(secondOrgEntry);
    expect(getCachedModelConfig("UltraOrg", "global")).toMatchObject({
      key: "mode-0123abcd",
      source: "organization",
      format: "responses",
      server_scene: "byok_enterprise",
    });
    expect(selectEnterpriseModels(models, "global").map((m) => m.id)).toEqual(["UltraOrg", "SecondOrg"]);
    expect(enterpriseModelsForProvider().map((m) => m.id)).toEqual(["UltraOrg", "SecondOrg"]);
  });

  it("dedupes by model id with the chat entry winning", async () => {
    stubModelList({
      chat: [{ key: "shared", display_name: "Shared Model", source: "system", enable: true }],
      byok_enterprise: [
        {
          key: "mode-89abcdef",
          display_name: "Shared Model",
          source: "organization",
          enable: true,
          format: "openai",
          server_scene: "byok_enterprise",
        },
        orgEntry,
      ],
    });

    await updateQoderModelsCache("jt-1", "u-1", "A", "a@b.c", "global");

    const models = getCachedModels("global");
    expect(models.map((m) => m.id)).toEqual(["SharedModel", "UltraOrg"]);
    expect(getCachedModelConfig("SharedModel", "global")).toMatchObject({ key: "shared", source: "system" });
    expect(selectEnterpriseModels(models, "global").map((m) => m.id)).toEqual(["UltraOrg"]);
  });

  it("caches organization entries even when the chat scene is empty", async () => {
    stubModelList({ chat: [], byok_enterprise: [orgEntry], byok_enterprise_multimodal: [] });

    await updateQoderModelsCache("jt-1", "u-1", "A", "a@b.c", "global");

    const models = getCachedModels("global");
    expect(models.map((m) => m.id)).toEqual(["UltraOrg"]);
    expect(selectEnterpriseModels(models, "global").map((m) => m.id)).toEqual(["UltraOrg"]);
  });
});

// ── Registration ───────────────────────────────────────────────────────────

describe("registerQoderEnterpriseProvider", () => {
  const patEnvNames = ["QODER_API_KEY", "QODER_PERSONAL_ACCESS_TOKEN", "QODER_PAT"];
  const savedPatEnvs: Record<string, string | undefined> = {};
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    for (const name of patEnvNames) {
      savedPatEnvs[name] = process.env[name];
      delete process.env[name];
    }
    clearQoderAuthMemCache();
    // Reuse the seeded cache from the selection suite's shape.
    clearQoderModelsMemCache();
    mkdirSync(join(process.env.HOME as string, ".pi", "agent"), { recursive: true });
    writeFileSync(
      join(process.env.HOME as string, ".pi", "agent", "qoder-models-cache.json"),
      JSON.stringify({
        updatedAt: Date.now(),
        models: [
          {
            id: "UltraOrg",
            name: "Ultra Org",
            api: "qoder-api",
            provider: "qoder",
            baseUrl: "https://api3.qoder.sh/",
            reasoning: false,
            supportsEffort: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200_000,
            maxTokens: 131072,
          },
          {
            id: "FastPersonal",
            name: "Fast Personal",
            api: "qoder-api",
            provider: "qoder",
            baseUrl: "https://api3.qoder.sh/",
            reasoning: false,
            supportsEffort: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200_000,
            maxTokens: 131072,
          },
        ],
        configs: {
          UltraOrg: {
            key: "mode-0123abcd",
            display_name: "Ultra Org",
            source: "organization",
            enable: true,
            format: "responses",
            server_scene: "byok_enterprise",
          },
          FastPersonal: { key: "fast", display_name: "Fast Personal", source: "personal", enable: true },
        },
      }),
      "utf-8",
    );
    clearQoderModelsMemCache();
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(savedPatEnvs)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    globalThis.fetch = originalFetch;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("registers qoder-enterprise with only the organization models", async () => {
    const registerProvider = vi.fn();
    const registerCommand = vi.fn();
    const pi = { registerProvider, registerCommand } as unknown as ExtensionAPI;

    const ok = await registerQoderEnterpriseProvider(pi);

    expect(ok).toBe(true);
    expect(registerProvider).toHaveBeenCalledTimes(1);
    const [providerID, config] = registerProvider.mock.calls[0] as [
      string,
      { api: string; baseUrl: string; models: Array<{ id: string; provider: string }> },
    ];
    expect(providerID).toBe(ENTERPRISE_PROVIDER_ID);
    expect(config.api).toBe("qoder-api");
    expect(config.baseUrl).toBe("https://api3.qoder.sh/");
    expect(config.models.map((m) => m.id)).toEqual(["UltraOrg"]);
    expect(config.models.every((m) => m.provider === "qoder-enterprise")).toBe(true);
    expect(registerCommand).toHaveBeenCalledWith(
      "qoder-enterprise-refresh",
      expect.objectContaining({ description: expect.stringContaining("organization") }),
    );
  });

  it("is gated by PI_PROVIDER_QODER_ENTERPRISE=1", () => {
    vi.stubEnv("PI_PROVIDER_QODER_ENTERPRISE", "1");
    expect(isEnterpriseEnabled()).toBe(true);
    vi.stubEnv("PI_PROVIDER_QODER_ENTERPRISE", "0");
    expect(isEnterpriseEnabled()).toBe(false);
    vi.unstubAllEnvs();
    expect(isEnterpriseEnabled()).toBe(false);
  });
});

// ── The organization pair on the wire ───────────────────────────────────────

describe("enterprise chat carries the organization", () => {
  const originalFetch = globalThis.fetch;
  const SUCCESS_SSE = loadLiveFixture("global").interactions.chat.response.body as string;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.unstubAllGlobals();
  });

  function seedOrgCache(): void {
    clearQoderModelsMemCache();
    mkdirSync(join(process.env.HOME as string, ".pi", "agent"), { recursive: true });
    writeFileSync(
      join(process.env.HOME as string, ".pi", "agent", "qoder-models-cache.json"),
      JSON.stringify({
        updatedAt: Date.now(),
        models: [
          {
            id: "UltraOrg",
            name: "Ultra Org",
            api: "qoder-api",
            provider: "qoder",
            baseUrl: "https://api3.qoder.sh/",
            reasoning: false,
            supportsEffort: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200_000,
            maxTokens: 131072,
          },
          {
            id: "FastPersonal",
            name: "Fast Personal",
            api: "qoder-api",
            provider: "qoder",
            baseUrl: "https://api3.qoder.sh/",
            reasoning: false,
            supportsEffort: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200_000,
            maxTokens: 131072,
          },
        ],
        configs: {
          UltraOrg: {
            key: "mode-0123abcd",
            display_name: "Ultra Org",
            source: "organization",
            enable: true,
            format: "responses",
            server_scene: "byok_enterprise",
          },
          FastPersonal: { key: "fast", display_name: "Fast Personal", source: "personal", enable: true },
        },
      }),
      "utf-8",
    );
    clearQoderModelsMemCache();
  }

  function makeContext(): Context {
    return { systemPrompt: "test", messages: [{ role: "user", content: "hi" }], tools: [] } as unknown as Context;
  }

  async function consume(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
    const events: AssistantMessageEvent[] = [];
    for await (const ev of stream) {
      events.push(ev);
      if (ev.type === "done" || ev.type === "error") break;
    }
    return events;
  }

  it("sends the organization pair on enterprise chat requests", async () => {
    clearQoderAuthMemCache();
    seedOrgCache();
    saveCredentialsToAuthFile(ENTERPRISE_PROVIDER_ID, {
      type: "oauth",
      access: "jt-ent",
      refresh: "jrt-ent",
      expires: Date.now() + 3_600_000,
      userID: "u-1",
      email: "a@b.c",
      name: "A",
      machineID: "m-1",
      organizationId: "org-123",
      organizationName: "Acme",
    } as unknown as OAuthCredentials);

    const seen: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      seen.push({ url, init });
      return new Response(SUCCESS_SSE, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;

    const model = { id: "UltraOrg", api: "qoder-api" as Api, provider: "qoder-enterprise" } as Model<Api>;
    const events = await consume(streamQoder(model, makeContext(), { apiKey: "jt-ent" }));
    expect(events.find((e) => e.type === "done")).toBeDefined();

    const chat = seen.find((c) => c.url.includes("agent_chat_generation"));
    expect(chat).toBeDefined();
    const headers = chat?.init?.headers as Record<string, string>;
    expect(headers["Cosy-Organization-Id"]).toBe("org-123");
    expect(headers["Cosy-Organization-Tags"]).toBe("Acme");
  });

  it("keeps the organization pair empty on personal chat requests", async () => {
    clearQoderAuthMemCache();
    seedOrgCache();
    saveCredentialsToAuthFile("qoder", {
      type: "oauth",
      access: "jt-personal",
      refresh: "jrt-personal",
      expires: Date.now() + 3_600_000,
      userID: "u-1",
      email: "a@b.c",
      name: "A",
      machineID: "m-1",
    } as unknown as OAuthCredentials);

    const seen: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      seen.push({ url, init });
      return new Response(SUCCESS_SSE, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;

    const model = { id: "FastPersonal", api: "qoder-api" as Api, provider: "qoder" } as Model<Api>;
    const events = await consume(streamQoder(model, makeContext(), { apiKey: "jt-personal" }));
    expect(events.find((e) => e.type === "done")).toBeDefined();

    const chat = seen.find((c) => c.url.includes("agent_chat_generation"));
    expect(chat).toBeDefined();
    const headers = chat?.init?.headers as Record<string, string>;
    expect(headers["Cosy-Organization-Id"]).toBe("");
    expect(headers["Cosy-Organization-Tags"]).toBe("");
  });
});
