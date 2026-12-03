/**
 * The scheduler queue the official CLI waits in.
 *
 * A chat POST can come back as an SSE envelope carrying code 10605 with
 * `isQueued:true`: the request is parked in a real queue instead of being
 * served. The official client does not fail that turn — it polls
 * `GET {chatBase}algo/api/v2/service/ask/queue/status` (same request set,
 * model key and queue type) about every 30 seconds until the status flips
 * to `isQueued:false`, then re-sends the chat request. Observed live from
 * @qoder-ai/qodercli 1.1.104 on 2026-12-03: the queue answers
 * `{"subCode":"RESOURCE_LIMIT","isQueued":true,"modelKey":"qfmodel",
 * "queueType":"p4","queueCount":1,"waitTime":60,"retryAfterSeconds":60,
 * "serviceAvailable":true,"errorCode":0}` and the CLI keeps polling
 * instead of surfacing an error.
 *
 * This module is that poll loop, kept separate from the stream so it can be
 * unit-tested with a mocked fetch. It never throws for a queue state: it
 * reports `ready:false` when the wait budget runs out, the model reports
 * itself unavailable, or the status endpoint stays unreachable, and the
 * caller turns that into the terminal queued error. Only an abort throws.
 */

/** How often the official client re-asks the queue (observed: ~30s). */
export const QUEUE_POLL_INTERVAL_MS = 30_000;

/** Total queue wait per turn, across all attempts (the CLI waits minutes). */
export const QUEUE_MAX_WAIT_MS = 600_000;

/** Consecutive failed status polls before giving up on the endpoint. */
const MAX_CONSECUTIVE_POLL_FAILURES = 3;

export interface QueueStatusSnapshot {
  isQueued: boolean;
  retryAfterSeconds?: number;
  waitTime?: number;
  serviceAvailable?: boolean;
  queueCount?: number;
  queueType?: string;
}

/** Parse the `queue/status` JSON body; undefined when it is not one. */
export function parseQueueStatus(value: unknown): QueueStatusSnapshot | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const body = value as Record<string, unknown>;
  if (typeof body.isQueued !== "boolean") return undefined;
  const seconds = (input: unknown): number | undefined =>
    typeof input === "number" && Number.isFinite(input) && input > 0 ? input : undefined;
  return {
    isQueued: body.isQueued,
    retryAfterSeconds: seconds(body.retryAfterSeconds),
    waitTime: seconds(body.waitTime),
    serviceAvailable: typeof body.serviceAvailable === "boolean" ? body.serviceAvailable : undefined,
    queueCount: typeof body.queueCount === "number" ? body.queueCount : undefined,
    queueType: typeof body.queueType === "string" ? body.queueType : undefined,
  };
}

export function buildQueueStatusURL(baseUrl: string, recordID: string, modelKey: string, queueType?: string): string {
  const params = new URLSearchParams({ requestSetId: recordID, modelKey });
  if (queueType) params.set("queueType", queueType);
  return `${baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`}algo/api/v2/service/ask/queue/status?${params}`;
}

/** Sleep that rejects as soon as the caller aborts (mirrors stream.ts). */
function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("Aborted"));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface WaitForQueueSlotOptions {
  /** Chat node base URL, e.g. `https://api1.qoder.sh/` (same node as the POST). */
  baseUrl: string;
  /** `request_set_id` of the queued chat request. */
  recordID: string;
  /** Upstream model key, e.g. `qfmodel`. */
  modelKey: string;
  queueType?: string;
  /** Fresh signed headers per poll (Cosy signatures are time-bound). */
  buildHeaders: (url: string) => Record<string, string>;
  signal?: AbortSignal;
  /** Total wait budget; the loop counts slept time, never wall-clock time. */
  maxWaitMs?: number;
  /** Re-ask interval; the status `retryAfterSeconds` can only shorten it. */
  pollIntervalMs?: number;
}

/**
 * Poll the scheduler queue until the slot frees or the budget runs out.
 * Resolves `{ ready: true }` the moment a poll reports `isQueued:false`.
 * Resolves `{ ready: false }` on budget expiry, a `serviceAvailable:false`
 * answer, or a status endpoint that stays unreachable. Only an abort
 * rejects. `waitedMs` is the time actually spent polling, so callers can
 * carry one budget across several attempts.
 */
export async function waitForQueueSlot(options: WaitForQueueSlotOptions): Promise<{
  ready: boolean;
  waitedMs: number;
}> {
  const maxWaitMs = options.maxWaitMs ?? QUEUE_MAX_WAIT_MS;
  const baseIntervalMs = options.pollIntervalMs ?? QUEUE_POLL_INTERVAL_MS;
  let waitedMs = 0;
  let failures = 0;
  let intervalMs = baseIntervalMs;

  for (;;) {
    options.signal?.throwIfAborted();
    // Never spend a poll after the budget is gone.
    if (waitedMs >= maxWaitMs) return { ready: false, waitedMs };
    const url = buildQueueStatusURL(options.baseUrl, options.recordID, options.modelKey, options.queueType);
    let status: QueueStatusSnapshot | undefined;
    try {
      const response = await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json", ...options.buildHeaders(url) },
        signal: options.signal,
      });
      if (!response.ok) throw new Error(`queue status ${response.status}`);
      status = parseQueueStatus(await response.json());
      if (!status) throw new Error("queue status is not JSON");
    } catch (error) {
      // An abort must surface as an abort, never as a quiet timeout.
      if (options.signal?.aborted) throw error;
      failures += 1;
      if (failures >= MAX_CONSECUTIVE_POLL_FAILURES) return { ready: false, waitedMs };
      status = undefined;
    }

    if (status) {
      failures = 0;
      if (status.serviceAvailable === false) return { ready: false, waitedMs };
      if (status.isQueued === false) return { ready: true, waitedMs };
      if (status.retryAfterSeconds !== undefined) {
        // The server's hint can only shorten the re-ask interval, never
        // below 5s; the caller's base interval is the ceiling.
        intervalMs = Math.min(baseIntervalMs, Math.max(5_000, status.retryAfterSeconds * 1000));
      }
    }

    const remainingMs = maxWaitMs - waitedMs;
    const sleepMs = Math.min(intervalMs, remainingMs);
    await sleepWithAbort(sleepMs, options.signal);
    waitedMs += sleepMs;
  }
}
