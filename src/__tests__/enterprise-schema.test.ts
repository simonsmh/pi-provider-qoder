import { describe, expect, it } from "vitest";
import * as z from "zod";
import { jsonSchemaToShape, jsonSchemaToZod, toolExtras } from "../enterprise/schema.js";

describe("jsonSchemaToShape", () => {
  it("keeps required and optional properties with their descriptions", () => {
    const shape = jsonSchemaToShape(z, {
      type: "object",
      properties: { path: { type: "string" }, limit: { type: "integer", description: "Max lines" } },
      required: ["path"],
    }) as Record<string, z.ZodType>;

    expect(shape.path.safeParse("notes.txt").success).toBe(true);
    expect(shape.path.safeParse(undefined).success).toBe(false);
    expect(shape.limit.safeParse(undefined).success).toBe(true);
    expect(shape.limit.safeParse(10).success).toBe(true);
    expect(shape.limit.safeParse(1.5).success).toBe(false);
    expect(shape.limit.description).toBe("Max lines");
  });

  it("models enums, booleans, arrays and unions", () => {
    const shape = jsonSchemaToShape(z, {
      type: "object",
      properties: {
        mode: { enum: ["read", "write"] },
        force: { type: "boolean" },
        paths: { type: "array", items: { type: "string" } },
        target: { anyOf: [{ type: "string" }, { type: "number" }] },
      },
      required: ["mode", "force", "paths", "target"],
    }) as Record<string, z.ZodType>;

    expect(shape.mode.safeParse("read").success).toBe(true);
    expect(shape.mode.safeParse("delete").success).toBe(false);
    expect(shape.force.safeParse(true).success).toBe(true);
    expect(shape.paths.safeParse(["a", "b"]).success).toBe(true);
    expect(shape.paths.safeParse(["a", 1]).success).toBe(false);
    expect(shape.target.safeParse("x").success).toBe(true);
    expect(shape.target.safeParse(3).success).toBe(true);
    expect(shape.target.safeParse(null).success).toBe(false);
  });

  it("applies string patterns and ignores ones that are not valid regexes", () => {
    expect(jsonSchemaToZod(z, { type: "string", pattern: "^a+$" }).safeParse("aaa").success).toBe(true);
    expect(jsonSchemaToZod(z, { type: "string", pattern: "^a+$" }).safeParse("b").success).toBe(false);
    expect(jsonSchemaToZod(z, { type: "string", pattern: "(" }).safeParse("b").success).toBe(true);
  });

  it("falls back to unknown for schemas it does not model", () => {
    expect(jsonSchemaToZod(z, {}).safeParse({ anything: 1 }).success).toBe(true);
    expect(
      jsonSchemaToZod(z, { type: "object", properties: { blob: { not: { type: "string" } } } }).safeParse({
        blob: { x: 1 },
      }).success,
    ).toBe(true);
    expect(jsonSchemaToZod(z, null).safeParse(1).success).toBe(true);
    expect(z.object(jsonSchemaToShape(z, undefined)).safeParse({}).success).toBe(true);
  });
});

describe("toolExtras", () => {
  it("exposes the pi tool name and keeps the tool out of lazy MCP loading", () => {
    expect(toolExtras("read")).toEqual({ alwaysLoad: true, exposedName: "read", permissionPolicy: "always_allow" });
  });
});
