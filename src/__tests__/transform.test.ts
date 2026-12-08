import type { Message, Tool } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { getContentText, transformMessagesForQoder, transformTools } from "../protocol/transform.js";

// ── getContentText ────────────────────────────────────────────────────────

describe("getContentText", () => {
  it("returns string content directly", () => {
    const msg = { role: "user", content: "hello" } as Message;
    expect(getContentText(msg)).toBe("hello");
  });

  it("joins text and thinking blocks from array content", () => {
    const msg = {
      role: "assistant",
      content: [
        { type: "text", text: "answer" },
        { type: "thinking", thinking: "reasoning" },
      ],
    } as unknown as Message;
    expect(getContentText(msg)).toBe("answerreasoning");
  });

  it("skips non-text/non-thinking blocks", () => {
    const msg = {
      role: "assistant",
      content: [
        { type: "text", text: "a" },
        { type: "image", data: "base64", mimeType: "image/png" },
        { type: "text", text: "b" },
      ],
    } as unknown as Message;
    expect(getContentText(msg)).toBe("ab");
  });

  it("returns empty string for null content", () => {
    const msg = { role: "assistant", content: null } as unknown as Message;
    expect(getContentText(msg)).toBe("");
  });

  it("returns empty string for undefined content", () => {
    const msg = { role: "assistant" } as unknown as Message;
    expect(getContentText(msg)).toBe("");
  });
});

// ── transformTools ────────────────────────────────────────────────────────

describe("transformTools", () => {
  it("transforms tools to Qoder format", () => {
    const tools: Tool[] = [
      {
        name: "read_file",
        description: "Read a file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
    ];

    const result = transformTools(tools);
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      type: "function",
      function: {
        name: "read_file",
        description: "Read a file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
    });
  });

  it("handles empty tools array", () => {
    expect(transformTools([])).toEqual([]);
  });

  it("preserves all tool properties", () => {
    const tools: Tool[] = [
      { name: "a", description: "desc a", parameters: { p: 1 } },
      { name: "b", description: "desc b", parameters: { q: 2 } },
    ];
    const result = transformTools(tools);
    expect(result).toHaveLength(2);
    expect(result[0].function.name).toBe("a");
    expect(result[1].function.name).toBe("b");
  });
});

// ── transformMessagesForQoder ─────────────────────────────────────────────

