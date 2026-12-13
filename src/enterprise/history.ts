import {
  type Context,
  collapseSystemMessages,
  getCurrentTools,
  getInitialSystemMessage,
  getSystemMessageText,
  type Message,
  type Tool,
  type TranscriptContext,
  withoutInitialSystemMessage,
} from "@earendil-works/pi-ai";

export interface SplitTranscript {
  messages: Message[];
  systemText: string;
  tools: Tool[];
}

/**
 * pi delivers the system prompt and the tool declarations in the transcript's
 * leading system message; fall back to the plain context fields for hosts that
 * pass those instead.
 */
export function splitTranscript(context: Context): SplitTranscript {
  // pi brands the normalized transcript it passes to providers; the brand
  // carries no runtime value.
  const collapsed = collapseSystemMessages(context as TranscriptContext);
  const initial = collapsed ? getInitialSystemMessage(collapsed.messages) : undefined;
  if (!initial || !collapsed) {
    return {
      messages: context.messages ?? [],
      systemText: context.systemPrompt ?? "",
      tools: context.tools ?? [],
    };
  }
  return {
    messages: withoutInitialSystemMessage(collapsed.messages),
    systemText: getSystemMessageText(initial),
    tools: getCurrentTools(collapsed.messages),
  };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

function imagesOf(content: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(content)) return [];
  return content
    .filter((block) => block?.type === "image" && typeof block.data === "string")
    .map((block) => ({
      type: "image",
      source: { type: "base64", media_type: block.mimeType || "image/png", data: block.data },
    }));
}

function renderAssistant(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (block?.type === "text" && typeof block.text === "string") return block.text;
      if (block?.type === "toolCall")
        return `(called tool ${block.name} with ${JSON.stringify(block.arguments ?? {})})`;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function renderToolResult(message: Message): string {
  if (message.role !== "toolResult") return "";
  const failed = message.isError ? " (the call failed)" : "";
  return `${message.toolName}${failed} returned:\n${textOf(message.content)}`;
}

const TOOL_RESULTS = "[Tool results]\n";

/**
 * Every pi turn is a new runtime session, so the conversation so far travels
 * as one prompt. Role labels keep the model from reading its own earlier
 * calls, or the host's tool outputs, as instructions written by the user.
 */
export function renderTranscript(messages: Message[]): unknown {
  const sections: string[] = [];
  const images: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    if (message.role === "user") {
      images.push(...imagesOf(message.content));
      const text = textOf(message.content);
      if (text.trim()) sections.push(`[User]\n${text}`);
    } else if (message.role === "assistant") {
      const text = renderAssistant(message.content);
      if (text.trim()) sections.push(`[Assistant]\n${text}`);
    } else if (message.role === "toolResult") {
      const rendered = renderToolResult(message);
      const last = sections.at(-1);
      if (last?.startsWith(TOOL_RESULTS)) sections[sections.length - 1] = `${last}\n${rendered}`;
      else sections.push(`${TOOL_RESULTS}${rendered}`);
    }
  }
  const text = sections.join("\n\n");
  return images.length > 0 ? [{ type: "text", text }, ...images] : text;
}
