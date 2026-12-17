import type { OAuthCredentials } from "@earendil-works/pi-ai";
import { waitWithSignal } from "../protocol/transport.js";
import { getQoderRegionConfig, getQoderUsageURL, type QoderMode } from "../region.js";
import { saveCredentialsToAuthFile } from "./oauth.js";
import { normalizeSession, refreshDeviceToken } from "./session.js";

export interface QoderQuotaBucket {
  total?: number;
  used?: number;
  remaining?: number;
  unit?: string;
}

export interface QoderQuotaSnapshot {
  userQuota?: QoderQuotaBucket;
  addOnQuota?: QoderQuotaBucket;
  orgResourcePackage?: QoderQuotaBucket;
  /** Account-period expiration, in Unix milliseconds as supplied by Qoder. */
  expiresAt?: number;
}

export interface QoderProviderUsage {
  summary?: string;
  subscriptionTitle?: string;
  resetAt?: string;
  manageUrl?: string;
  usageBuckets?: Array<{
    id: string;
    label: string;
    usedDisplay: string;
    limitDisplay?: string;
    unit?: string;
    resetAt?: string;
  }>;
  raw?: Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function quotaNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function normalizeBucket(value: unknown, totalKey: "total" | "cap" = "total"): QoderQuotaBucket | undefined {
  const raw = asRecord(value);
  if (!raw) return undefined;
  const total = quotaNumber(raw[totalKey]);
  const used = quotaNumber(raw.used);
  const remaining = quotaNumber(raw.remaining);
  if (total === undefined && used === undefined && remaining === undefined) return undefined;
  const unit = typeof raw.unit === "string" && raw.unit.trim() ? raw.unit.trim() : undefined;
  return { total, used, remaining, unit };
}

/** Missing values stay missing; never infer prices, units, or usage across buckets. */
export function normalizeQoderQuotaSnapshot(value: unknown): QoderQuotaSnapshot | undefined {
  const raw = asRecord(value);
  if (!raw) return undefined;
  const userQuota = normalizeBucket(raw.userQuota);
  const addOnQuota = normalizeBucket(raw.addOnQuota);
  const orgRaw = asRecord(raw.orgResourcePackage);
  const orgResourcePackage = normalizeBucket(orgRaw, orgRaw && "cap" in orgRaw ? "cap" : "total");
  if (!userQuota && !addOnQuota && !orgResourcePackage) return undefined;
  const expiration = quotaNumber(raw.expiresAt);
  // Qoder's existing provider contract uses Unix milliseconds. Do not guess a
  // different unit or let an out-of-range date throw during display formatting.
  const expiresAt = expiration !== undefined && expiration <= 8.64e15 ? expiration : undefined;
  return { userQuota, ...(addOnQuota ? { addOnQuota } : {}), orgResourcePackage, expiresAt };
}

/** The usage endpoint refused the token (401/403): rotate and retry once. */
class UsageRefusedError extends Error {
  constructor(status: number) {
    super(`Failed to fetch Qoder usage (${status})`);
    this.name = "UsageRefusedError";
  }
}

async function fetchUsageWithToken(mode: QoderMode, token: string, signal?: AbortSignal): Promise<Response> {
  const response = await fetch(getQoderUsageURL(mode), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "User-Agent": "pi-provider-qoder",
    },
    signal,
  });

  if (!response.ok) {
    // Do not expose a server-controlled statusText or body in UI errors.
    if (response.status === 401 || response.status === 403) throw new UsageRefusedError(response.status);
    throw new Error(`Failed to fetch Qoder usage (${response.status})`);
  }
  return response;
}

export async function fetchQoderUsageForMode(
  credentials: OAuthCredentials,
  mode: QoderMode,
  signal?: AbortSignal,
): Promise<QoderProviderUsage> {
  const region = getQoderRegionConfig(mode);
  const session = normalizeSession(credentials);
  // Usage reads on the device token when the session has one (magpie's
  // `usageEnv`); a PAT account has none, so its job token signs the read.
  // The device token has no recorded expiry and is rotated when refused.
  const token = session.deviceToken || session.access;
  const response = await fetchUsageWithToken(mode, token, signal).catch(async (error) => {
    if ((session.deviceToken || session.deviceChat) && error instanceof UsageRefusedError) {
      const renewal = refreshDeviceToken(session, mode);
      if (signal) renewal.catch(() => {});
      const rotated = signal ? await waitWithSignal(renewal, signal) : await renewal;
      saveCredentialsToAuthFile(region.providerID, rotated);
      const nextToken = rotated.deviceToken && rotated.deviceToken !== token ? rotated.deviceToken : rotated.access;
      return fetchUsageWithToken(mode, nextToken, signal);
    }
    throw error;
  });

  const raw = asRecord(await response.json());
  if (!raw) throw new Error("Invalid Qoder usage response");
  const snapshot = normalizeQoderQuotaSnapshot(raw);
  const resetAt = snapshot?.expiresAt === undefined ? undefined : new Date(snapshot.expiresAt).toISOString();
  const usageBuckets: NonNullable<QoderProviderUsage["usageBuckets"]> = [];

  for (const [id, label, bucket] of [
    ["user-quota", "User Quota", snapshot?.userQuota],
    ["add-on-quota", "Add-on Credits", snapshot?.addOnQuota],
    ["org-resource-package", "Org Resource Package", snapshot?.orgResourcePackage],
  ] as const) {
    if (!bucket) continue;
    usageBuckets.push({
      id,
      label,
      usedDisplay: bucket.used === undefined ? "unknown" : bucket.used.toFixed(2),
      limitDisplay: bucket.total?.toFixed(2),
      unit: bucket.unit,
      resetAt,
    });
  }

  const personal = snapshot?.userQuota;
  const remainingText =
    personal?.remaining === undefined
      ? ""
      : `${personal.remaining.toFixed(2)}${personal.unit ? ` ${personal.unit}` : ""} remaining`;
  const addOn = snapshot?.addOnQuota;
  const addOnText =
    addOn?.remaining === undefined
      ? ""
      : `Add-on: ${addOn.remaining.toFixed(2)}${addOn.unit ? ` ${addOn.unit}` : ""} remaining`;

  return {
    summary: [remainingText, addOnText].filter(Boolean).join(" · "),
    subscriptionTitle: region.usageTitle,
    resetAt,
    manageUrl: region.manageUrl,
    usageBuckets,
    raw,
  };
}
