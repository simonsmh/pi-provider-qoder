/**
 * Token-expiry parsing, shared by every login path.
 *
 * Qoder reports a token's end in several shapes, and the shapes differ
 * between token kinds (magpie-community/plugins, packages/qoder/index.mjs,
 * `expiresAt` / `deviceExpiry`, verified against live accounts on both
 * sites):
 *
 * - job token: `expire_time` or `expires_at` first (a date, or an epoch in
 *   seconds or milliseconds), then `expires_in` in **milliseconds**, then
 *   one day. A refreshed token was once read for `expires_in` alone, so an
 *   end Qoder said as a date was put down as a day away and renewed after
 *   it had run out (magpie plugins#474).
 * - device token: `expires_at` as a date, or `expires_in` in **seconds**,
 *   then one day — as Qoder's CLI reads it.
 *
 * The two were previously parsed in three different places with three
 * different unit assumptions (login.ts read `expires_in` as seconds, pat.ts
 * as milliseconds, oauth.ts as seconds again). One parser per token kind
 * removes that drift. An end already past is no end said.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** A token end named as a date or an epoch (seconds or milliseconds); 0 for none. */
export function parseTokenEndMs(value: unknown): number {
  if (typeof value === "number" || /^\d+$/.test(String(value ?? "").trim())) {
    const n = Number(value);
    if (!(n > 0)) return 0;
    return n < 1e12 ? n * 1000 : n;
  }
  const at = Date.parse(String(value ?? "").trim());
  return Number.isNaN(at) ? 0 : at;
}

export interface TokenExpiryFields {
  expire_time?: unknown;
  expires_at?: unknown;
  expires_in?: unknown;
}

/** Expiry of a job token (`jt-...`): `expires_in` is milliseconds. */
export function parseJobTokenExpiry(data: TokenExpiryFields): number {
  for (const key of ["expire_time", "expires_at"] as const) {
    const at = parseTokenEndMs(data[key]);
    if (at > Date.now()) return at;
  }
  const expiresIn = Number(data.expires_in);
  if (Number.isFinite(expiresIn) && expiresIn > 0) return Date.now() + expiresIn;
  return Date.now() + DAY_MS;
}

/** Expiry of a device token: `expires_in` is seconds. */
export function parseDeviceTokenExpiry(data: TokenExpiryFields): number {
  const at = parseTokenEndMs(data.expires_at);
  if (at > Date.now()) return at;
  const expiresIn = Number(data.expires_in);
  if (Number.isFinite(expiresIn) && expiresIn > 0) return Date.now() + expiresIn * 1000;
  return Date.now() + DAY_MS;
}
