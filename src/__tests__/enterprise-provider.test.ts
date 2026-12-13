import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isEnterpriseEnabled, MISSING_SDK_HINT, registerQoderEnterpriseProvider } from "../enterprise/index.js";
import {
  cachedEnterpriseModels,
  fetchEnterpriseModels,
  getSdkModelId,
  isEnterpriseCacheStale,
  refreshEnterpriseModels,
  selectEnterpriseModels,
  shutdownDaemonWhenIdle,
  toEnterpriseModels,
  trackEnterpriseTurn,
} from "../enterprise/models.js";
import { type QoderAgentSdk, type SdkModelInfo, setSdkForTests } from "../enterprise/sdk.js";

const cachePath = () => join(process.env.HOME as string, ".pi", "agent", "qoder-enterprise-models-cache.json");
const writeCache = (updatedAt: number, infos: SdkModelInfo[]): void =>
  writeFileSync(cachePath(), JSON.stringify({ updatedAt, infos }));

const organization = (overrides: Partial<SdkModelInfo> = {}): SdkModelInfo => ({
  modelId: "mode-1",
  displayName: "Ultra",
  source: "organization",
  ...overrides,
});

function fakeSdk(models: SdkModelInfo[][] | Error) {
  const daemon = {
    accountInfo: vi.fn(async () => ({ uid: "u1" })),
    getModels: vi.fn(async () => {
      if (models instanceof Error) throw models;
      return models.length > 1 ? (models.shift() as SdkModelInfo[]) : (models[0] as SdkModelInfo[]);
    }),
  };
  const sdk = {
    startDaemon: vi.fn(async () => daemon),
    shutdownDaemon: vi.fn(async () => {}),
    qodercliAuth: () => ({ type: "qodercli" }),
  } as unknown as QoderAgentSdk;
  return { sdk, daemon };
}

afterEach(() => {
  rmSync(cachePath(), { force: true });
  setSdkForTests(null);
  delete process.env.PI_CODING_AGENT_DIR;
  delete process.env.PI_PROVIDER_QODER_ENTERPRISE;
  vi.restoreAllMocks();
});

describe("enterprise model catalog", () => {
  it("keeps enabled organization models once each", () => {
    rmSync(cachePath(), { force: true });
    const selected = selectEnterpriseModels([
      organization(),
      organization({ modelId: "mode-1" }),
      organization({ modelId: "mode-2", source: "personal" }),
      organization({ modelId: "mode-3", isEnabled: false }),
      organization({ modelId: "" }),
    ]);

    expect(selected.map((info) => info.modelId)).toEqual(["mode-1"]);
  });

  it("derives readable ids and remembers the runtime id behind each", () => {
    const models = toEnterpriseModels([
      organization({ modelId: "mode-1", displayName: "Qwen4-Max", isVl: true, availableContextWindows: [1000] }),
      organization({ modelId: "mode-2", displayName: "旗舰版" }),
      organization({ modelId: "mode-3", displayName: "Qwen4-Max" }),
    ]);

    expect(models.map((model) => model.id)).toEqual(["qwen4-max", "mode-2", "mode-3"]);
    expect(models[0]).toMatchObject({
      name: "Qwen4-Max",
      provider: "qoder-enterprise",
      reasoning: false,
      input: ["text", "image"],
      contextWindow: 200_000,
    });
    expect(getSdkModelId("qwen4-max")).toBe("mode-1");
    expect(getSdkModelId("unknown")).toBe("unknown");
  });

  it("reads models from the cache and reports when it is stale", () => {
    expect(cachedEnterpriseModels()).toEqual([]);
    expect(isEnterpriseCacheStale()).toBe(true);

    writeCache(Date.now(), [organization()]);
    expect(cachedEnterpriseModels().map((model) => model.id)).toEqual(["ultra"]);
    expect(isEnterpriseCacheStale()).toBe(false);

    writeCache(Date.now() - 2 * 60 * 60 * 1000, [organization()]);
    expect(isEnterpriseCacheStale()).toBe(true);
  });
});

