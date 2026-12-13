import type { Context, Message, Tool } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { renderTranscript, splitTranscript } from "../enterprise/history.js";

const message = (value: unknown): Message => value as Message;

const readTool: Tool = {
  name: "read",
  description: "Read a file",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
} as unknown as Tool;

describe("renderTranscript", () => {
  it("labels each role and groups consecutive tool results into one section", () => {
    const prompt = renderTranscript([
      message({ role: "user", content: "Read notes.txt" }),
      message({
        role: "assistant",
        content: [
          { type: "text", text: "Reading it." },
          { type: "toolCall", id: "c1", name: "read", arguments: { path: "notes.txt" } },
        ],
      }),
      message({
        role: "toolResult",
        toolCallId: "c1",
        toolName: "read",
        content: [{ type: "text", text: "alpha" }],
        isError: false,
      }),
      message({
        role: "toolResult",
        toolCallId: "c2",
        toolName: "grep",
        content: [{ type: "text", text: "no match" }],
        isError: true,
      }),
    ]) as string;

    expect(prompt).toBe(
      [
        "[User]\nRead notes.txt",
        '[Assistant]\nReading it.\n(called tool read with {"path":"notes.txt"})',
        "[Tool results]\nread returned:\nalpha\ngrep (the call failed) returned:\nno match",
      ].join("\n\n"),
    );
  });

  it("drops messages that carry no text and keeps multi-block user text", () => {
    const prompt = renderTranscript([
      message({ role: "assistant", content: [{ type: "thinking", thinking: "hidden" }] }),
      message({ role: "user", content: "   " }),
      message({
        role: "user",
        content: [
          { type: "text", text: "first" },
          { type: "text", text: "second" },
        ],
      }),
    ]) as string;

    expect(prompt).toBe("[User]\nfirst\nsecond");
  });

  it("turns image blocks into base64 image blocks after the text", () => {
    const prompt = renderTranscript([
      message({
        role: "user",
        content: [
          { type: "text", text: "What is in this picture?" },
          { type: "image", data: "AAAA", mimeType: "image/webp" },
        ],
      }),
    ]) as Array<Record<string, unknown>>;

    expect(prompt).toEqual([
      { type: "text", text: "[User]\nWhat is in this picture?" },
      { type: "image", source: { type: "base64", media_type: "image/webp", data: "AAAA" } },
    ]);
  });
});

describe("splitTranscript", () => {
  it("takes the system prompt and tools out of the transcript's system message", () => {
    const user = message({ role: "user", content: "hi", timestamp: 1 });
    const context = {
      messages: [{ role: "system", content: "You are terse.", toolsAdded: [readTool], timestamp: 0 }, user],
    } as unknown as Context;

    const split = splitTranscript(context);

    expect(split.systemText).toBe("You are terse.");
    expect(split.tools).toEqual([readTool]);
    expect(split.messages).toEqual([user]);
  });

  it("falls back to the context fields when there is no system message", () => {
    const user = message({ role: "user", content: "hi", timestamp: 1 });

    const split = splitTranscript({ systemPrompt: "Fallback prompt", tools: [readTool], messages: [user] });

    expect(split).toEqual({ systemText: "Fallback prompt", tools: [readTool], messages: [user] });
  });
});
