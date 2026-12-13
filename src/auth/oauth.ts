import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import { updateQoderModelsCache } from "../catalog.js";
import { getMachineId } from "../cosy.js";
import { getQoderRegionConfig, type QoderMode } from "../region.js";
import { interactiveLogin } from "./login.js";
import { credentialsFromPat, fetchUserInfo } from "./pat.js";
import { clearQoderSessionCaches, normalizeSession, type QoderSession, refreshSession, SignInGone } from "./session.js";

/**
 * The host-facing auth surface: login and refresh entry points pi/OMP
 * call, plus the auth.json side channel. The protocol itself lives in
 * session.ts (one credential shape, one refresh dispatcher), device.ts
 * (device flow) and pat.ts (PAT exchange); this file only adapts those to
 * the host's OAuth hooks and its auth store.
 */
export type { QoderSession as QoderCredentials } from "./session.js";

/**
 * `AuthStorage` is not part of every pi-coding-agent release's public exports,
 * so it is read off the module namespace instead of imported by name: a missing
 * export must degrade to the auth-file fallback below, not break the build.
 *
 * The module is imported only when the environment-PAT path below needs it. pi
 * resolves this specifier to its unbundled entry, so a module-scope namespace
 * import loads thousands of modules and costs 170-340ms of every startup, while
 * every other path never reads `AuthStorage`.
 */
type AuthStorageLike = {
  create?: () => { set: (providerID: string, credentials: unknown) => void };
};

let authStoragePromise: Promise<AuthStorageLike | undefined> | undefined;

function loadAuthStorage(): Promise<AuthStorageLike | undefined> {
  authStoragePromise ??= import("@earendil-works/pi-coding-agent").then(
    (namespace) => (namespace as unknown as { AuthStorage?: AuthStorageLike }).AuthStorage,
    () => undefined,
  );
  return authStoragePromise;
}

const identityCache = new Map<string, QoderSession>();

function getHomeDir(): string {
  return process.env.HOME || process.env.USERPROFILE || homedir();
}

function getAuthFilePath(): string {
  return join(process.env.PI_CODING_AGENT_DIR || join(getHomeDir(), ".pi", "agent"), "auth.json");
}

/** Memoized parse of auth.json; invalidated on save. undefined = not loaded. */
let authFileMem: { path: string; data: Record<string, unknown> } | null | undefined;

/** Clear process-memory auth caches (used by tests that mutate auth.json). */
export function clearQoderAuthMemCache(): void {
  authFileMem = undefined;
  identityCache.clear();
  clearQoderSessionCaches();
}

function readAuthFileCached(): Record<string, unknown> | null {
  const authPath = getAuthFilePath();
  if (authFileMem !== undefined) {
    if (authFileMem === null) return null;
    if (authFileMem.path === authPath) return authFileMem.data;
  }
  if (!existsSync(authPath)) {
    authFileMem = null;
    return null;
  }
  try {
    const data = JSON.parse(readFileSync(authPath, "utf-8")) as Record<string, unknown>;
    authFileMem = { path: authPath, data };
    return data;
  } catch {
    authFileMem = null;
    return null;
  }
}

/** Return the PAT exposed through the environment for a provider mode. */
export function getQoderPatForMode(mode: QoderMode): string {
  for (const envName of getQoderRegionConfig(mode).patEnvNames) {
    const value = process.env[envName];
    if (value) return value;
  }
  return "";
}

/**
 * Persist a session to pi's auth file. The host persists login/refresh
 * results itself; this covers hosts whose store is not visible here (OMP
 * keeps credentials in its own agent.db) and the stream's in-turn relogin.
 */
