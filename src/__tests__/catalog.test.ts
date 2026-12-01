import { describe, expect, it } from "vitest";
import {
  buildThinkingConfig,
  contextWindowFromCatalog,
  DEFAULT_CONTEXT_WINDOW,
  getCachedModelConfig,
  staticCnModels,
  staticModels,
  toQoderModelId,
  ZERO_COST,
} from "../catalog.js";

// ── staticModels ──────────────────────────────────────────────────────────

describe("staticModels", () => {
  it("is a non-empty array", () => {
    expect(Array.isArray(staticModels)).toBe(true);
    expect(staticModels.length).toBeGreaterThan(0);
  });

  it("has auto as first entry", () => {
    expect(staticModels[0].id).toBe("Auto");
  });

  it("every model has required fields", () => {
    for (const m of staticModels) {
      expect(m.id).toBeTruthy();
      expect(m.name).toBeTruthy();
      expect(m.api).toBe("qoder-api");
      expect(m.provider).toBe("qoder");
      expect(m.baseUrl).toBeTruthy();
      expect(typeof m.reasoning).toBe("boolean");
      expect(typeof m.supportsEffort).toBe("boolean");
      expect(Array.isArray(m.input)).toBe(true);
      expect(m.cost).toBe(ZERO_COST);
      expect(m.contextWindow).toBeGreaterThan(0);
      expect(m.maxTokens).toBeGreaterThan(0);
    }
  });

  it("has unique IDs", () => {
    const ids = staticModels.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("uses a 1M context window for models confirmed to support it", () => {
    // auto and efficient share the same Qoder 1M catalog family. Lite and
    // GLM-5.2 (gm51model) were removed upstream (issue #59).
    for (const key of ["auto", "efficient"]) {
      const model = staticModels.find((m) => m.upstreamKey === key);
      expect(model, key).toBeDefined();
      expect(model?.contextWindow).toBe(DEFAULT_CONTEXT_WINDOW);
      expect(model?.contextWindow).toBe(1_000_000);
    }
  });

  it("keeps kmodel at the catalog-advertised 256K window", () => {
    expect(staticModels.find((m) => m.upstreamKey === "kmodel")?.contextWindow).toBe(256000);
  });

  it("maps friendly ids to static upstream keys without raw-key aliases", () => {
    expect(getCachedModelConfig("DeepSeek-Flash", "global")?.key).toBe("dfmodel");
    expect(getCachedModelConfig("Qwen3.8-Max", "global")?.key).toBe("qmodel_38max");
    expect(getCachedModelConfig("lite", "global")).toBeNull();
    expect(getCachedModelConfig("qmodel_preview", "global")).toBeNull();
  });
});

// ── staticCnModels ────────────────────────────────────────────────────────

describe("staticCnModels", () => {
  it("is a non-empty array", () => {
    expect(Array.isArray(staticCnModels)).toBe(true);
    expect(staticCnModels.length).toBeGreaterThan(0);
  });

  it("has Auto as first entry", () => {
    expect(staticCnModels[0].id).toBe("Auto");
  });

  it("every CN model has required fields", () => {
    for (const m of staticCnModels) {
      expect(m.id).toBeTruthy();
      expect(m.name).toBeTruthy();
      expect(m.api).toBe("qoder-api");
      expect(m.api).not.toBe("qoder-cn-api");
      expect(m.provider).toBe("qoder-cn");
      expect(m.baseUrl).toContain("qoder.com.cn");
      expect(typeof m.reasoning).toBe("boolean");
      expect(typeof m.supportsEffort).toBe("boolean");
      expect(Array.isArray(m.input)).toBe(true);
      expect(m.cost).toBe(ZERO_COST);
      expect(m.contextWindow).toBeGreaterThan(0);
      expect(m.maxTokens).toBeGreaterThan(0);
    }
  });

  it("has unique IDs", () => {
    const ids = staticCnModels.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("uses friendly IDs only in both static region catalogs", () => {
    for (const model of [...staticModels, ...staticCnModels]) {
      expect(model.id).toBe(toQoderModelId(model.name));
      expect(model.id).not.toBe(model.upstreamKey);
    }
  });

  it("every CN model has a description", () => {
    for (const m of staticCnModels) {
      expect(m.description).toBeTruthy();
    }
  });

  it("does not copy global 1M onto CN models whose live catalog is smaller", () => {
    expect(staticCnModels.find((m) => m.id === "Auto")?.contextWindow).toBe(200000);
    expect(staticCnModels.find((m) => m.id === "GLM-5.2")?.contextWindow).toBe(200000);
    expect(staticCnModels.find((m) => m.id === "MiniMax-M2.7")?.contextWindow).toBe(200000);
    expect(staticCnModels.find((m) => m.id === "Kimi-K2.7-Code")?.contextWindow).toBe(256000);
  });
});

describe("contextWindowFromCatalog", () => {
  it("uses the largest advertised context_config token_count", () => {
    expect(
      contextWindowFromCatalog({
        context_config: {
          small: { token_count: 200000 },
          large: { token_count: 1000000, is_default: true },
        },
      }),
    ).toBe(1000000);
  });

  it("keeps an advertised 200K window instead of the 1M fallback", () => {
    expect(
      contextWindowFromCatalog({
        context_config: { default: { token_count: 200000, is_default: true } },
      }),
    ).toBe(200000);
  });

  it("falls back to 1M when the catalog omits context_config", () => {
    expect(contextWindowFromCatalog({ key: "lite", max_input_tokens: 180000 })).toBe(DEFAULT_CONTEXT_WINDOW);
  });
});

describe("toQoderModelId", () => {
  it("strips whitespace from catalog display names", () => {
    expect(toQoderModelId("Qwen3.8-Flash")).toBe("Qwen3.8-Flash");
    expect(toQoderModelId("Qwen 3.8 Max")).toBe("Qwen3.8Max");
    expect(toQoderModelId("DeepSeek V4 Pro")).toBe("DeepSeekV4Pro");
  });

  it("uses a stable fallback when the display name is absent", () => {
    expect(toQoderModelId()).toBe("QoderModel");
    expect(toQoderModelId("")).toBe("QoderModel");
  });
});

// ── ZERO_COST ─────────────────────────────────────────────────────────────

describe("ZERO_COST", () => {
  it("has all zero values", () => {
    expect(ZERO_COST).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it("is frozen", () => {
    expect(Object.isFrozen(ZERO_COST)).toBe(true);
  });
});

describe("buildThinkingConfig", () => {
  it("maps an effort-based model with a disabled branch", () => {
    const entry = {
      thinking_config: {
        disabled: { description: "Disable thinking" },
        enabled: {
          efforts: { high: {}, max: { is_default: true } },
          is_default: true,
        },
      },
    };
    expect(buildThinkingConfig(entry)).toEqual({
      mode: "effort",
      efforts: ["high", "max"],
      defaultLevel: "max",
      requiresEffort: false,
    });
  });

  it("marks reasoning mandatory when there is no disabled branch", () => {
    const entry = {
      thinking_config: {
        enabled: {
          efforts: { high: {}, max: { is_default: true } },
          is_default: true,
        },
      },
    };
    expect(buildThinkingConfig(entry)).toMatchObject({
      mode: "effort",
      efforts: ["high", "max"],
      defaultLevel: "max",
      requiresEffort: true,
    });
  });

  it("orders efforts least to most intensive", () => {
    const entry = {
      thinking_config: {
        enabled: {
          efforts: { xhigh: {}, high: { is_default: true }, low: {}, max: {}, medium: {} },
          is_default: true,
        },
      },
    };
    expect(buildThinkingConfig(entry)?.efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("returns undefined for toggle=only models and non-reasoning entries", () => {
    expect(buildThinkingConfig({ thinking_config: { enabled: { is_default: true } } })).toBeUndefined();
    expect(buildThinkingConfig({})).toBeUndefined();
  });
});
