import { createRequire } from "node:module";
import type { Api, Model, OAuthCredentials, RefreshModelsContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import {
  autoLoginQoderFromEnvironment,
  getCachedCredentials,
  loginQoderForMode,
  type QoderCredentials,
  refreshQoderTokenForMode,
} from "./auth/oauth.js";
import { fetchQoderUsageForMode } from "./auth/usage.js";
import { getCachedModels, isCacheStale, staticCnModels, staticModels, updateQoderModelsCache } from "./catalog.js";
import { registerQoderCreditDisplay } from "./credit-display.js";
import { applyCachedChatEndpoint, refreshChatEndpoint } from "./endpoints.js";
import { isEnterpriseEnabled, registerQoderEnterpriseProvider } from "./enterprise/index.js";
import { streamQoder } from "./protocol/stream.js";
import { getQoderBaseUrl, getQoderRegionConfig, QODER_MODES, type QoderMode } from "./region.js";
import { checkForUpdate } from "./update-check.js";
import { createQoderUsageProvider, type UsageProvider } from "./usage-provider.js";

// pi supports a `fetchUsage` hook on the oauth config at runtime, but it is not
// part of the published ProviderConfig type. Declare the extension locally.
type OAuthConfigWithUsage = NonNullable<ProviderConfig["oauth"]> & {
  fetchUsage: (credentials: OAuthCredentials) => Promise<unknown>;
};

const QODER_API = "qoder-api" as Api;

// Version of the running extension, used by the startup update notice.
const requirePackageJson = createRequire(import.meta.url);
const CURRENT_VERSION: string = (requirePackageJson("../package.json") as { version?: string }).version ?? "0.0.0";

async function registerQoderApi(): Promise<void> {
  try {
    const compat = await import("@earendil-works/pi-ai/compat");
    const register = (compat as Record<string, unknown>).registerApiProvider;
    if (typeof register !== "function") return; // OMP / hosts without the export
    (register as (config: unknown, source: string) => void)(
      { api: QODER_API, stream: streamQoder, streamSimple: streamQoder },
      "provider:qoder",
    );
  } catch {
    // Host has no compat registry; registerProvider(streamSimple) is enough.
  }
}

function modelsForProvider(mode: QoderMode, providerID: string): Model<Api>[] {
  const cached = getCachedModels(mode);
  const modelsToUse = cached.length > 0 ? cached : mode === "cn" ? staticCnModels : staticModels;

  return modelsToUse.map((m) => ({
    ...m,
    provider: providerID,
    baseUrl: getQoderBaseUrl(mode),
  })) as unknown as Model<Api>[];
}

/**
 * Resolve the identity the catalog fetch needs from a refresh context: the
 * effective OAuth credential the host resolved, falling back to auth.json.
 * The host stores the full OAuthCredentials (including userID/email/name) it
 * persisted at login, so this is the authoritative identity; auth.json only
 * covers hosts whose store is not visible here.
 */
function resolveRefreshCredentials(context: RefreshModelsContext, providerID: string): QoderCredentials | null {
  const credential = context.credential;
  if (credential?.type === "oauth") {
    const oauth = credential as unknown as QoderCredentials;
    if (oauth.access) return oauth;
  }
  return getCachedCredentials("", providerID);
}

/**
 * Host-driven model refresh (dynamic-provider hook). The host calls this after
 * login, on session start, and when the model picker opens. The offline phase
 * (allowNetwork false) returns the current cached list without network; the
 * online phase fetches the live catalog with the effective credential first,
 * so a fresh login shows the real models without a restart.
 *
 * This is deliberately a top-level `refreshModels`, not `oauth.modifyModels`:
 * OMP does a whole-catalog structuredClone before invoking modifyModels and
 * its bundled catalog contains a non-cloneable model, which removes qoder
 * from `omp models` (see the NOTE on createQoderOAuth).
 */
export async function refreshQoderModelsForMode(
  mode: QoderMode,
  context: RefreshModelsContext,
): Promise<ProviderModelConfig[]> {
  const providerID = getQoderRegionConfig(mode).providerID;
  if (context.allowNetwork && !context.signal.aborted) {
    const creds = resolveRefreshCredentials(context, providerID);
    if (creds?.access) {
      const region = getQoderRegionConfig(mode);
      await updateQoderModelsCache(
        creds.access,
        creds.userID || "qoder-user",
        creds.name || region.userNameFallback,
        creds.email || region.userEmailFallback,
        mode,
      );
    }
  }
  return modelsForProvider(mode, providerID) as unknown as ProviderModelConfig[];
}

function createQoderOAuth(mode: QoderMode): OAuthConfigWithUsage {
  const region = getQoderRegionConfig(mode);
  return {
    name: region.loginName,
    login: (callbacks) => loginQoderForMode(callbacks, mode),
    refreshToken: (credentials) => refreshQoderTokenForMode(credentials, mode),
    getApiKey: (cred: OAuthCredentials) => cred.access,
    // NOTE: no `modifyModels` hook on purpose. OMP (Bun) does a whole-catalog
    // structuredClone before invoking it, and its bundled catalog contains a
    // model with a non-cloneable property -> "The object can not be cloned."
    // removes qoder from `omp models`. Models are supplied at registration
    // via `modelsForProvider` and refreshed by the startup/session cache hooks.
    fetchUsage: (credentials) => fetchQoderUsageForMode(credentials, mode),
  };
}

function registerQoderProvider(pi: ExtensionAPI, mode: QoderMode): void {
  const providerID = getQoderRegionConfig(mode).providerID;
  const oauth = createQoderOAuth(mode);
  // `usage` is OMP's slot for `omp usage`; pi's published ProviderConfig has no
  // such field, so the registered object is widened locally. pi ignores the key.
  const config: ProviderConfig & { usage?: UsageProvider } = {
    baseUrl: getQoderBaseUrl(mode),
    api: QODER_API,
    models: modelsForProvider(mode, providerID) as unknown as ProviderConfig["models"],
    // Host-driven refresh (see refreshQoderModelsForMode): without this the
    // host's post-login refresh skips qoder entirely and the static fallback
    // list stays visible until the process restarts.
    refreshModels: (context) => refreshQoderModelsForMode(mode, context),
    oauth: oauth as ProviderConfig["oauth"],
    // pi-coding-agent resolves its own nested @earendil-works/pi-ai copy, so the
    // structurally identical Model/Context types are nominally distinct here.
    streamSimple: streamQoder as unknown as ProviderConfig["streamSimple"],
    usage: createQoderUsageProvider(mode, providerID),
  };
  pi.registerProvider(providerID, config);
}

async function refreshModelsAtStartup(mode: QoderMode): Promise<void> {
  const providerID = getQoderRegionConfig(mode).providerID;
  if (!isCacheStale(mode)) return;

  const credentials = getCachedCredentials("", providerID);
  if (!credentials?.access) return;

  const region = getQoderRegionConfig(mode);
  await updateQoderModelsCache(
    credentials.access,
    credentials.userID || "qoder-user",
    credentials.name || region.userNameFallback,
    credentials.email || region.userEmailFallback,
    mode,
  );
}

export default async function (pi: ExtensionAPI) {
  await registerQoderApi();

  // npm-installed extensions get no update check from the host, so report a
  // stale install once per start. Never awaited: registration must not wait on
  // the network, and a failure here is uninteresting.
  void checkForUpdate({
    currentVersion: CURRENT_VERSION,
    hostExecutable: process.argv[1],
    disabled: process.env.PI_PROVIDER_QODER_SKIP_UPDATE_CHECK === "1",
  }).then((notice) => {
    if (notice) console.error(notice);
  });

  for (const mode of QODER_MODES) {
    const providerID = getQoderRegionConfig(mode).providerID;
    // Apply the node that served the last successful chat before registering,
    // so the first turn after a restart does not repeat the failing route.
    applyCachedChatEndpoint(mode);
    try {
      await autoLoginQoderFromEnvironment(providerID, mode);
      const credentials = getCachedCredentials("", providerID);
      if (credentials?.access) {
        await refreshChatEndpoint(mode, {
          userID: credentials.userID || "qoder-user",
          authToken: credentials.access,
          name: credentials.name,
          email: credentials.email,
          machineID: credentials.machineID,
        });
      }
      await refreshModelsAtStartup(mode);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[pi-provider-qoder] Automatic login failed for ${providerID}: ${message}`);
    }
  }

  // Refresh the models cache once per session at startup if it is missing or
  // stale (>1h old), rather than on every message in the stream hot path.
  // Login/refresh are the other rebuild triggers; this covers the case where
  // the cache was deleted while the token is still valid.
  pi.on("session_start", async (_event, ctx) => {
    for (const mode of QODER_MODES) {
      try {
        const region = getQoderRegionConfig(mode);
        const providerID = region.providerID;
        const accessToken = await ctx.modelRegistry.getApiKeyForProvider(providerID);
        if (!accessToken || !isCacheStale(mode)) continue;
        const creds = getCachedCredentials(accessToken, providerID);
        const userID = creds?.userID || "qoder-user";
        const name = creds?.name || region.userNameFallback;
        const email = creds?.email || region.userEmailFallback;
        await updateQoderModelsCache(accessToken, userID, name, email, mode);
      } catch {
        // Best-effort: fall back to the existing cache / static models.
      }
    }
  });

  for (const mode of QODER_MODES) registerQoderProvider(pi, mode);

  // Enterprise (organization) models, opt-in and protocol-direct: no SDK.
  // The provider reuses the global site's hosts and the existing chat path;
  // see src/enterprise/models.ts for the endpoint conclusion.
  if (isEnterpriseEnabled()) {
    try {
      await registerQoderEnterpriseProvider(pi);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[pi-provider-qoder] Enterprise provider failed to register: ${message}`);
    }
  }

  registerQoderCreditDisplay(pi);
}