describe("fetchEnterpriseModels", () => {
  it("waits for the account, retries an empty answer and always stops the daemon", async () => {
    vi.useFakeTimers();
    const { sdk, daemon } = fakeSdk([[], [], [organization({ modelId: "mode-9" })]]);

    const pending = fetchEnterpriseModels(sdk);
    await vi.runAllTimersAsync();
    const infos = await pending;

    expect(infos.map((info) => info.modelId)).toEqual(["mode-9"]);
    expect(daemon.accountInfo).toHaveBeenCalledOnce();
    expect(daemon.getModels).toHaveBeenCalledTimes(3);
    expect(sdk.shutdownDaemon).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it("stops the daemon when the account lookup fails", async () => {
    const error = new Error("not logged in");
    const { sdk } = fakeSdk(error);

    await expect(fetchEnterpriseModels(sdk)).rejects.toThrow("not logged in");
    expect(sdk.shutdownDaemon).toHaveBeenCalledOnce();
  });
});

describe("daemon shutdown", () => {
  it("keeps the daemon running while a turn is streaming, and stops it once idle", async () => {
    const { sdk } = fakeSdk([[organization()]]);

    await trackEnterpriseTurn(async () => {
      await fetchEnterpriseModels(sdk);
      expect(sdk.shutdownDaemon).not.toHaveBeenCalled();
    });
    expect(sdk.shutdownDaemon).not.toHaveBeenCalled();

    await shutdownDaemonWhenIdle(sdk);
    expect(sdk.shutdownDaemon).toHaveBeenCalledOnce();
  });

  it("releases the turn when the stream fails", async () => {
    const { sdk } = fakeSdk([]);

    await expect(trackEnterpriseTurn(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await shutdownDaemonWhenIdle(sdk);
    expect(sdk.shutdownDaemon).toHaveBeenCalledOnce();
  });
});

describe("refreshEnterpriseModels", () => {
  it("returns the cache without starting the runtime when offline", async () => {
    writeCache(Date.now(), [organization({ modelId: "mode-cached" })]);
    const { sdk } = fakeSdk(new Error("unused"));

    const models = await refreshEnterpriseModels(sdk, false);

    expect(models.map((model) => model.id)).toEqual(["ultra"]);
    expect(getSdkModelId("ultra")).toBe("mode-cached");
    expect(sdk.startDaemon).not.toHaveBeenCalled();
  });

  it("caches a live answer and falls back to the cache on failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { sdk } = fakeSdk([[organization({ modelId: "mode-live" })]]);
    await refreshEnterpriseModels(sdk, true);
    expect(JSON.parse(readFileSync(cachePath(), "utf8"))).toMatchObject({ infos: [{ modelId: "mode-live" }] });

    const { sdk: failing } = fakeSdk(new Error("offline"));
    const models = await refreshEnterpriseModels(failing, true);
    expect(models.map((model) => model.id)).toEqual(["ultra"]);
    expect(getSdkModelId("ultra")).toBe("mode-live");
  });
});

describe("registerQoderEnterpriseProvider", () => {
  function fakePi() {
    const pi = {
      registerProvider: vi.fn(),
      registerCommand: vi.fn(),
      on: vi.fn(),
    };
    return { pi: pi as unknown as ExtensionAPI, spies: pi };
  }

  it("is enabled only by its environment variable", () => {
    expect(isEnterpriseEnabled()).toBe(false);
    process.env.PI_PROVIDER_QODER_ENTERPRISE = "1";
    expect(isEnterpriseEnabled()).toBe(true);
  });

  it("registers nothing and explains when the SDK is missing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    setSdkForTests(null);
    const { pi, spies } = fakePi();

    expect(await registerQoderEnterpriseProvider(pi)).toBe(false);
    expect(spies.registerProvider).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(MISSING_SDK_HINT);
  });

  it("registers the provider with cached models and its stream function", async () => {
    writeCache(Date.now(), [organization({ modelId: "mode-cached" })]);
    const { sdk } = fakeSdk([]);
    setSdkForTests(sdk);
    const { pi, spies } = fakePi();

    expect(await registerQoderEnterpriseProvider(pi)).toBe(true);

    const [providerID, config] = spies.registerProvider.mock.calls[0] as [string, ProviderConfig];
    expect(providerID).toBe("qoder-enterprise");
    expect(config.api).toBe("qoder-enterprise");
    expect(config.models).toHaveLength(1);
    expect(typeof config.streamSimple).toBe("function");
    expect(spies.registerCommand.mock.calls[0]?.[0]).toBe("qoder-enterprise-refresh");
    expect(spies.on.mock.calls[0]?.[0]).toBe("session_shutdown");
  });

  it("fetches the catalog once when there is no cache yet", async () => {
    const { sdk } = fakeSdk([[organization({ modelId: "mode-first" })]]);
    setSdkForTests(sdk);
    const { pi, spies } = fakePi();

    await registerQoderEnterpriseProvider(pi);
    await vi.waitFor(() => expect(spies.registerProvider).toHaveBeenCalledTimes(2));

    const [, config] = spies.registerProvider.mock.calls[1] as [string, ProviderConfig];
    expect(config.models).toHaveLength(1);
    expect(getSdkModelId("ultra")).toBe("mode-first");
  });
});