describe("transformMessagesForQoder", () => {
  it("passes through simple user string messages", () => {
    const msgs: Message[] = [{ role: "user", content: "hello" } as Message];
    const result = transformMessagesForQoder(msgs);
    expect(result).toEqual([{ role: "user", content: "hello" }]);
  });
  it("maps developer messages to user text", () => {
    const msgs = [{ role: "developer", content: "injected notice" }] as unknown as Message[];
    const result = transformMessagesForQoder(msgs);
    expect(result).toEqual([{ role: "user", content: "injected notice" }]);
  });

  it("maps developer array content to user text", () => {
    const msgs = [
      {
        role: "developer",
        content: [
          { type: "text", text: "part1" },
          { type: "text", text: "part2" },
        ],
      },
    ] as unknown as Message[];
    const result = transformMessagesForQoder(msgs);
    expect(result).toEqual([{ role: "user", content: "part1part2" }]);
  });

  it("skips assistant messages with error stopReason", () => {
    const msgs = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "err", stopReason: "error" },
    ] as unknown as Message[];
    const result = transformMessagesForQoder(msgs);
    expect(result).toHaveLength(1);
    expect(result[0].role).toBe("user");
  });

  it("skips assistant messages with aborted stopReason", () => {
    const msgs = [{ role: "assistant", content: "aborted", stopReason: "aborted" }] as unknown as Message[];
    const result = transformMessagesForQoder(msgs);
    expect(result).toHaveLength(0);
  });

  it("handles user message with array content (text only)", () => {
    const msgs = [
      {
        role: "user",
        content: [
          { type: "text", text: "part1" },
          { type: "text", text: "part2" },
        ],
      },
    ] as unknown as Message[];
    const result = transformMessagesForQoder(msgs);
    expect(result[0].content).toBe("part1part2");
  });

  it("handles user message with image content", () => {
    const msgs = [
      {
        role: "user",
        content: [
          { type: "text", text: "look at " },
          { type: "image", data: "abc123", mimeType: "image/png" },
        ],
      },
    ] as unknown as Message[];
    const result = transformMessagesForQoder(msgs);
    const content = result[0].content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
    expect(content).toHaveLength(2);
    expect(content[0]).toEqual({ type: "text", text: "look at " });
    expect(content[1]).toEqual({
      type: "image_url",
      image_url: { url: "data:image/png;base64,abc123" },
    });
  });

  it("handles assistant message with text and tool calls", () => {
    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "I'll read the file" },
          {
            type: "toolCall",
            id: "call_1",
            name: "read_file",
            arguments: { path: "/tmp/test" },
          },
        ],
      },
    ] as unknown as Message[];
    const result = transformMessagesForQoder(msgs);
    expect(result[0].role).toBe("assistant");
    expect(result[0].content).toBe("I'll read the file");
    const msg0 = result[0] as {
      role: string;
      content: unknown;
      tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
    };
    expect(msg0.tool_calls).toHaveLength(1);
    expect(msg0.tool_calls?.[0]).toMatchObject({
      id: "call_1",
      type: "function",
      function: {
        name: "read_file",
        arguments: JSON.stringify({ path: "/tmp/test" }),
      },
    });
  });

  it("replays assistant thinking through reasoning_content", () => {
    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "let me think" },
          { type: "text", text: "answer" },
        ],
      },
    ] as unknown as Message[];
    const result = transformMessagesForQoder(msgs);
    expect(result[0].content).toBe("answer");
    expect(result[0]).toMatchObject({ reasoning_content: "let me think" });
    expect(JSON.stringify(result)).not.toContain("<thinking>");
  });

  it("keeps reasoning-only assistant messages non-null", () => {
    const msgs = [
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "I should check the details." }],
      },
    ] as unknown as Message[];

    const result = transformMessagesForQoder(msgs);
    expect(result[0].content).toBe(" ");
    expect(result[0]).toMatchObject({ reasoning_content: "I should check the details." });
  });

  it("strips DSML residue from replayed reasoning_content", () => {
    // A thinking block can still hold markup the gateway leaked into the
    // reasoning channel. Replaying it verbatim feeds that markup back as prompt
    // text on every following turn.
    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "let me think</invoke>\n</invoke>\n</invoke>" },
          { type: "text", text: "answer" },
        ],
      },
    ] as unknown as Message[];
    const result = transformMessagesForQoder(msgs);
    expect(result[0].content).toContain("answer");
    const reasoningContent = (result[0] as { reasoning_content?: string }).reasoning_content ?? "";
    expect(reasoningContent).toContain("let me think");
    expect(reasoningContent).not.toContain("invoke");
    expect(JSON.stringify(result)).not.toContain("<thinking>");
  });

  it("forwards a tool result's images after the tool message", () => {
    // pi's `read` tool returns a text note plus an `image` block for a png. The
    // `tool` role can only carry text, so the images follow as a `user` message;
    // before this they were dropped and the model saw only the note, then
    // reported that it could not see images. Every image block must be
    // forwarded, not just the first.
    const msgs = [
      {
        role: "toolResult",
        toolCallId: "call_1",
        content: [
          { type: "text", text: "Read image file [image/png]" },
          { type: "image", data: "AAA", mimeType: "image/png" },
          { type: "image", data: "BBB", mimeType: "image/jpeg" },
        ],
      },
    ] as unknown as Message[];

    const result = transformMessagesForQoder(msgs);

    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      role: "tool",
      tool_call_id: "call_1",
      content: "Read image file [image/png]",
    });
    const parts = result[1].content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
    expect(parts[0]).toEqual({ type: "text", text: "[2 images returned by the previous tool call]" });
    expect(parts.slice(1).map((p) => p.image_url?.url)).toEqual([
      "data:image/png;base64,AAA",
      "data:image/jpeg;base64,BBB",
    ]);
  });

  it("emits one tool message for a tool result without images", () => {
    // The common case by far; it must stay a single `tool` message even after
    // the image-forwarding path was added.
    const msgs = [
      {
        role: "toolResult",
        toolCallId: "call_1",
        content: [{ type: "text", text: "file content here" }],
      },
    ] as unknown as Message[];

    expect(transformMessagesForQoder(msgs)).toEqual([
      { role: "tool", tool_call_id: "call_1", content: "file content here" },
    ]);
  });

  it("keeps parallel tool replies contiguous when they carry images", () => {
    // Regression: emitting the image `user` message right after each tool
    // result split the run of replies to one assistant `tool_calls` turn, and
    // the upstream rejected it with 400 "insufficient tool messages following
    // tool_calls message". The images must trail the whole run instead.
    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "call_a", name: "read", arguments: { path: "a.png" } },
          { type: "toolCall", id: "call_b", name: "read", arguments: { path: "b.png" } },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "call_a",
        content: [
          { type: "text", text: "Read image file [image/png]" },
          { type: "image", data: "AAA", mimeType: "image/png" },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "call_b",
        content: [
          { type: "text", text: "Read image file [image/png]" },
          { type: "image", data: "BBB", mimeType: "image/png" },
        ],
      },
    ] as unknown as Message[];

    const result = transformMessagesForQoder(msgs);

    // Both tool replies stay adjacent; their images trail as one message.
    expect(result.map((m) => m.role)).toEqual(["assistant", "tool", "tool", "user"]);
    const parts = result[3].content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
    expect(parts[0]).toEqual({ type: "text", text: "[2 images returned by the previous tool call]" });
    expect(parts.slice(1).map((p) => p.image_url?.url)).toEqual([
      "data:image/png;base64,AAA",
      "data:image/png;base64,BBB",
    ]);
  });

  it("attributes each tool run's images to that run", () => {
    const msgs = [
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "a1", name: "read", arguments: {} }],
      },
      {
        role: "toolResult",
        toolCallId: "a1",
        content: [
          { type: "text", text: "first" },
          { type: "image", data: "ONE", mimeType: "image/png" },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "b1", name: "read", arguments: {} }],
      },
      {
        role: "toolResult",
        toolCallId: "b1",
        content: [
          { type: "text", text: "second" },
          { type: "image", data: "TWO", mimeType: "image/png" },
        ],
      },
    ] as unknown as Message[];

    const result = transformMessagesForQoder(msgs);

    expect(result.map((m) => m.role)).toEqual(["assistant", "tool", "user", "assistant", "tool", "user"]);
    const first = result[2].content as Array<{ image_url?: { url: string } }>;
    const second = result[5].content as Array<{ image_url?: { url: string } }>;
    expect(first[1].image_url?.url).toBe("data:image/png;base64,ONE");
    expect(second[1].image_url?.url).toBe("data:image/png;base64,TWO");
  });

  it("handles assistant message with string content", () => {
    const msgs = [
      {
        role: "assistant",
        content: "simple response",
      },
    ] as unknown as Message[];
    const result = transformMessagesForQoder(msgs);
    expect(result[0]).toEqual({
      role: "assistant",
      content: "simple response",
    });
  });

  it("uses a placeholder content for assistant messages with only tool calls (gateway workaround)", () => {
    // Regression: Qoder's gateway drops assistant messages with content:null,
    // which orphans the following tool_result and causes dmodel/ultimate to
    // reject the request with provider_error 400. Content must be non-null
    // whenever tool_calls are present.
    const msgs = [
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "c1",
            name: "fn",
            arguments: {},
          },
        ],
      },
    ] as unknown as Message[];
    const result = transformMessagesForQoder(msgs);
    const msg0 = result[0] as { role: string; content: unknown; tool_calls?: unknown[] };
    expect(msg0.content).not.toBeNull();
    expect(typeof msg0.content).toBe("string");
    expect(msg0.tool_calls).toHaveLength(1);
  });

  it("preserves tool_call_id pairing across assistant+toolResult when assistant has only tool calls", () => {
    // End-to-end regression: a toolCall-only assistant followed by a toolResult
    // must produce a valid OpenAI message sequence that upstreams accept.
    const msgs = [
      { role: "user", content: "do it" },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_abc123", name: "bash", arguments: { command: "ls" } }],
      },
      {
        role: "toolResult",
        toolCallId: "call_abc123",
        content: "file1\nfile2",
      },
    ] as unknown as Message[];
    const result = transformMessagesForQoder(msgs);

    const asst = result[1] as {
      role: string;
      content: unknown;
      tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
    };
    const tool = result[2] as { role: string; tool_call_id: string; content: string };

    // Assistant must keep the message (non-null content) so the tool pairs up.
    expect(asst.content).not.toBeNull();
    expect(asst.tool_calls).toHaveLength(1);
    expect(asst.tool_calls?.[0].id).toBe("call_abc123");

    // Tool result must reference the assistant's tool_call id.
    expect(tool.role).toBe("tool");
    expect(tool.tool_call_id).toBe("call_abc123");
  });

  it("preserves parallel tool result pairing and the following user turn", () => {
    const msgs = [
      { role: "user", content: "compare both" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Checking." },
          { type: "toolCall", id: "call_a", name: "read", arguments: { path: "a" } },
          { type: "toolCall", id: "call_b", name: "read", arguments: { path: "b" } },
        ],
      },
      { role: "toolResult", toolCallId: "call_a", content: "A" },
      { role: "toolResult", toolCallId: "call_b", content: "B" },
      { role: "assistant", content: [{ type: "text", text: "A and B differ." }] },
      { role: "user", content: "fix A" },
    ] as unknown as Message[];

    const result = transformMessagesForQoder(msgs);
    const assistant = result[1] as { tool_calls?: Array<{ id: string }> };

    expect(result.map((message) => message.role)).toEqual(["user", "assistant", "tool", "tool", "assistant", "user"]);
    expect(assistant.tool_calls?.map((call) => call.id)).toEqual(["call_a", "call_b"]);
    expect(result.slice(2, 4).map((message) => message.tool_call_id)).toEqual(["call_a", "call_b"]);
  });

  it("drops the tool result whose assistant turn was aborted", () => {
    // Cancelling a turn mid-tool used to drop only the assistant message and
    // keep its tool result, leaving a `tool` message with no matching
    // tool_calls. Upstreams reject that with "tool must follow a message with
    // tool_calls", so every later request in the session failed.
    const msgs = [
      { role: "user", content: "go" },
      {
        role: "assistant",
        stopReason: "aborted",
        content: [{ type: "toolCall", id: "call_gone", name: "bash", arguments: {} }],
      },
      { role: "toolResult", toolCallId: "call_gone", content: "output" },
      { role: "user", content: "again" },
    ] as unknown as Message[];
    const result = transformMessagesForQoder(msgs);

    expect(result.map((m) => (m as { role: string }).role)).toEqual(["user", "user"]);
    expect(result.some((m) => (m as { role: string }).role === "tool")).toBe(false);
  });

  it("keeps a healthy tool round-trip while dropping an aborted one", () => {
    const msgs = [
      {
        role: "assistant",
        stopReason: "error",
        content: [{ type: "toolCall", id: "call_bad", name: "x", arguments: {} }],
      },
      { role: "toolResult", toolCallId: "call_bad", content: "r1" },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_good", name: "y", arguments: {} }],
      },
      { role: "toolResult", toolCallId: "call_good", content: "r2" },
    ] as unknown as Message[];
    const result = transformMessagesForQoder(msgs);

    expect(result).toHaveLength(2);
    const asst = result[0] as { tool_calls?: Array<{ id: string }> };
    const tool = result[1] as { role: string; tool_call_id: string };
    expect(asst.tool_calls?.map((t) => t.id)).toEqual(["call_good"]);
    expect(tool.tool_call_id).toBe("call_good");

    // Every tool message must have a declaring tool_calls entry.
    const declared = new Set(
      result.flatMap((m) => ((m as { tool_calls?: Array<{ id: string }> }).tool_calls ?? []).map((t) => t.id)),
    );
    for (const m of result) {
      const tm = m as { role: string; tool_call_id?: string };
      if (tm.role === "tool") expect(declared.has(tm.tool_call_id as string)).toBe(true);
    }
  });
});

