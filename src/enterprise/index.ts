import type { OAuthCredentials, RefreshModelsContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import {
  autoLoginQoderFromEnvironment,
  getCachedCredentials,
  loginQoderForMode,
  type QoderCredentials,
  refreshQoderTokenForMode,
} from "../auth/oauth.js";
import { fetchQoderUsageForMode } from "../auth/usage.js";
import { updateQoderModelsCache } from "../catalog.js";
import { streamQoder } from "../protocol/stream.js";
import { getQoderBaseUrl, getQoderRegionConfig } from "../region.js";
import { createQoderUsageProvider, type UsageProvider } from "../usage-provider.js";
import { ENTERPRISE_API, ENTERPRISE_MODE, ENTERPRISE_PROVIDER_ID, enterpriseModelsForProvider } from "./models.js";

// pi supports a `fetchUsage` hook on the oauth config at runtime, but it is not
// part of the published ProviderConfig type. Declare the extension locally
// (mirrors index.ts).
type OAuthConfigWithUsage = NonNullable<ProviderConfig["oauth"]> & {
  fetchUsage: (credentials: OAuthCredentials) => Promise<unknown>;
};

/**
 * The enterprise provider is opt-in: it drives organization models through
 * the same direct protocol as the personal providers (device flow + job
 * token, COSY envelope, agent_chat_generation) — no Qoder Agent SDK.
 * See enterprise/models.ts for the endpoint conclusion.
 */
export function isEnterpriseEnabled(): boolean {
  return process.env.PI_PROVIDER_QODER_ENTERPRISE === "1";
}

/**
 * Host-driven model refresh for the enterprise provider. The catalog cache
 * file is shared per mode with the personal providers, but organization
 * models live in its enterprise section (see catalog.ts), so this only
 * refreshes that cache with the enterprise credential and re-reads the
 * organization section. When no enterprise credential exists yet, the shared
 * cache may already hold organization models from the `qoder` provider's
 * refresh of the same account.
 */
async function refreshEnterpriseModels(context: RefreshModelsContext): Promise<ProviderModelConfig[]> {
  if (context.allowNetwork && !context.signal.aborted) {
    const credential = context.credential;
    const creds =
      credential?.type === "oauth" && (credential as unknown as QoderCredentials).access
        ? (credential as unknown as QoderCredentials)
        : getCachedCredentials("", ENTERPRISE_PROVIDER_ID);
    if (creds?.access) {
      const region = getQoderRegionConfig(ENTERPRISE_MODE);
      await updateQoderModelsCache(
        creds.access,
        creds.userID || "qoder-user",
        creds.name || region.userNameFallback,
        creds.email || region.userEmailFallback,
        ENTERPRISE_MODE,
      );
    }
  }
  return enterpriseModelsForProvider() as unknown as ProviderModelConfig[];
}

/**
 * The enterprise oauth config. Same login as the personal providers
 * (environment PAT first, then the interactive PAT prompt / device flow) on
 * the global site, but the credential is stored under the enterprise
 * provider id — never under `qoder`, so an enterprise sign-in cannot
 * overwrite the personal provider's cached identity. Mirrors
 * createQoderOAuth in index.ts; kept inline to avoid an index.ts import
 * cycle (index.ts calls this module).
 */
function createEnterpriseOAuth(): OAuthConfigWithUsage {
  return {
    name: "Qoder Enterprise (Browser OAuth / PAT)",
    login: (callbacks) => loginQoderForMode(callbacks, ENTERPRISE_MODE, ENTERPRISE_PROVIDER_ID),
    refreshToken: (credentials) => refreshQoderTokenForMode(credentials, ENTERPRISE_MODE),
    getApiKey: (cred: OAuthCredentials) => cred.access,
    // NOTE: no `modifyModels` hook on purpose — see index.ts.
    fetchUsage: (credentials) => fetchQoderUsageForMode(credentials, ENTERPRISE_MODE),
  };
}

export async function registerQoderEnterpriseProvider(pi: ExtensionAPI): Promise<boolean> {
  // An environment PAT logs the enterprise provider in without a second
  // interactive login; the same PAT is exchanged under the enterprise
  // provider id. A failure here only costs the auto-login, not registration.
  try {
    await autoLoginQoderFromEnvironment(ENTERPRISE_PROVIDER_ID, ENTERPRISE_MODE);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[pi-provider-qoder] Automatic login failed for ${ENTERPRISE_PROVIDER_ID}: ${message}`);
  }

  const register = (models: ReturnType<typeof enterpriseModelsForProvider>): void => {
    // `usage` is OMP's slot for `omp usage`; pi's published ProviderConfig has no
    // such field, so the registered object is widened locally. pi ignores the key.
    const config: ProviderConfig & { usage?: UsageProvider } = {
      baseUrl: getQoderBaseUrl(ENTERPRISE_MODE),
      api: ENTERPRISE_API,
      models: models as unknown as ProviderConfig["models"],
      refreshModels: (context) => refreshEnterpriseModels(context),
      oauth: createEnterpriseOAuth() as ProviderConfig["oauth"],
      // pi-coding-agent resolves its own nested @earendil-works/pi-ai copy, so the
      // structurally identical Model/Context types are nominally distinct here.
      streamSimple: streamQoder as unknown as ProviderConfig["streamSimple"],
      usage: createQoderUsageProvider(ENTERPRISE_MODE, ENTERPRISE_PROVIDER_ID),
    };
    pi.registerProvider(ENTERPRISE_PROVIDER_ID, config);
  };

  register(enterpriseModelsForProvider());

  pi.registerCommand("qoder-enterprise-refresh", {
    description: "Refresh the Qoder enterprise (organization) model list",
    handler: async (_args, ctx) => {
      const creds = getCachedCredentials("", ENTERPRISE_PROVIDER_ID);
      if (creds?.access) {
        const region = getQoderRegionConfig(ENTERPRISE_MODE);
        await updateQoderModelsCache(
          creds.access,
          creds.userID || "qoder-user",
          creds.name || region.userNameFallback,
          creds.email || region.userEmailFallback,
          ENTERPRISE_MODE,
        );
      }
      const models = enterpriseModelsForProvider();
      register(models);
      ctx.ui.notify(`Qoder enterprise: ${models.length} models`, "info");
    },
  });

  return true;
}
