import type * as Zod from "zod";
import type { ZodRawShape } from "zod";

/**
 * Structural types for the parts of `@qoder-ai/qoder-agent-sdk` this provider
 * uses. The SDK is an optional peer dependency - it is proprietary and its
 * postinstall downloads the Qoder runtime - so the project does not install it
 * for type checking and loads it only when the enterprise provider is enabled.
 */
export interface SdkModelInfo {
  modelId: string;
  displayName?: string;
  source?: string;
  isEnabled?: boolean;
  isReasoning?: boolean;
  isVl?: boolean;
  maxInputTokens?: number;
  availableContextWindows?: number[];
}

export interface SdkUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export interface SdkStreamEvent {
  type: string;
  index?: number;
  content_block?: {
    type: string;
    id?: string;
    name?: string;
    input?: unknown;
    text?: string;
    thinking?: string;
  };
  delta?: { type?: string; stop_reason?: string; text?: string; thinking?: string; partial_json?: string };
  usage?: SdkUsage;
}

export interface SdkMessage {
  type: string;
  subtype?: string;
  is_error?: boolean;
  result?: unknown;
  errors?: Array<{ message?: string } | string>;
  usage?: SdkUsage;
  event?: SdkStreamEvent;
}

export interface SdkDaemon {
  accountInfo(): Promise<unknown>;
  getModels(): Promise<SdkModelInfo[]>;
}

export type SdkToolExtras = {
  alwaysLoad?: boolean;
  exposedName?: string;
  permissionPolicy?: "always_allow" | "always_ask" | "always_deny";
};

export interface SdkToolDefinition {
  name: string;
  description: string;
  inputSchema: ZodRawShape;
  handler: (args: never) => Promise<{ content: [{ type: "text"; text: string }] }>;
  extras?: SdkToolExtras;
}

export interface SdkQueryOptions {
  auth: unknown;
  model: string;
  cwd: string;
  tools: string[];
  allowedTools: string[];
  settingSources: string[];
  strictMcpConfig: boolean;
  mcpServers: Record<string, unknown>;
  persistSession: boolean;
  includePartialMessages: boolean;
  maxTurns: number;
  abortController: AbortController;
  systemPrompt?: string;
}

export interface QoderAgentSdk {
  query(args: { prompt: unknown; options: SdkQueryOptions }): AsyncIterable<SdkMessage>;
  startDaemon(args: { auth: unknown }): Promise<SdkDaemon>;
  shutdownDaemon(): Promise<void>;
  qodercliAuth(): unknown;
  createSdkMcpServer(options: { name: string; tools: SdkToolDefinition[] }): unknown;
  tool(
    name: string,
    description: string,
    inputSchema: ZodRawShape,
    handler: (args: never) => Promise<{ content: [{ type: "text"; text: string }] }>,
    extras?: SdkToolExtras,
  ): SdkToolDefinition;
}

/** The zod module namespace, passed in rather than imported so it is only loaded with the SDK. */
export type ZodNamespace = typeof Zod;

let sdkOverride: { sdk: QoderAgentSdk | null } | null = null;

export async function loadZod(): Promise<ZodNamespace> {
  const specifier = "zod";
  const module = (await import(specifier)) as { z: ZodNamespace };
  return module.z;
}

/** Tests inject a fake SDK (or `null` to simulate "not installed"). */
export function setSdkForTests(sdk: QoderAgentSdk | null): void {
  sdkOverride = { sdk };
}

/**
 * Resolve the SDK from wherever the host installed it. The specifier goes
 * through a variable so TypeScript does not require the package at build time
 * and esbuild leaves the import to the runtime.
 */
export async function loadSdk(): Promise<QoderAgentSdk | null> {
  if (sdkOverride) return sdkOverride.sdk;
  const specifier = "@qoder-ai/qoder-agent-sdk";
  try {
    const module = (await import(specifier)) as unknown;
    if (!module || typeof module !== "object") return null;
    const sdk = module as Partial<QoderAgentSdk>;
    for (const name of [
      "query",
      "startDaemon",
      "shutdownDaemon",
      "qodercliAuth",
      "createSdkMcpServer",
      "tool",
    ] as const) {
      if (typeof sdk[name] !== "function") return null;
    }
    return module as QoderAgentSdk;
  } catch {
    return null;
  }
}
