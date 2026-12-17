import type { OAuthCredentials } from "@earendil-works/pi-ai";
import { getMachineId } from "../cosy.js";
import { fetchWithSignal, readResponseText, withRequestTimeout } from "../protocol/transport.js";
import {
  getQoderDeviceRefreshURL,
  getQoderJobRefreshURL,
  getQoderJobTokenURL,
  getQoderRegionConfig,
  type QoderMode,
} from "../region.js";
import { parseDeviceTokenExpiry, parseJobTokenExpiry } from "./expiry.js";
import { credentialsFromPat, decodePatRefresh, isPatRefresh } from "./pat.js";

/**
 * The one credential shape every login path produces and every refresh
 * path consumes.
 *
 * Before this, the two sign-in paths produced two different shapes that
 * only happened to share the `OAuthCredentials` fields: a device login
 * stored the *device* token as `access` and packed
 * `refresh|userID|machineID` into `refresh`, while a PAT login stored the
 * *job* token as `access` and packed
 * `pat|pat|jobRefresh|userID|machineID` into `refresh`. Refresh, usage and
 * chat each re-derived the missing pieces from a different side channel
 * (auth.json, a fresh userinfo fetch, a placeholder uid), and the CN path
 * had no device login at all. Magpie's qoder plugin keeps one account
 * record instead: the chat token, its refresh token, the device token and
 * its refresh token, the PAT, and a `deviceChat` flag are separate fields
 * on the same credential, and one `renew` dispatches on them.
 *
 * That is what this module is: `access` is always the chat token (a job
 * token, or the device token when `deviceChat` is set), `refresh` is
 * always that token's refresh token, the device pair lives in
 * `deviceToken`/`deviceRefresh`, and a PAT lives in `pat` — never packed
 * into `refresh` again. Credentials written by older releases are
 * recognised on read by {@link normalizeSession} and upgraded in place.
 */
export interface QoderSession extends OAuthCredentials {
  userID: string;
  email: string;
  name: string;
  machineID: string;
  /** Device token from the device flow; also the usage/campaigns token. */
  deviceToken?: string;
  /** Refresh token for the device token. */
  deviceRefresh?: string;
  /** The PAT this session came from, when it did; kept for re-exchange. */
  pat?: string;
  /** True when this session's PAT is the renewal source. */
  patAuth?: boolean;
  /**
   * The organization this account belongs to (Teams/enterprise), as read
   * from user info at login (`organization_id` / `organization_name`, or a
   * nested `organization` object — magpie's `orgOf`). A personal account
   * names none. Kept on the session so enterprise requests can carry it;
   * the personal providers never send it.
   */
  organizationId?: string;
  organizationName?: string;
  /** True when the device token itself is the chat token. */
  deviceChat?: boolean;
  /**
   * Internal: a pre-unification device login (`refresh|user|machine`),
   * whose device token has never been traded for a job token. The first
   * refresh tries the trade once, so the session upgrades to a job token.
   */
  legacyDevice?: boolean;
}

/** A sign-in Qoder has refused: the account needs signing in again. */
export class SignInGone extends Error {
  readonly expired = true;
  constructor(message: string) {
    super(message);
    this.name = "SignInGone";
  }
}

const UA = "pi-provider-qoder";
const RENEWAL_TIMEOUT_MS = 30_000;

/** `true` when a chat failure means the token lapsed (code 105), not a bad request. */
export function isLapsedAuthError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  // "10605" must not match: the code is 105 on its own, or the words.
  return /"code"\s*:\s*"?105"?\b|code[:\s]+105\b|Login expired/i.test(message);
}

/**
 * Read a stored credential into the unified shape. Older releases packed
 * extra state into `refresh`:
 * - `pat|pat|jobRefresh|userID|machineID` → PAT session, refresh is the job refresh.
 * - `refreshToken|userID|machineID` → pre-unification device login: the
 *   stored `access` is the device token itself, so the session chats on it
 *   until the first refresh trades it for a job token.
 */
export function normalizeSession(credentials: OAuthCredentials): QoderSession {
  const session = credentials as QoderSession;
  const refresh = credentials.refresh || "";
  if (isPatRefresh(refresh)) {
    const decoded = decodePatRefresh(refresh);
    return {
      ...session,
      refresh: decoded.jobRefreshToken,
      pat: decoded.pat,
      patAuth: true,
      userID: session.userID || decoded.userID,
      machineID: session.machineID || decoded.machineID,
    };
  }
  const parts = refresh.split("|");
  if (parts.length === 3 && parts[0] && parts[1] && parts[2]) {
    return {
      ...session,
      refresh: parts[0],
      deviceToken: session.access,
      deviceRefresh: parts[0],
      deviceChat: true,
      legacyDevice: true,
      userID: session.userID || parts[1],
      machineID: session.machineID || parts[2],
    };
  }
  return session;
}

