export type QoderMode = "global" | "cn";

export interface QoderRegionConfig {
  mode: QoderMode;
  providerID: "qoder" | "qoder-cn";
  /** Display name of the site, as magpie's site table names it. */
  name: string;
  /** The production client id the site's own CLI sends in the device flow. */
  clientId: string;
  baseUrl: string;
  openApiUrl: string;
  centerUrl: string;
  manageUrl: string;
  patManageUrl: string;
  deviceLoginUrl: string;
  modelCacheFile: string;
  patEnvNames: readonly string[];
  loginName: string;
  userNameFallback: string;
  userEmailFallback: string;
  usageTitle: string;
  /**
   * The site's CLI chats on the device token itself and never asks for a job
   * token, so a refused job-token trade falls back to the device token as the
   * chat token instead of failing login (magpie qoder-cn, `deviceChat`).
   * The international site always trades for a job token.
   */
  deviceChat: boolean;
}

const QODER_REGIONS: Record<QoderMode, QoderRegionConfig> = {
  global: {
    mode: "global",
    providerID: "qoder",
    name: "Qoder",
    // Production client id the site's CLI sends in the device flow.
    // Observed live from @qoder-ai/qodercli 1.1.104 (2026-12-03): both the
    // global and the CN CLIs send e883ade2 — the same id magpie's table
    // lists for CN only. magpie's per-site global value (732aef47…) is not
    // what the official CLI sends, so the plugin sends the observed one.
    clientId: "e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb",
    baseUrl: "https://api3.qoder.sh/",
    openApiUrl: "https://openapi.qoder.sh",
    centerUrl: "https://center.qoder.sh",
    manageUrl: "https://qoder.com",
    patManageUrl: "https://qoder.com/account/integrations",
    deviceLoginUrl: "https://qoder.com/device/selectAccounts",
    modelCacheFile: "qoder-models-cache.json",
    patEnvNames: ["QODER_API_KEY", "QODER_PERSONAL_ACCESS_TOKEN", "QODER_PAT"],
    loginName: "Qoder (Browser OAuth / PAT)",
    userNameFallback: "Qoder User",
    userEmailFallback: "user@qoder.com",
    usageTitle: "Qoder AI Plan",
    deviceChat: false,
  },
  cn: {
    mode: "cn",
    providerID: "qoder-cn",
    name: "Qoder CN",
    // Production client id of Qoder CN's CLI (@qodercn-ai/qoderclicn), as
    // magpie-community/plugins records it. qoder.cn and qoder.com.cn serve
    // the same app; the device flow signs in on qoder.cn.
    clientId: "e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb",
    baseUrl: "https://gateway.qoder.com.cn/",
    openApiUrl: "https://openapi.qoder.com.cn",
    centerUrl: "https://gateway.qoder.com.cn",
    manageUrl: "https://qoder.com.cn",
    patManageUrl: "https://qoder.com.cn/account/integrations",
    deviceLoginUrl: "https://qoder.cn/device/selectAccounts",
    modelCacheFile: "qoder-cn-models-cache.json",
    patEnvNames: ["QODERCN_API_KEY", "QODERCN_PERSONAL_ACCESS_TOKEN", "QODERCN_PAT"],
    loginName: "Qoder CN (Browser / PAT)",
    userNameFallback: "Qoder CN User",
    userEmailFallback: "user@qoder.com.cn",
    usageTitle: "Qoder CN Plan",
    deviceChat: true,
  },
};

export const QODER_MODES: readonly QoderMode[] = ["global", "cn"];

export function getQoderRegionConfig(mode: QoderMode): QoderRegionConfig {
  return QODER_REGIONS[mode];
}

export function getQoderBaseUrl(mode: QoderMode): string {
  return getQoderRegionConfig(mode).baseUrl;
}

/**
 * Chat traffic may be routed to a different node than the catalog. Qoder's
 * own CLI resolves this per account (region/endpoints), and the node it picks
 * does not always match `inferNodes`: using the infer node for agent chat
 * returns `403 code 110 "Billing daily count exceeded"` for some accounts
 * while the same account succeeds on the node the CLI selected.
 */
const chatBaseUrlOverrides = new Map<QoderMode, string>();

export function getQoderChatBaseUrl(mode: QoderMode): string {
  return chatBaseUrlOverrides.get(mode) ?? getQoderBaseUrl(mode);
}

