import type { Api, Model, RefreshModelsContext, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import {
  cachedEnterpriseModels,
  ENTERPRISE_API,
  ENTERPRISE_BASE_URL,
  ENTERPRISE_PROVIDER_ID,
  isEnterpriseCacheStale,
  type QoderEnterpriseModel,
  refreshEnterpriseModels,
  shutdownDaemonWhenIdle,
} from "./models.js";
import { loadSdk, type QoderAgentSdk } from "./sdk.js";
import { streamQoderEnterprise } from "./stream.js";

/**
 * The enterprise provider is opt-in: it needs the optional Qoder Agent SDK,
 * which is proprietary and downloads the Qoder runtime on install.
 */
export function isEnterpriseEnabled(): boolean {
  return process.env.PI_PROVIDER_QODER_ENTERPRISE === "1";
}

export const MISSING_SDK_HINT =
  "[pi-provider-qoder] PI_PROVIDER_QODER_ENTERPRISE=1 needs the Qoder Agent SDK. " +
  "Install it next to this package (for example `npm install @qoder-ai/qoder-agent-sdk` in pi's npm directory) " +
  "and log in with `qodercli login`. The qoder-enterprise provider is not registered.";

/**
 * The host asks for models with `allowNetwork: false` while offline and again
 * online; the online phase is skipped while the cache is fresh so opening the
 * model picker does not start the Qoder runtime every time.
 */
async function refreshModels(sdk: QoderAgentSdk, context: RefreshModelsContext): Promise<QoderEnterpriseModel[]> {
  if (!context.allowNetwork) return cachedEnterpriseModels();
  if (!isEnterpriseCacheStale() && cachedEnterpriseModels().length > 0) return cachedEnterpriseModels();
  return refreshEnterpriseModels(sdk, true);
}

export async function registerQoderEnterpriseProvider(pi: ExtensionAPI): Promise<boolean> {
  const sdk = await loadSdk();
  if (!sdk) {
    console.error(MISSING_SDK_HINT);
    return false;
  }

  const register = (models: QoderEnterpriseModel[]): void => {
    pi.registerProvider(ENTERPRISE_PROVIDER_ID, {
      baseUrl: ENTERPRISE_BASE_URL,
      api: ENTERPRISE_API,
      // pi-coding-agent resolves its own nested @earendil-works/pi-ai copy, so
      // the structurally identical types are nominally distinct here.
      models: models as unknown as ProviderConfig["models"],
      refreshModels: ((context: RefreshModelsContext) =>
        refreshModels(sdk, context)) as unknown as ProviderConfig["refreshModels"],
      streamSimple: ((model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) =>
        streamQoderEnterprise(sdk, model, context, options)) as unknown as ProviderConfig["streamSimple"],
    });
  };

  // The host asks for the models several times in a row; one fetch serves them all.
  let refreshInFlight: Promise<QoderEnterpriseModel[]> | null = null;
  const refreshLive = (): Promise<QoderEnterpriseModel[]> => {
    refreshInFlight ??= refreshEnterpriseModels(sdk, true).finally(() => {
      refreshInFlight = null;
    });
    return refreshInFlight;
  };

  register(cachedEnterpriseModels());
  // First use: the provider starts with no models, so fill the cache without
  // holding up registration.
  if (cachedEnterpriseModels().length === 0) {
    void refreshLive()
      .then(register)
      .catch(() => {});
  }

  pi.registerCommand("qoder-enterprise-refresh", {
    description: "Refresh the Qoder enterprise (organization) model list",
    handler: async (_args, ctx) => {
      const models = await refreshLive();
      register(models);
      ctx.ui.notify(`Qoder enterprise: ${models.length} models`, "info");
    },
  });

  pi.on("session_shutdown", async () => {
    await shutdownDaemonWhenIdle(sdk);
  });
  return true;
}
