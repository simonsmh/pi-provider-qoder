import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import { buildAuthHeaders, type CosyCredentials, QoderMachineOS } from "../cosy.js";
import { getGatewayCosyVersion } from "../cosy-version.js";
import { getQoderBaseUrl, getQoderChatBaseUrl, type QoderMode } from "../region.js";
import { qoderEncodeBody } from "./encoding.js";

/**
 * Usage reporting the official CLI sends and the plugin did not — decoded
 * from the CLI's captured traffic (@qoder-ai/qodercli 1.1.104, 2026-12-03):
 *
 * - `POST {base}/sash/api/v1/metrics/events`: one CloudEvents `ai.session`
 *   event per CLI invocation (session id, start time, workspace id/name).
 * - `POST {chatBase}/algo/api/v2/service/ask/finish`: one per chat POST,
 *   with the model key, request set id, user id and the attempt's duration.
 * - `POST {chatBase}/algo/api/v2/service/business/finish`: one per chat POST,
 *   with the business block (id, model key, begin/end, stage).
 *
 * The CLI sends all three even for attempts that end aborted — the finish
 * pair is per POST, not per successful reply — so the plugin reports them
 * for every attempt that actually sent a chat POST.
 *
 * NOT mirrored: the CN-only `POST /algo/api/v1/tracking` event. It carries
 * no Authorization header and instead signs with an `Appcode` + `Signature`
 * pair whose secret and algorithm are not observable from the capture, so
 * it cannot be reproduced without faking a signature.
 *
 * Reporting is fire-and-forget and never throws: a failed or slow telemetry
 * call must never break, delay or change a chat turn. Set
 * `QODER_DISABLE_TELEMETRY=1` to turn all three off.
 */

export type TelemetryStage = "complete" | "abort" | "error";

const TELEMETRY_TIMEOUT_MS = 5_000;

/** One ai.session event per (mode, session): the CLI sends one per invocation. */
const reportedSessions = new Set<string>();

/** Test hook: forget which sessions were already reported. */
export function clearTelemetrySessionCache(): void {
  reportedSessions.clear();
}

export function isTelemetryDisabled(): boolean {
  return process.env.QODER_DISABLE_TELEMETRY === "1";
}

function postJSON(url: string, headers: Record<string, string>, body: string | Buffer): Promise<void> {
  // The finish payloads are qoder-encoded UTF-8 text; normalize to a string
  // for the DOM fetch typing (Buffer is not a BodyInit there).
  const textBody = typeof body === "string" ? body : body.toString("utf8");
  return fetch(url, {
    method: "POST",
    headers,
    body: textBody,
    signal: AbortSignal.timeout(TELEMETRY_TIMEOUT_MS),
  }).then(
    () => undefined,
    () => undefined,
  );
}

export interface SessionStartReport {
  mode: QoderMode;
  sessionID: string;
  startedAtMs: number;
  accessToken: string;
}

export function reportSessionStart(report: SessionStartReport): Promise<void> {
  if (isTelemetryDisabled() || !report.accessToken) return Promise.resolve();
  const key = `${report.mode}:${report.sessionID}`;
  if (reportedSessions.has(key)) return Promise.resolve();
  reportedSessions.add(key);

  const cwd = process.cwd();
  const event = {
    specversion: "1.0",
    id: randomUUID(),
    source: "qoder://cli",
    type: "ai.session",
    time: new Date(report.startedAtMs).toISOString(),
    dataschema: "urn:qoder:metrics:ai.session:v1",
    datacontenttype: "application/json",
    data: {
      "session.id": report.sessionID,
      "qoder.session.is_scheduled_task": false,
      "qoder.session.started_at_ms": report.startedAtMs,
      "qoder.task.id": "",
      "qoder.task.name": "",
      "qoder.client.product": "cli",
      "qoder.workspace.id": createHash("sha256").update(cwd).digest("hex"),
      "qoder.workspace.name": basename(cwd),
    },
  };
  return postJSON(
    `${getQoderBaseUrl(report.mode)}sash/api/v1/metrics/events`,
    {
      Authorization: `Bearer ${report.accessToken}`,
      "Content-Type": "application/json",
      "Cosy-ClientType": "5",
      "Cosy-MachineOS": QoderMachineOS,
      "Cosy-Version": getGatewayCosyVersion(),
      "X-Request-ID": randomUUID(),
    },
    JSON.stringify(event),
  );
}