interface TokenPair {
  token: string;
  refreshToken: string;
  expires: number;
}

async function postTokenPair(
  url: string,
  body: Record<string, unknown>,
  bearer?: string,
  signal?: AbortSignal,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetchWithSignal(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": UA,
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify(body),
    },
    signal,
  );
  const text = await (signal ? readResponseText(response.body, signal, 16_384) : response.text()).catch(() => "");
  signal?.throwIfAborted();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {}
  return { status: response.status, json };
}

/** Trade a job refresh token for a new pair; 400/401/403 means the sign-in is gone. */
export async function refreshJobTokenPair(
  session: QoderSession,
  mode: QoderMode,
  signal?: AbortSignal,
): Promise<TokenPair> {
  if (!session.refresh?.trim()) {
    throw new SignInGone("Qoder sign-in lapsed; sign in again (no refresh token)");
  }
  const { status, json } = await postTokenPair(
    getQoderJobRefreshURL(mode),
    { refresh_token: session.refresh },
    undefined,
    signal,
  );
  if (status === 400 || status === 401 || status === 403) {
    throw new SignInGone(`Qoder sign-in has expired — sign in again (job token refresh: status ${status})`);
  }
  if (status !== 200) {
    throw new Error(`Qoder job token refresh failed: ${status}`);
  }
  const token = String(json.token ?? json.device_token ?? json.access_token ?? "").trim();
  const refreshToken = String(json.refresh_token ?? json.refreshToken ?? "").trim();
  if (!token || !refreshToken) {
    throw new Error("Qoder job token refresh returned an incomplete token pair");
  }
  return { token, refreshToken, expires: parseJobTokenExpiry(json) - 5 * 60 * 1000 };
}

/** Trade a device refresh token for a new pair. */
export async function refreshDeviceTokenPair(
  session: QoderSession,
  mode: QoderMode,
  forChat: boolean,
  signal?: AbortSignal,
): Promise<TokenPair> {
  const refresh = session.deviceRefresh || (session.deviceChat ? session.refresh : "");
  if (!refresh?.trim()) {
    if (forChat) throw new SignInGone("Qoder sign-in lapsed; sign in again (no device refresh token)");
    throw new Error("Qoder device token refresh: missing refresh token; sign in again");
  }
  const { status, json } = await postTokenPair(
    getQoderDeviceRefreshURL(mode),
    { refresh_token: refresh },
    undefined,
    signal,
  );
  if (status === 400 || status === 401 || status === 403) {
    // A device token that is also the chat token lapses the account; one
    // that only serves the account pages (usage) does not — chat still works.
    if (forChat) {
      throw new SignInGone(`Qoder sign-in has expired — sign in again (device token refresh: status ${status})`);
    }
    const error = new Error(
      `Qoder usage is unavailable: Qoder refused the account-page sign-in (chat still works) — sign in again to see usage (device token refresh: status ${status})`,
    );
    (error as Error & { refused?: boolean }).refused = true;
    throw error;
  }
  if (status !== 200) {
    throw new Error(`Qoder device token refresh failed: ${status}`);
  }
  const token = String(json.token ?? json.device_token ?? "").trim();
  const refreshToken = String(json.refresh_token ?? "").trim();
  if (!token || !refreshToken) {
    throw new Error("Qoder device token refresh returned an incomplete token pair");
  }
  return { token, refreshToken, expires: parseDeviceTokenExpiry(json) - 5 * 60 * 1000 };
}

/**
 * Trade a device token for a job token (`POST /api/v1/me/jobToken`).
 * Returns null when Qoder refuses the trade (4xx): both sites' device tokens
 * are valid chat tokens, so refusal falls back to `deviceChat` rather than
 * failing login.
 */
