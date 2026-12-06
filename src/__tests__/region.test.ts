import { describe, expect, it } from "vitest";
import {
  getQoderBaseUrl,
  getQoderChatURL,
  getQoderDeviceLoginURL,
  getQoderDevicePollURL,
  getQoderDeviceRefreshURL,
  getQoderExchangeURL,
  getQoderJobRefreshURL,
  getQoderJobTokenURL,
  getQoderModelListURL,
  getQoderRefreshURL,
  getQoderRegionConfig,
  getQoderUsageURL,
  getQoderUserInfoURL,
  QODER_MODES,
  setQoderChatBaseUrl,
} from "../region.js";

describe("Qoder regions", () => {
  it("defines only the fixed global and CN provider bindings", () => {
    expect(QODER_MODES).toEqual(["global", "cn"]);
    expect(getQoderRegionConfig("global").providerID).toBe("qoder");
    expect(getQoderRegionConfig("cn").providerID).toBe("qoder-cn");
  });

  it("builds global endpoints", () => {
    expect(getQoderBaseUrl("global")).toBe("https://api3.qoder.sh/");
    expect(getQoderModelListURL("global")).toBe("https://api3.qoder.sh/algo/api/v2/model/list?Encode=1");
    expect(getQoderChatURL("global")).toContain("api3.qoder.sh/algo/api/v2/service/pro/sse/agent_chat_generation");
    expect(getQoderExchangeURL("global")).toBe("https://openapi.qoder.sh/api/v1/jobToken/exchange");
    expect(getQoderUserInfoURL("global")).toBe("https://openapi.qoder.sh/api/v1/userinfo");
    expect(getQoderUsageURL("global")).toBe("https://openapi.qoder.sh/api/v2/quota/usage");
    expect(getQoderRefreshURL("global")).toBe("https://center.qoder.sh/algo/api/v3/user/refresh_token");
  });

  it("builds CN endpoints", () => {
    expect(getQoderBaseUrl("cn")).toBe("https://gateway.qoder.com.cn/");
    expect(getQoderModelListURL("cn")).toBe("https://gateway.qoder.com.cn/algo/api/v2/model/list?Encode=1");
    expect(getQoderChatURL("cn")).toContain("gateway.qoder.com.cn/algo/api/v2/service/pro/sse/agent_chat_generation");
    expect(getQoderExchangeURL("cn")).toBe("https://openapi.qoder.com.cn/api/v1/jobToken/exchange");
    expect(getQoderUserInfoURL("cn")).toBe("https://openapi.qoder.com.cn/api/v1/userinfo");
    expect(getQoderUsageURL("cn")).toBe("https://openapi.qoder.com.cn/api/v2/quota/usage");
    expect(getQoderRefreshURL("cn")).toBe("https://gateway.qoder.com.cn/algo/api/v3/user/refresh_token");
  });

  it("builds the unified login endpoints per site", () => {
    // One device flow per site, each with its own hosts — but one client id:
    // the official CLI sends e883ade2 on both sites (observed live, 2026-12-03).
    expect(getQoderRegionConfig("global").clientId).toBe("e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb");
    expect(getQoderRegionConfig("cn").clientId).toBe("e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb");
    expect(getQoderRegionConfig("global").deviceChat).toBe(false);
    expect(getQoderRegionConfig("cn").deviceChat).toBe(true);

    const globalLogin = getQoderDeviceLoginURL("global", "challenge", "machine-1", "nonce-1");
    expect(globalLogin).toBe(
      "https://qoder.com/device/selectAccounts?sourceType=CLI&challenge=challenge&challenge_method=S256&nonce=nonce-1&machine_id=machine-1&client_id=e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb",
    );
    const cnLogin = getQoderDeviceLoginURL("cn", "challenge", "machine-1", "nonce-1");
    expect(cnLogin).toBe(
      "https://qoder.cn/device/selectAccounts?sourceType=CLI&challenge=challenge&challenge_method=S256&nonce=nonce-1&machine_id=machine-1&client_id=e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb",
    );

    expect(getQoderDevicePollURL("cn", "nonce-1", "verifier-1")).toBe(
      "https://openapi.qoder.com.cn/api/v1/deviceToken/poll?nonce=nonce-1&verifier=verifier-1&challenge_method=S256",
    );
    expect(getQoderJobTokenURL("global")).toBe("https://openapi.qoder.sh/api/v1/me/jobToken");
    expect(getQoderJobTokenURL("cn")).toBe("https://openapi.qoder.com.cn/api/v1/me/jobToken");
    expect(getQoderJobRefreshURL("global")).toBe("https://openapi.qoder.sh/api/v1/jobToken/refresh");
    expect(getQoderJobRefreshURL("cn")).toBe("https://openapi.qoder.com.cn/api/v1/jobToken/refresh");
    expect(getQoderDeviceRefreshURL("global")).toBe("https://openapi.qoder.sh/api/v1/deviceToken/refresh");
    expect(getQoderDeviceRefreshURL("cn")).toBe("https://openapi.qoder.com.cn/api/v1/deviceToken/refresh");
  });

  it("routes only chat through the resolved chat node", () => {
    setQoderChatBaseUrl("global", "https://api2.qoder.sh");
    expect(getQoderChatURL("global")).toContain(
      "https://api2.qoder.sh/algo/api/v2/service/pro/sse/agent_chat_generation",
    );
    expect(getQoderModelListURL("global")).toBe("https://api3.qoder.sh/algo/api/v2/model/list?Encode=1");

    setQoderChatBaseUrl("global", undefined);
    expect(getQoderChatURL("global")).toContain("https://api3.qoder.sh/algo/api/v2/service/pro/sse");
  });
});