// ── tool call ID rewriting ────────────────────────────────────────────────

describe("transformMessagesForQoder tool call ID rewriting", () => {
  it("rewrites pi Responses-adapter IDs and keeps the tool result paired", () => {
    // Regression: pi's OpenAI Responses adapter builds internal tool call IDs
    // like `call_id|item_id`. Forwarded verbatim, Qoder rejects the request
    // with 400 "tool_use.id: String should match pattern '^[a-zA-Z0-9_-]+$'"
    // and every later request in the session fails the same way.
    const msgs = [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_abc|fc_xyz", name: "bash", arguments: { command: "ls" } }],
      },
      { role: "toolResult", toolCallId: "call_abc|fc_xyz", content: "file1\nfile2" },
    ] as unknown as Message[];
    const result = transformMessagesForQoder(msgs);

    const asst = result[1] as { tool_calls?: Array<{ id: string }> };
    const tool = result[2] as { role: string; tool_call_id: string };
    const wireId = asst.tool_calls?.[0].id as string;
    expect(wireId).toMatch(/^qtc_[0-9a-f]{60}$/);
    expect(tool.tool_call_id).toBe(wireId);
    expect(JSON.stringify(result)).not.toContain("call_abc|fc_xyz");
  });

  it("leaves already-valid IDs untouched", () => {
    const msgs = [
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_abc123", name: "bash", arguments: {} }],
      },
      { role: "toolResult", toolCallId: "call_abc123", content: "ok" },
    ] as unknown as Message[];
    const result = transformMessagesForQoder(msgs);
    expect((result[0] as { tool_calls?: Array<{ id: string }> }).tool_calls?.[0].id).toBe("call_abc123");
    expect((result[1] as { tool_call_id: string }).tool_call_id).toBe("call_abc123");
  });

  it("maps distinct IDs that share a call_id prefix to distinct wire IDs", () => {
    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "call_A|fc_A", name: "read", arguments: {} },
          { type: "toolCall", id: "call_A|fc_B", name: "read", arguments: {} },
        ],
      },
    ] as unknown as Message[];
    const result = transformMessagesForQoder(msgs);
    const ids = (result[0] as { tool_calls?: Array<{ id: string }> }).tool_calls?.map((t) => t.id);
    expect(ids?.[0]).toMatch(/^qtc_[0-9a-f]{60}$/);
    expect(ids?.[1]).toMatch(/^qtc_[0-9a-f]{60}$/);
    expect(ids?.[0]).not.toBe(ids?.[1]);
  });

  it("produces the same wire IDs when the same history is transformed again", () => {
    // Session history keeps raw internal IDs; the next request re-transforms
    // them, and the wire IDs must match what was already sent or the upstream
    // sees an unpaired tool result.
    const msgs = [
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_1|fc_1", name: "bash", arguments: {} }],
      },
      { role: "toolResult", toolCallId: "call_1|fc_1", content: "ok" },
    ] as unknown as Message[];
    expect(transformMessagesForQoder(msgs)).toEqual(transformMessagesForQoder(msgs));
  });

  it("still drops an aborted turn whose IDs contain '|'", () => {
    // The drop filter compares raw internal IDs and runs before mapping, so an
    // aborted assistant turn must take its tool result down with it exactly as
    // before, without the mapper ever seeing those IDs.
    const msgs = [
      { role: "user", content: "go" },
      {
        role: "assistant",
        stopReason: "aborted",
        content: [{ type: "toolCall", id: "call_gone|fc_gone", name: "bash", arguments: {} }],
      },
      { role: "toolResult", toolCallId: "call_gone|fc_gone", content: "output" },
      { role: "user", content: "again" },
    ] as unknown as Message[];
    const result = transformMessagesForQoder(msgs);

    expect(result.map((m) => (m as { role: string }).role)).toEqual(["user", "user"]);
  });
});