export async function tradeDeviceTokenForJobToken(
  deviceToken: string,
  mode: QoderMode,
  signal?: AbortSignal,
): Promise<TokenPair | null> {
  const region = getQoderRegionConfig(mode);
  const { status, json } = await postTokenPair(
    getQoderJobTokenURL(mode),
    { clientId: region.clientId },
    deviceToken,
    signal,
  );
  if (status === 200) {
    const token = String(json.token ?? "").trim();
    if (!token) throw new Error("Qoder job token trade returned an empty token");
    return {
      token,
      refreshToken: String(json.refresh_token ?? json.refreshToken ?? "").trim(),
      expires: parseJobTokenExpiry(json) - 5 * 60 * 1000,
    };
  }
  if (status >= 400 && status < 500) return null;
  throw new Error(`Qoder job token trade failed: ${status}`);
}

// ── Single-flight refresh ────────────────────────────────────────────────
// Qoder spends a refresh token once, so two concurrent refreshes would spend
// it twice and strand one caller with a dead token. Magpie serialises
// refreshes behind one lock per plugin and remembers what each spent token
// gave (`spent`), so a caller handed a stale credential follows the renewal
// instead of spending the token again. Same idea here, per provider.

const refreshLocks = new Map<string, Promise<QoderSession>>();
const spentRefreshes = new Map<string, { session: QoderSession; at: number }>();
const deviceRefreshLocks = new Map<string, Promise<QoderSession>>();
const spentDeviceRefreshes = new Map<string, { session: QoderSession; at: number }>();
const KEEP_SPENT_MS = 60 * 60 * 1000;

/** Clear process-memory refresh state (used by tests that mutate credentials). */
export function clearQoderSessionCaches(): void {
  refreshLocks.clear();
  spentRefreshes.clear();
  deviceRefreshLocks.clear();
  spentDeviceRefreshes.clear();
}

function recordSpentIn(
  map: Map<string, { session: QoderSession; at: number }>,
  spentRefresh: string,
  session: QoderSession,
): QoderSession {
  const now = Date.now();
  for (const [key, value] of map) {
    if (now - value.at > KEEP_SPENT_MS) map.delete(key);
  }
  if (spentRefresh) map.set(spentRefresh, { session, at: now });
  return session;
}

function followSpentIn(
  map: Map<string, { session: QoderSession; at: number }>,
  refresh: string | undefined,
): QoderSession | null {
  if (!refresh) return null;
  const spent = map.get(refresh);
  if (!spent || Date.now() - spent.at > KEEP_SPENT_MS) return null;
  return spent.session;
}

function recordSpent(spentRefresh: string, session: QoderSession): QoderSession {
  return recordSpentIn(spentRefreshes, spentRefresh, session);
}

function followSpent(session: QoderSession): QoderSession | null {
  const refresh = session.deviceChat ? session.deviceRefresh || session.refresh : session.refresh;
  return followSpentIn(spentRefreshes, refresh);
}

async function refreshSessionInner(
  credentials: OAuthCredentials,
  mode: QoderMode,
  signal: AbortSignal,
): Promise<QoderSession> {
  const session = normalizeSession(credentials);
  const spent = followSpent(session);
  if (spent) return spent;
  const spentRefresh = session.deviceChat ? session.deviceRefresh || session.refresh : session.refresh;

  // A pre-unification device login upgrades to a job token on its first
  // refresh: trade the device token, and keep chatting on it when Qoder
  // refuses the trade. A trade hiccup (5xx / network) falls through to the
  // device refresh below.
  if (session.legacyDevice && session.deviceToken) {
    try {
      const job = await tradeDeviceTokenForJobToken(session.deviceToken, mode, signal);
      if (job?.token) {
        return recordSpent(spentRefresh, {
          ...session,
          access: job.token,
          refresh: job.refreshToken,
          deviceChat: false,
          legacyDevice: false,
          expires: job.expires,
        });
      }
    } catch {
      signal.throwIfAborted();
      // Fall through to the device refresh.
    }
  }

  // The device token is the chat token: renew it as a device token, and the
  // new pair is both the chat pair and the device pair.
  if (session.deviceChat) {
    const device = await refreshDeviceTokenPair(session, mode, true, signal);
    return recordSpent(spentRefresh, {
      ...session,
      access: device.token,
      refresh: device.refreshToken,
      deviceToken: device.token,
      deviceRefresh: device.refreshToken,
      expires: device.expires,
    });
  }

  // The normal path: renew the job token. A refused job refresh is not
  // retried on the same token — try the other renewal sources instead.
  try {
    const job = await refreshJobTokenPair(session, mode, signal);
    return recordSpent(spentRefresh, {
      ...session,
      access: job.token,
      refresh: job.refreshToken,
      expires: job.expires,
    });
  } catch (error) {
    if (!(error instanceof SignInGone)) throw error;
    // The device token may still be good: trade it for a fresh job token.
    if (session.deviceToken) {
      try {
        const job = await tradeDeviceTokenForJobToken(session.deviceToken, mode, signal);
        if (job?.token) {
          return recordSpent(spentRefresh, {
            ...session,
            access: job.token,
            refresh: job.refreshToken,
            expires: job.expires,
          });
        }
      } catch {
        signal.throwIfAborted();
        // Fall through to the PAT re-exchange below.
      }
    }
    // A PAT account's job refresh lapses after ~2 days while the PAT lasts
    // up to a year: exchange the PAT again instead of asking to sign in.
    if (session.patAuth && session.pat) {
      const renewed = (await credentialsFromPat(session.pat, mode, signal)) as QoderSession;
      return recordSpent(spentRefresh, {
        ...renewed,
        deviceToken: session.deviceToken,
        deviceRefresh: session.deviceRefresh,
      });
    }
    throw error;
  }
}

