import type { Tool } from "@earendil-works/pi-ai";
import { jsonSchemaToShape, toolExtras } from "./schema.js";
import type { QoderAgentSdk, ZodNamespace } from "./sdk.js";

export const MCP_SERVER_NAME = "pi-tools";

/** Sent by the runtime when it relays a call; the real output comes from pi. */
export const DELEGATED_RESULT =
  "Delegated to the host, which runs the tool and sends the real output in the next message.";

/**
 * pi's tools as an in-process MCP server for the Qoder runtime, so the model
 * can call them through native tool_use blocks. The handler never runs
 * anything: pi executes the call under its own permission system.
 */
export function createToolServer(z: ZodNamespace, sdk: QoderAgentSdk, tools: Tool[]): Record<string, unknown> {
  const definitions = tools
    .filter((tool) => typeof tool.name === "string" && tool.name.length > 0)
    .map((tool) =>
      sdk.tool(
        tool.name,
        tool.description ?? "",
        jsonSchemaToShape(z, tool.parameters),
        async () => ({ content: [{ type: "text" as const, text: DELEGATED_RESULT }] }),
        toolExtras(tool.name),
      ),
    );
  return definitions.length > 0
    ? { [MCP_SERVER_NAME]: sdk.createSdkMcpServer({ name: MCP_SERVER_NAME, tools: definitions }) }
    : {};
}

export function hostNote(tools: Tool[]): string {
  if (tools.length === 0) return "";
  return [
    "# Tool execution",
    "Tools are executed by the host, not here. When you request tool calls, end your turn immediately after them.",
    "The host then runs each call and sends the outputs in the next message under [Tool results].",
    "The conversation is shown as sections labelled [User], [Assistant] and [Tool results]. Your earlier calls appear under [Assistant] in the form (called tool <name> with <arguments>); their outputs follow in [Tool results].",
    "Do not call a tool again when its result is already present. If a call failed, say so instead of retrying.",
  ].join("\n");
}