export interface AttemptFinishReport {
  mode: QoderMode;
  modelKey: string;
  requestSetID: string;
  sessionID: string;
  userID: string;
  accessToken: string;
  name: string;
  email: string;
  machineID: string;
  businessBeginAt: number;
  businessName: string;
  /** How the attempt ended: streamed to completion, aborted, or failed. */
  stage: TelemetryStage;
  /** Wall-clock duration of the chat POST attempt, in milliseconds. */
  timeConsumedMs: number;
}

/** The finish pair's shared signed headers (the chat call's full Cosy set). */
function finishHeaders(encodedBody: Buffer, url: string, report: AttemptFinishReport): Record<string, string> {
  const creds: CosyCredentials = {
    userID: report.userID,
    authToken: report.accessToken,
    name: report.name,
    email: report.email,
    machineID: report.machineID,
  };
  return {
    ...buildAuthHeaders(encodedBody, url, creds),
    "Cosy-Scene": "assistant",
    "Cosy-Business-Product": "cli",
    "Cosy-Business-Type": "agent",
    "Login-Version": "v2",
  };
}

function encodeFinishPayload(payload: Record<string, unknown>): Buffer {
  return qoderEncodeBody(Buffer.from(JSON.stringify({ payload: JSON.stringify(payload), encodeVersion: "1" })));
}

export function reportAskFinish(report: AttemptFinishReport): Promise<void> {
  if (isTelemetryDisabled() || !report.accessToken) return Promise.resolve();
  const url = `${getQoderChatBaseUrl(report.mode)}algo/api/v2/service/ask/finish`;
  const encoded = encodeFinishPayload({
    model_key: report.modelKey,
    request_set_id: report.requestSetID,
    user_id: report.userID,
    time_consumed: report.timeConsumedMs,
  });
  return postJSON(url, { ...finishHeaders(encoded, url, report), "Content-Type": "application/json" }, encoded);
}

export function reportBusinessFinish(report: AttemptFinishReport): Promise<void> {
  if (isTelemetryDisabled() || !report.accessToken) return Promise.resolve();
  const url = `${getQoderChatBaseUrl(report.mode)}algo/api/v2/service/business/finish`;
  const now = Date.now();
  const encoded = encodeFinishPayload({
    event_time: now,
    event_type: "BUSINESS_FINISH",
    aid: "",
    rid: randomUUID(),
    oid: "",
    yid: "",
    uid: "",
    event_data: {
      session_id: report.sessionID,
      business: {
        product: "cli",
        version: getGatewayCosyVersion(),
        type: "agent",
        id: report.requestSetID,
        model_key: report.modelKey,
        begin_at: report.businessBeginAt,
        end_at: now,
        // The CLI's observed stage values are "start" (chat body) and
        // "abort" (finish of a killed run). "complete" is the inferred
        // counterpart for a stream that ran to its end.
        stage: report.stage,
        name: report.businessName,
      },
    },
  });
  return postJSON(url, { ...finishHeaders(encoded, url, report), "Content-Type": "application/json" }, encoded);
}

/** Send both finish calls for one chat attempt; never throws. */
export function reportAttemptFinish(report: AttemptFinishReport): Promise<void> {
  if (isTelemetryDisabled()) return Promise.resolve();
  return Promise.all([reportAskFinish(report), reportBusinessFinish(report)]).then(
    () => undefined,
    () => undefined,
  );
}
