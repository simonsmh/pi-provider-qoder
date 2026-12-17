import crypto from "node:crypto";
import { getMachineId } from "../cosy.js";
import { getQoderDeviceLoginURL, getQoderDevicePollURL, type QoderMode } from "../region.js";
import { parseDeviceTokenExpiry } from "./expiry.js";
import { fetchUserInfo } from "./pat.js";
import type { QoderSession } from "./session.js";
import { tradeDeviceTokenForJobToken } from "./session.js";

export function generatePKCE() {
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason || new Error("Login cancelled"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason || new Error("Login cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface DeviceToken {
  token: string;
  refreshToken: string;
  userID: string;
  expires: number;
}

/**
 * The PKCE device flow, identical on both sites (magpie's `deviceSignIn`):
 * open the site's device page, poll its openapi for the device token every
 * 2 s for up to 15 minutes. A hiccup asks again instead of failing login.
 */
export async function pollDeviceToken(
  mode: QoderMode,
  nonce: string,
  codeVerifier: string,
  signal?: AbortSignal,
): Promise<DeviceToken> {
  const pollURL = getQoderDevicePollURL(mode, nonce, codeVerifier);
  const until = Date.now() + 15 * 60 * 1000;
  for (;;) {
    if (signal?.aborted) throw new Error("Login cancelled");
    if (Date.now() > until) throw new Error("Authorization timed out");
    await abortableDelay(2000, signal);
    try {
      const response = await fetch(pollURL, {
        method: "GET",
        headers: { Accept: "application/json", "User-Agent": "pi-provider-qoder" },
        signal,
      });
      if (response.ok) {
        const data = (await response.json()) as {
          token?: string;
          user_id?: string;
          refresh_token?: string;
          expires_at?: string;
          expires_in?: number;
        };
        if (data.token?.trim()) {
          return {
            token: data.token,
            refreshToken: data.refresh_token || "",
            userID: data.user_id || "",
            expires: parseDeviceTokenExpiry(data) - 5 * 60 * 1000,
          };
        }
      }
      // Pending (202/404) or a hiccup: ask again.
    } catch (error) {
      if ((error as { name?: string }).name === "AbortError" || signal?.aborted) {
        throw new Error("Login cancelled");
      }
      // Transient fetch failure: ask again until the timeout.
    }
  }
}

export interface DeviceFlowCallbacks {
  onAuth: (info: { url: string; instructions: string }) => void;
  onProgress?: (msg: string) => void;
  signal?: AbortSignal;
}

/**
 * Run the device flow for a site and return the unified session: try to trade
 * the device token for a job token (the chat token), keeping the device pair
 * alongside. Both sites' device tokens are valid chat tokens, so a refused or
 * failed trade falls back to a `deviceChat` session instead of failing login.
 * The official CLI (checked at 1.1.104, 1.1.110 and 1.1.114) never makes this
 * trade at all: its device flow uses the polled token directly as the chat
 * token and renews it through deviceToken/refresh.
 */
export async function runDeviceFlow(mode: QoderMode, callbacks: DeviceFlowCallbacks): Promise<QoderSession> {
  const { codeVerifier, codeChallenge } = generatePKCE();
  const nonce = crypto.randomUUID();
  const machineID = getMachineId();

  callbacks.onProgress?.("Please complete login in your browser...");
  callbacks.onAuth({
    url: getQoderDeviceLoginURL(mode, codeChallenge, machineID, nonce),
    instructions: "Click to sign in with your Qoder account in the browser.",
  });

  const device = await pollDeviceToken(mode, nonce, codeVerifier, callbacks.signal);

  // Fetch identity on the device token (magpie reads userinfo on it too).
  callbacks.onProgress?.("Fetching user profile...");
  const info = await fetchUserInfo(device.token, mode);
  const userID = info.userID || device.userID;
  const email = info.email;
  const name = info.name;

  callbacks.onProgress?.("Login successful!");

  const base: QoderSession = {
    refresh: device.refreshToken,
    access: device.token,
    expires: device.expires,
    userID,
    email,
    name,
    machineID,
    organizationId: info.organizationId,
    organizationName: info.organizationName,
    deviceToken: device.token,
    deviceRefresh: device.refreshToken,
  } as QoderSession;

  // The device token is a valid chat token on both sites. Prefer the job
  // token when Qoder trades for one, but a refused/failed trade is no longer
  // a failed sign-in: fall back to chatting on the device token and renewing
  // it as one. This matches the official CLI, which never makes the trade and
  // chats on the device token directly in the versions checked above.
  try {
    const job = await tradeDeviceTokenForJobToken(device.token, mode, callbacks.signal);
    if (job?.token) {
      return { ...base, access: job.token, refresh: job.refreshToken, expires: job.expires };
    }
  } catch {
    if (callbacks.signal?.aborted) throw new Error("Login cancelled");
    // Fall through to the device-token chat session.
  }
  if (callbacks.signal?.aborted) throw new Error("Login cancelled");
  return { ...base, deviceChat: true };
}
