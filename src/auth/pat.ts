import type { OAuthCredentials } from "@earendil-works/pi-ai";
import { getMachineId, QODER_CLIENT_TYPE, QODER_OPENAPI_COSY_VERSION } from "../cosy.js";
import { fetchWithSignal, readResponseText } from "../protocol/transport.js";
import { getQoderExchangeURL, getQoderRegionConfig, getQoderUserInfoURL, type QoderMode } from "../region.js";
import { parseJobTokenExpiry } from "./expiry.js";
import type { QoderSession } from "./session.js";

const UA = "pi-provider-qoder";
const MAX_JSON_BYTES = 16_384;

/**
 * Marker prefix used in the credential `refresh` field by releases before
 * the unified session. Layout: `pat|<personalToken>|<jobRefreshToken>|<userID>|<machineID>`
 *
 * New credentials no longer pack the PAT into `refresh`: the job refresh
 * token is `refresh` and the PAT lives in the session's own `pat` field,
 * as in magpie's credential (`patAuth` + `pat`). These helpers stay for
 * reading stored credentials written by older releases; see
 * `normalizeSession` in session.ts.
 */
export const PAT_REFRESH_PREFIX = "pat";

export interface PatExchangeResult {
  /** Short-lived job token (jt-...) used for auth + COSY signatures. */
  jobToken: string;
  /** Job refresh token (jrt-...), if returned. */
  jobRefreshToken: string;
  expiresAt: number;
}

/**
 * The organization a Teams/enterprise account belongs to, as Qoder's CLI
 * reads it from user info: `organization_id` / `organization_name`, or a
 * nested `organization` object. A personal account names none.
 * Mirrors magpie's `orgOf` (magpie-community/plugins, packages/qoder).
 */
export function parseOrganization(info: Record<string, unknown>): {
  organizationId: string;
  organizationName: string;
} {
  const org =
    info.organization && typeof info.organization === "object" ? (info.organization as Record<string, unknown>) : {};
  const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
  return {
    organizationId:
      str(info.organization_id) ||
      str(info.organizationId) ||
      str(info.orgId) ||
      str(org.id) ||
      str(org.org_id) ||
      str(org.orgId),
    organizationName:
      str(info.organization_name) ||
      str(info.organizationName) ||
      str(org.name) ||
      str(org.org_name) ||
      str(org.orgName),
  };
}

export function isPatRefresh(refresh: string): boolean {
  return refresh.startsWith(`${PAT_REFRESH_PREFIX}|`);
}

/** Encode a PAT credential's refresh field. */
export function encodePatRefresh(pat: string, jobRefreshToken: string, userID: string, machineID: string): string {
  return [PAT_REFRESH_PREFIX, pat, jobRefreshToken, userID, machineID].join("|");
}

/** Decode a PAT credential's refresh field. */
export function decodePatRefresh(refresh: string): {
  pat: string;
  jobRefreshToken: string;
  userID: string;
  machineID: string;
} {
  const parts = refresh.split("|");
  return {
    pat: parts[1] || "",
    jobRefreshToken: parts[2] || "",
    userID: parts[3] || "",
    machineID: parts[4] || "",
  };
}

/**
 * Exchange a Qoder Personal Access Token (pt-...) for a short-lived Job Token
 * (jt-...). PATs cannot authenticate API calls directly; they must first be
 * exchanged. This mirrors the official qodercli/qoderclicn flow:
 *   POST /api/v1/jobToken/exchange { personal_token } -> { token, refresh_token, expires_at }
 * The exchange endpoint does not require a COSY signature.
 */
export async function exchangeJobToken(pat: string, mode: QoderMode, signal?: AbortSignal): Promise<PatExchangeResult> {
  const res = await fetchWithSignal(
    getQoderExchangeURL(mode),
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": UA,
        "Cosy-Version": QODER_OPENAPI_COSY_VERSION,
        "Cosy-ClientType": QODER_CLIENT_TYPE,
      },
      body: JSON.stringify({ personal_token: pat }),
    },
    signal,
  );

  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    throw new Error(`Qoder PAT exchange failed: status ${res.status}`);
  }

  const data = (await (signal ? readResponseText(res.body, signal, MAX_JSON_BYTES).then(JSON.parse) : res.json()).catch(
    () => {
      signal?.throwIfAborted();
      throw new Error("Qoder PAT exchange returned invalid JSON");
    },
  )) as {
    token?: string;
    refresh_token?: string;
    expires_at?: string;
    expires_in?: number;
  };

  if (!data?.token) {
    throw new Error("Qoder PAT exchange returned no job token");
  }

  return {
    jobToken: data.token,
    jobRefreshToken: data.refresh_token || "",
    expiresAt: parseJobTokenExpiry(data),
  };
}

/** Fetch user profile using a job token (jt-...). Best-effort. */
export async function fetchUserInfo(
  jobToken: string,
  mode: QoderMode,
  signal?: AbortSignal,
): Promise<{ userID: string; email: string; name: string; organizationId: string; organizationName: string }> {
  let userID = "";
  let email = "";
  let name = "";
  let organizationId = "";
  let organizationName = "";
  try {
    const res = await fetchWithSignal(
      getQoderUserInfoURL(mode),
      {
        headers: {
          Authorization: `Bearer ${jobToken}`,
          Accept: "application/json",
          "User-Agent": UA,
          "Cosy-Version": QODER_OPENAPI_COSY_VERSION,
          "Cosy-ClientType": QODER_CLIENT_TYPE,
        },
      },
      signal,
    );
    if (res.ok) {
      const info = (await (signal
        ? readResponseText(res.body, signal, MAX_JSON_BYTES).then(JSON.parse)
        : res.json())) as {
        id?: string;
        email?: string;
        name?: string;
        username?: string;
        organization_id?: string;
        organization_name?: string;
        organization?: Record<string, unknown>;
      };
      userID = info.id || "";
      email = info.email || "";
      name = info.name || info.username || "";
      // A personal account names no organization; a Teams/enterprise one
      // names its organization here. The fields are kept on the session so
      // enterprise requests can carry them (see cosy.ts).
      const org = parseOrganization(info as unknown as Record<string, unknown>);
      organizationId = org.organizationId;
      organizationName = org.organizationName;
    } else {
      void res.body?.cancel().catch(() => {});
    }
  } catch {
    signal?.throwIfAborted();
  }
  return { userID, email, name, organizationId, organizationName };
}

/**
 * Build full Qoder credentials from a Personal Access Token.
 * Exchanges the PAT for a job token, resolves identity, and keeps the PAT
 * in the session's own `pat` field so the token can be re-exchanged on
 * expiry. `refresh` is the job refresh token itself — the PAT is never
 * packed into it anymore.
 */
export async function credentialsFromPat(
  pat: string,
  mode: QoderMode,
  signal?: AbortSignal,
): Promise<OAuthCredentials> {
  const region = getQoderRegionConfig(mode);
  const { jobToken, jobRefreshToken, expiresAt } = await exchangeJobToken(pat, mode, signal);
  const { userID, email, name, organizationId, organizationName } = await fetchUserInfo(jobToken, mode, signal);
  const machineID = getMachineId();

  return {
    refresh: jobRefreshToken,
    access: jobToken,
    expires: expiresAt - 5 * 60 * 1000, // 5 min buffer
    userID,
    email: email || region.userEmailFallback,
    name: name || region.userNameFallback,
    machineID,
    organizationId,
    organizationName,
    pat,
    patAuth: true,
  } as QoderSession;
}
