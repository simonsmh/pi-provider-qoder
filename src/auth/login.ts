import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import { getQoderRegionConfig, type QoderMode } from "../region.js";
import { runDeviceFlow } from "./device.js";
import { credentialsFromPat } from "./pat.js";

type PromptFn = (p: { message: string; placeholder?: string; allowEmpty?: boolean }) => Promise<string>;

function getPrompt(callbacks: OAuthLoginCallbacks): PromptFn {
  return (callbacks as unknown as { onPrompt: PromptFn }).onPrompt;
}

function getProgress(callbacks: OAuthLoginCallbacks): ((msg: string) => void) | undefined {
  return (callbacks as unknown as { onProgress?: (msg: string) => void }).onProgress;
}

function getSignal(callbacks: OAuthLoginCallbacks): AbortSignal | undefined {
  return (callbacks as unknown as { signal?: AbortSignal }).signal;
}

/**
 * The one interactive login, the same on both sites: a PAT first, then the
 * PKCE device flow. Qoder CN used to be PAT-only here ("browser login is
 * not supported"), but its site speaks the same device flow on its own
 * hosts with its own client id — magpie's `deviceSignIn` runs it for
 * qoder-cn, and its CLI does too — so the CN branch that threw is gone.
 * The device flow itself lives in device.ts; this file only owns the
 * host's prompt/progress/cancel plumbing.
 */
export async function interactiveLogin(callbacks: OAuthLoginCallbacks, mode: QoderMode): Promise<OAuthCredentials> {
  const region = getQoderRegionConfig(mode);
  // pi drives this via its built-in LoginDialog, which wires onPrompt/onAuth/
  // onProgress to a focused input. We must use those callbacks directly rather
  // than opening our own ctx.ui.custom surface (which would steal focus and
  // leave onPrompt unable to receive keystrokes).
  const prompt = getPrompt(callbacks);
  const pat = await prompt({
    message: `Paste a ${region.name} Personal Access Token (pt-...), or leave empty for browser login`,
    placeholder: "pt-...",
    allowEmpty: true,
  });
  if (getSignal(callbacks)?.aborted) throw new Error("Login cancelled");
  if (pat?.trim()) {
    return patLogin(callbacks, pat.trim(), mode);
  }

  if (getSignal(callbacks)?.aborted) throw new Error("Login cancelled");
  return runDeviceFlow(mode, {
    onAuth: (callbacks as unknown as { onAuth: (info: { url: string; instructions: string }) => void }).onAuth,
    onProgress: getProgress(callbacks),
    signal: getSignal(callbacks),
  });
}

/** Prompt for a PAT (if not provided) and exchange it for full credentials. */
async function patLogin(
  callbacks: OAuthLoginCallbacks,
  providedPat: string | undefined,
  mode: QoderMode,
): Promise<OAuthCredentials> {
  const region = getQoderRegionConfig(mode);
  let pat = providedPat;
  if (!pat) {
    const prompt = getPrompt(callbacks);
    const entered = await prompt({
      message: `Paste your ${region.name} Personal Access Token`,
      placeholder: "pt-...",
      allowEmpty: false,
    });
    if (getSignal(callbacks)?.aborted) throw new Error("Login cancelled");
    pat = entered?.trim();
  }
  if (!pat) {
    throw new Error("No Personal Access Token provided");
  }
  getProgress(callbacks)?.("Exchanging access token...");
  const creds = await credentialsFromPat(pat, mode);
  getProgress(callbacks)?.("Login successful!");
  return creds;
}
