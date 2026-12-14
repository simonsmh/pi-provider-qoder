import type { Api, Model } from "@earendil-works/pi-ai";
import { getCachedModelConfig, getCachedModels, type QoderModelDef } from "../catalog.js";
import { getQoderBaseUrl, type QoderMode } from "../region.js";

export const ENTERPRISE_PROVIDER_ID = "qoder-enterprise";

/**
 * The enterprise provider reuses the personal `qoder-api` stream
 * (streamQoder): same chat endpoint, same COSY envelope, same queue and
 * retry handling. Only the model list (organization models) and the
 * organization headers differ.
 */
export const ENTERPRISE_API = "qoder-api" as Api;

/**
 * The enterprise provider is bound to the global site for this test build:
 * the same hosts as the `qoder` provider. A qoder.cn Teams variant would be
 * the same code with mode "cn" (sign-in on qoder.com.cn) — see below.
 */
export const ENTERPRISE_MODE: QoderMode = "global";

/**
 * Enterprise (organization) endpoints — conclusion, not a guess at a new host.
 *
 * Organization models on a qoder.com / qoder.cn account are served by the
 * SAME public hosts as the personal providers of that site; there is no
 * separate enterprise host for the standard Teams/organization case:
 *
 * - qoder.com accounts: catalog + chat on https://api3.qoder.sh/ (the chat
 *   node itself is resolved per account from region/endpoints, as for the
 *   personal providers), auth/userinfo on https://openapi.qoder.sh.
 * - qoder.cn accounts (Teams, 团队版): catalog + chat on
 *   https://gateway.qoder.com.cn/, auth/userinfo on
 *   https://openapi.qoder.com.cn, sign-in on https://qoder.com.cn — the
 *   same hosts as qoder-cn. This is magpie's `qoder-team` site table
 *   (magpie-community/plugins, packages/qoder), measured against the live
 *   sites on 2026-11-27.
 *
 * What PR #72 used as ENTERPRISE_BASE_URL, https://api2.qoder.sh/, is one
 * node of that same public fleet, not an enterprise host: the plugin's
 * endpoints module already resolves the chat node per account from
 * region/endpoints and rotates it, so the enterprise provider goes through
 * the same resolution instead of pinning a node.
 *
 * Out of scope here: VPC instances (`<instance>-openapi` / `-gateway`
 * .vpc.qoder.com.cn) and dedicated domains (an enterprise's own host) —
 * magpie serves those on their own hosts, but this test build does not wire
 * them.
 *
 * Verified on an organization account (2026-12-14): userinfo returns
 * organization_id/name, /model/list carries the `source: "organization"`
 * entries in its top-level `byok_enterprise` array (not the chat/assistant
 * scenes, which hold only personal system models), and chat accepts the
 * organization models, with the organization headers not required. The
 * catalog cache merges `byok_enterprise` so those entries are selectable
 * below.
 */

/** Only the organization's models are enterprise models; the rest are personal ones. */
export function selectEnterpriseModels(models: QoderModelDef[], mode: QoderMode): QoderModelDef[] {
  // The catalog fetch merges the chat scene and the top-level
  // `byok_enterprise` array (where /model/list puts organization models)
  // into the shared per-mode cache without filtering on `source`, so
  // organization models are in the cache when the account has them. The
  // enterprise provider lists only those.
  return models.filter((model) => getCachedModelConfig(model.id, mode)?.source === "organization");
}

/**
 * Organization models from the shared global catalog cache, as the
 * enterprise provider's model list. IDs reuse the existing
 * `toQoderModelId` mapping (display name, whitespace stripped) — no second
 * id scheme. An empty list means the cache has no organization models yet:
 * sign in (or refresh the catalog) and they appear when the account has
 * them; the static fallback list has no organization models.
 */
export function enterpriseModelsForProvider(): Model<Api>[] {
  const cached = getCachedModels(ENTERPRISE_MODE);
  return selectEnterpriseModels(cached, ENTERPRISE_MODE).map(
    (m) =>
      ({
        ...m,
        provider: ENTERPRISE_PROVIDER_ID,
        baseUrl: getQoderBaseUrl(ENTERPRISE_MODE),
      }) as unknown as Model<Api>,
  );
}