/**
 * Renew a session, dispatching on what kind of session it is: job token,
 * device-chat token, or PAT-backed. Concurrent callers for the same
 * provider share one in-flight renewal, and a caller holding a refresh
 * token this process already spent follows what that spend gave.
 */
export function refreshSession(credentials: OAuthCredentials, mode: QoderMode): Promise<QoderSession> {
  const providerID = getQoderRegionConfig(mode).providerID;
  const inFlight = refreshLocks.get(providerID);
  if (inFlight) return inFlight;
  // One turn can stop waiting without cancelling the renewal shared by other turns.
  const run = withRequestTimeout(undefined, RENEWAL_TIMEOUT_MS, (signal, arm) => {
    arm("credential renewal");
    return refreshSessionInner(credentials, mode, signal);
  }).finally(() => {
    if (refreshLocks.get(providerID) === run) refreshLocks.delete(providerID);
  });
  refreshLocks.set(providerID, run);
  return run;
}

/**
 * Rotate a session's device token pair (used when the usage endpoint refuses
 * the current device token).
 *
 * When `deviceChat` is set, the device token is also the chat token, so
 * renewal delegates to {@link refreshSession}: chat and usage share one
 * single-flight lock and spent-token cache, and `access`/`refresh`/`expires`
 * stay in sync with `deviceToken`/`deviceRefresh`.
 *
 * When the session chats on a separate job token, only `deviceToken` and
 * `deviceRefresh` rotate behind a dedicated single-flight lock and
 * spent-token cache, leaving the job token pair untouched.
 */
export function refreshDeviceToken(credentials: OAuthCredentials, mode: QoderMode): Promise<QoderSession> {
  const session = normalizeSession(credentials);
  if (session.deviceChat) {
    return refreshSession(session, mode);
  }
  const providerID = getQoderRegionConfig(mode).providerID;
  let inFlight = deviceRefreshLocks.get(providerID);
  if (!inFlight) {
    const run = withRequestTimeout(undefined, RENEWAL_TIMEOUT_MS, async (signal, arm) => {
      arm("device token renewal");
      const spent = followSpentIn(spentDeviceRefreshes, session.deviceRefresh);
      if (spent) return spent;
      const spentRefresh = session.deviceRefresh || "";
      const device = await refreshDeviceTokenPair(session, mode, false, signal);
      const rotated: QoderSession = {
        ...session,
        deviceToken: device.token,
        deviceRefresh: device.refreshToken,
      };
      return recordSpentIn(spentDeviceRefreshes, spentRefresh, rotated);
    }).finally(() => {
      if (deviceRefreshLocks.get(providerID) === run) deviceRefreshLocks.delete(providerID);
    });
    deviceRefreshLocks.set(providerID, run);
    inFlight = run;
  }
  return inFlight.then((rotated) => ({
    ...session,
    deviceToken: rotated.deviceToken,
    deviceRefresh: rotated.deviceRefresh,
  }));
}

/** Identity fallback for a session with no stored identity. */
export function sessionWithIdentityFallback(session: QoderSession, mode: QoderMode): QoderSession {
  const region = getQoderRegionConfig(mode);
  return {
    ...session,
    userID: session.userID || "qoder-user",
    email: session.email || region.userEmailFallback,
    name: session.name || region.userNameFallback,
    machineID: session.machineID || getMachineId(),
  };
}