export function setQoderChatBaseUrl(mode: QoderMode, url: string | undefined): void {
  if (!url) {
    chatBaseUrlOverrides.delete(mode);
    return;
  }
  chatBaseUrlOverrides.set(mode, url.endsWith("/") ? url : `${url}/`);
}

export function clearQoderChatBaseUrlOverrides(): void {
  chatBaseUrlOverrides.clear();
}

export function getQoderModelListURL(mode: QoderMode): string {
  return `${getQoderBaseUrl(mode)}algo/api/v2/model/list?Encode=1`;
}

export function getQoderChatURL(mode: QoderMode, baseUrl = getQoderChatBaseUrl(mode)): string {
  return `${baseUrl}algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1`;
}

export function getQoderExchangeURL(mode: QoderMode): string {
  return `${getQoderRegionConfig(mode).openApiUrl}/api/v1/jobToken/exchange`;
}

export function getQoderUserInfoURL(mode: QoderMode): string {
  return `${getQoderRegionConfig(mode).openApiUrl}/api/v1/userinfo`;
}

export function getQoderUsageURL(mode: QoderMode): string {
  return `${getQoderRegionConfig(mode).openApiUrl}/api/v2/quota/usage`;
}

/**
 * Legacy device-token refresh endpoint, kept for compatibility: the unified
 * refresh dispatcher (auth/session.ts) uses the openapi job/device refresh
 * endpoints instead.
 */
export function getQoderRefreshURL(mode: QoderMode): string {
  return `${getQoderRegionConfig(mode).centerUrl}/algo/api/v3/user/refresh_token`;
}

/**
 * Trade a device token for the job token chat calls use:
 * POST /api/v1/me/jobToken { clientId } with the device token as bearer.
 * This is the step the old device flow skipped — it used the device token
 * itself as the chat token on both sites. Magpie's deviceSignIn does the
 * trade on both sites; on Qoder CN a 4xx answer means the CLI's own
 * behaviour instead (chat on the device token, `deviceChat`).
 */
export function getQoderJobTokenURL(mode: QoderMode): string {
  return `${getQoderRegionConfig(mode).openApiUrl}/api/v1/me/jobToken`;
}

/** Refresh a job token: POST /api/v1/jobToken/refresh { refresh_token }. */
export function getQoderJobRefreshURL(mode: QoderMode): string {
  return `${getQoderRegionConfig(mode).openApiUrl}/api/v1/jobToken/refresh`;
}

/** Refresh a device token: POST /api/v1/deviceToken/refresh { refresh_token }. */
export function getQoderDeviceRefreshURL(mode: QoderMode): string {
  return `${getQoderRegionConfig(mode).openApiUrl}/api/v1/deviceToken/refresh`;
}

export function getQoderDeviceLoginURL(
  mode: QoderMode,
  codeChallenge: string,
  machineID: string,
  nonce: string,
): string {
  const region = getQoderRegionConfig(mode);
  // The exact parameter set and order of the official CLI's device URL
  // (its startDeviceFlow, read from the 1.1.104 bundle; the Dec 3 login
  // logs print the same shape):
  //   sourceType, challenge, challenge_method, nonce, machine_id, client_id,
  //   machine_token (only when the CLI has one).
  // sourceType is the literal "CLI". machine_token is deliberately absent:
  // the CLI fills it from its native machine-info bridge (a hardware
  // fingerprint token, not the machine id), which the plugin cannot derive
  // — and the CLI itself omits it when the bridge has no token. Faking it
  // with the machine id would be a forged machine fingerprint.
  // The machine_id value itself is a random UUID per store on both sides
  // (the CLI's log: machine_id.generate source=random), so it can never
  // equal the CLI's id — only the shape and stability match.
  const params = new URLSearchParams({
    sourceType: "CLI",
    challenge: codeChallenge,
    challenge_method: "S256",
    nonce,
    machine_id: machineID,
    client_id: region.clientId,
  });
  return `${region.deviceLoginUrl}?${params}`;
}

export function getQoderDevicePollURL(mode: QoderMode, nonce: string, codeVerifier: string): string {
  const baseUrl = getQoderRegionConfig(mode).openApiUrl;
  return `${baseUrl}/api/v1/deviceToken/poll?nonce=${encodeURIComponent(nonce)}&verifier=${encodeURIComponent(codeVerifier)}&challenge_method=S256`;
}
