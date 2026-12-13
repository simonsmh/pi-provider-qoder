import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { MAX_OUTPUT_TOKENS, ZERO_COST } from "../catalog.js";
import type { QoderAgentSdk, SdkModelInfo } from "./sdk.js";

export const ENTERPRISE_PROVIDER_ID = "qoder-enterprise";
export const ENTERPRISE_API = "qoder-enterprise" as Api;
export const ENTERPRISE_BASE_URL = "https://api2.qoder.sh/";

const CACHE_FILE = "qoder-enterprise-models-cache.json";
const CACHE_TTL_MS = 60 * 60 * 1000;
/** Floor for models whose catalog entry lists no context window. */
const MIN_CONTEXT_WINDOW = 200_000;

/** `getModels()` can answer before the daemon loaded the account. */
const MODEL_FETCH_ATTEMPTS = 5;
const MODEL_FETCH_RETRY_MS = 500;

interface ModelCache {
  updatedAt?: number;
  infos?: SdkModelInfo[];
}

/** pi model id -> the runtime's model id, which is what `query()` expects. */
const sdkModelIds = new Map<string, string>();

export type QoderEnterpriseModel = Model<Api> & { provider: typeof ENTERPRISE_PROVIDER_ID; api: typeof ENTERPRISE_API };

function getCachePath(): string {
  const home = process.env.HOME || process.env.USERPROFILE || "";
  return join(process.env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent"), CACHE_FILE);
}

function readCache(): ModelCache | null {
  const cachePath = getCachePath();
  try {
    if (!existsSync(cachePath)) return null;
    return JSON.parse(readFileSync(cachePath, "utf8")) as ModelCache;
  } catch {
    return null;
  }
}

function writeCache(infos: SdkModelInfo[]): void {
  const cachePath = getCachePath();
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, JSON.stringify({ updatedAt: Date.now(), infos }, null, 2), "utf-8");
  } catch {
    // A read-only cache only costs a refetch on the next start.
  }
}

function toModelId(displayName: string | undefined, fallback: string): string {
  const slug = (displayName ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || fallback;
}

/** Only the organization's models are enterprise models; the rest are personal ones. */
export function selectEnterpriseModels(infos: SdkModelInfo[]): SdkModelInfo[] {
  const seen = new Set<string>();
  return infos.filter((info) => {
    if (!info.modelId || info.source !== "organization" || info.isEnabled === false || seen.has(info.modelId))
      return false;
    seen.add(info.modelId);
    return true;
  });
}

/**
 * Readable ids such as `ultra` or `qwen4-max` for models named in English;
 * the runtime id for the rest. Two models that simplify to the same slug are
 * told apart by falling back to the runtime id.
 */
export function toEnterpriseModels(infos: SdkModelInfo[]): QoderEnterpriseModel[] {
  const used = new Set<string>();
  return infos.map((info) => {
    let id = toModelId(info.displayName, info.modelId);
    if (used.has(id)) id = info.modelId;
    used.add(id);
    sdkModelIds.set(id, info.modelId);
    const windows = Array.isArray(info.availableContextWindows) ? info.availableContextWindows : [];
    return {
      id,
      name: info.displayName || info.modelId,
      api: ENTERPRISE_API,
      provider: ENTERPRISE_PROVIDER_ID,
      baseUrl: ENTERPRISE_BASE_URL,
      reasoning: info.isReasoning === true,
      input: info.isVl ? ["text", "image"] : ["text"],
      cost: ZERO_COST,
      contextWindow: Math.max(MIN_CONTEXT_WINDOW, ...windows, info.maxInputTokens ?? 0),
      maxTokens: MAX_OUTPUT_TOKENS,
    };
  });
}

export function getSdkModelId(modelId: string): string {
  return sdkModelIds.get(modelId) ?? modelId;
}

export function cachedEnterpriseModels(): QoderEnterpriseModel[] {
  const infos = readCache()?.infos;
  return Array.isArray(infos) ? toEnterpriseModels(infos) : [];
}

export function isEnterpriseCacheStale(): boolean {
  return Date.now() - (readCache()?.updatedAt ?? 0) > CACHE_TTL_MS;
}

export async function fetchEnterpriseModels(sdk: QoderAgentSdk): Promise<SdkModelInfo[]> {
  const daemon = await sdk.startDaemon({ auth: sdk.qodercliAuth() });
  let all: SdkModelInfo[] = [];
  try {
    await daemon.accountInfo().catch(() => {});
    for (let attempt = 0; attempt < MODEL_FETCH_ATTEMPTS && all.length === 0; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, MODEL_FETCH_RETRY_MS));
      all = await daemon.getModels();
    }
  } finally {
    await shutdownDaemonWhenIdle(sdk);
  }
  return selectEnterpriseModels(all);
}

/**
 * Turns and model refreshes share one runtime daemon. Stopping it while a turn
 * is still streaming makes the SDK write to its closed input stream, which
 * crashes the host as an unhandled error event. The daemon is left running
 * until the next idle refresh or the session ends.
 */
let activeTurns = 0;

export async function trackEnterpriseTurn(run: () => Promise<void>): Promise<void> {
  activeTurns += 1;
  try {
    await run();
  } finally {
    activeTurns -= 1;
  }
}

export async function shutdownDaemonWhenIdle(sdk: QoderAgentSdk): Promise<void> {
  if (activeTurns > 0) return;
  await sdk.shutdownDaemon().catch(() => {});
}

/** Live organization models when the host allows network, otherwise the cache. */
export async function refreshEnterpriseModels(
  sdk: QoderAgentSdk,
  allowNetwork: boolean,
): Promise<QoderEnterpriseModel[]> {
  if (allowNetwork) {
    try {
      const infos = await fetchEnterpriseModels(sdk);
      if (infos.length > 0) {
        writeCache(infos);
        return toEnterpriseModels(infos);
      }
    } catch (error) {
      console.error(
        `[pi-provider-qoder] enterprise model refresh failed: ${error instanceof Error ? error.message : error}`,
      );
    }
  }
  return cachedEnterpriseModels();
}