export function saveCredentialsToAuthFile(providerID: string, credentials: OAuthCredentials): void {
  try {
    const authPath = getAuthFilePath();
    const dir = dirname(authPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const existing = readAuthFileCached();
    const auth: Record<string, unknown> = existing ? { ...existing } : {};
    auth[providerID] = { type: "oauth", ...credentials };
    writeFileSync(authPath, JSON.stringify(auth, null, 2), { encoding: "utf-8", mode: 0o600 });
    authFileMem = { path: authPath, data: auth };
    const q = credentials as QoderSession;
    if (q.access && q.userID) {
      identityCache.set(`${providerID}:${q.access}`, q);
    }
  } catch (err) {
    console.error(`[pi-provider-qoder] Failed to write auth storage for ${providerID}:`, err);
  }
}

/** Exchange an environment PAT before pi resolves its initial model. */
export async function autoLoginQoderFromEnvironment(providerID: string, mode: QoderMode): Promise<void> {
  const pat = getQoderPatForMode(mode);
  if (!pat) return;

  // An explicitly supplied PAT is authoritative. The auth file only stores
  // the exchanged job token, so it cannot tell us whether the environment
  // token changed. Re-exchange it on startup to avoid silently using an old
  // account's credentials.
  const credentials = await credentialsFromPat(pat, mode);

  const AuthStorage = await loadAuthStorage();
  if (typeof AuthStorage?.create === "function") {
    try {
      const authStorage = AuthStorage.create();
      authStorage.set(providerID, { type: "oauth", ...credentials });
    } catch {
      saveCredentialsToAuthFile(providerID, credentials);
    }
  } else {
    saveCredentialsToAuthFile(providerID, credentials);
  }

  const qCreds = credentials as QoderSession;
  // Wait for the model cache before the provider is registered. This matters
  // for `pi --list-models`, which can exit before background work completes.
  await updateQoderModelsCache(qCreds.access, qCreds.userID, qCreds.name, qCreds.email, mode);
}

/**
 * Read the Qoder identity (userID/email/name/machineID) from pi's own auth
 * store. pi persists the full OAuthCredentials there on login/refresh and keeps
 * it up to date, so there is no need to maintain a separate credentials cache.
 *
 * Note: the auth.json path/shape is a pi internal convention, not a public API.
 * This is best-effort and falls back to null so callers can use placeholders.
 */
export function getCachedCredentials(_accessToken: string, providerID = "qoder"): QoderSession | null {
  const auth = readAuthFileCached();
  if (!auth) return null;
  const creds = (auth[providerID] || (providerID === "qoder" ? auth.qoder : null)) as QoderSession | null;
  if (creds?.userID || creds?.access) {
    const session = normalizeSession(creds as OAuthCredentials);
    if (session.access && session.userID) {
      identityCache.set(`${providerID}:${session.access}`, session);
    }
    return session;
  }
  return null;
}

/**
 * Resolve the Qoder identity (userID/email/name/machineID) for a chat request.
 * OMP (17.x) persists login credentials in its own agent.db, not in
 * ~/.pi/agent/auth.json, so the provider-side cache is frequently empty and the
 * COSY payload would fall back to uid "qoder-user" -> Qoder CN rejects it with
 * "Login expired" (105). Fetch the identity from the job token when the cache
 * misses (in-memory cached), and persist it so later requests skip the fetch.
 */
export async function resolveQoderIdentity(
  accessToken: string,
  providerID: string,
  mode: QoderMode,
  signal?: AbortSignal,
): Promise<QoderSession> {
  const region = getQoderRegionConfig(mode);
  const cacheKey = `${providerID}:${accessToken}`;
  const mem = identityCache.get(cacheKey);
  if (mem?.userID) return mem;

  const cached = getCachedCredentials(accessToken, providerID);
  if (cached?.userID) {
    identityCache.set(cacheKey, cached);
    return cached;
  }

  const info = await fetchUserInfo(accessToken, mode, signal);
  signal?.throwIfAborted();
  const machineID = getMachineId();
  const creds: QoderSession = {
    access: accessToken,
    userID: info.userID || "qoder-user",
    email: info.email || region.userEmailFallback,
    name: info.name || region.userNameFallback,
    machineID,
    organizationId: info.organizationId,
    organizationName: info.organizationName,
    refresh: "",
    expires: 0,
  };
  identityCache.set(cacheKey, creds);
  saveCredentialsToAuthFile(providerID, creds);
  return creds;
}

export async function loginQoderForMode(
  callbacks: OAuthLoginCallbacks,
  mode: QoderMode,
  providerID: string = getQoderRegionConfig(mode).providerID,
): Promise<OAuthCredentials> {
  // 1. Try environment variables first (PAT). A PAT (pt-...) must be exchanged
  //    for a short-lived job token before it can be used — credentialsFromPat
  //    handles the exchange + identity resolution.
  const pat = getQoderPatForMode(mode);
  if (pat) {
    try {
      const creds = await credentialsFromPat(pat, mode);
      return finishLogin(providerID, creds, mode);
    } catch {
      // Fall through to interactive login if PAT exchange fails.
    }
  }

  // 2. Interactive login: PAT prompt first, then the device flow — the same
  //    on both sites (see login.ts).
  const creds = await interactiveLogin(callbacks, mode);
  return finishLogin(providerID, creds, mode);
}

async function finishLogin(providerID: string, creds: OAuthCredentials, mode: QoderMode): Promise<OAuthCredentials> {
  const qCreds = creds as QoderSession;
  // Wait for the model cache (bounded) so the host's post-login refresh
  // sees the real catalog instead of the static fallback.
  await awaitModelsCacheAfterLogin(qCreds.access, qCreds.userID, qCreds.name, qCreds.email, mode);
  // Persist the resolved identity locally so chat requests can resolve the real uid.
  // OMP (17.x) stores login credentials in its own agent.db, not in
  // ~/.pi/agent/auth.json, so without this the chat COSY payload would
  // fall back to uid "qoder-user" and Qoder CN rejects it with
  // "Login expired" (105).
  saveCredentialsToAuthFile(providerID, creds);
  return creds;
}

/** Bound on waiting for the model cache after login (matches the model picker's refresh timeout). */
const LOGIN_MODEL_CACHE_TIMEOUT_MS = 15_000;

/**
 * Wait for the model cache to refresh after login, bounded so a slow catalog
 * fetch cannot block login. The host runs an offline model refresh right after
 * login returns; if the cache is still cold at that point the provider keeps
 * serving the static fallback list until the process restarts. Best-effort:
 * on timeout or failure the refreshModels hook fetches again on the next
 * online refresh (model picker / session start).
 */
async function awaitModelsCacheAfterLogin(
  access: string,
  userID: string,
  name: string,
  email: string,
  mode: QoderMode,
): Promise<void> {
  // Retain the fallback timer so it can be cleared: without this, a refresh
  // that finishes early leaves the 15s timeout scheduled and the Node process
  // cannot exit naturally until it fires.
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      updateQoderModelsCache(access, userID, name, email, mode),
      new Promise((resolve) => {
        timeout = setTimeout(resolve, LOGIN_MODEL_CACHE_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // Best-effort: login succeeds even if the catalog fetch fails.
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

/**
 * The host's refresh hook, now a thin call into the unified refresh
 * dispatcher (session.ts): one shape, one endpoint per token kind, one
 * in-flight renewal per provider, PAT re-exchange when the job refresh
 * lapses.
 *
 * A refused sign-in (`SignInGone`) is rethrown: the old code extended the
 * token's validity by an hour on *every* refresh failure, which masked a
 * lapsed sign-in as a live one until chat died with 105. A transient
 * failure (network / 5xx) still buys an hour, as Qoder tokens are
 * long-lived and a hiccup should not sign the user out.
 */
export async function refreshQoderTokenForMode(
  credentials: OAuthCredentials,
  mode: QoderMode,
): Promise<OAuthCredentials> {
  try {
    const refreshed = await refreshSession(credentials, mode);
    const qCreds = refreshed as QoderSession;
    updateQoderModelsCache(qCreds.access, qCreds.userID, qCreds.name, qCreds.email, mode).catch(() => {});
    return refreshed;
  } catch (error) {
    if (error instanceof SignInGone) throw error;
    return {
      ...credentials,
      expires: Date.now() + 60 * 60 * 1000, // extend 1 hour to retry later
    };
  }
}
