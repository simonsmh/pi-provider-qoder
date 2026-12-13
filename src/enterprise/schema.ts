import type { ZodRawShape, z } from "zod";
import type { SdkToolExtras, ZodNamespace } from "./sdk.js";

type JsonSchema = Record<string, unknown>;

const isSchema = (value: unknown): value is JsonSchema =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function unionOf(z: ZodNamespace, parts: z.ZodType[]): z.ZodType {
  if (parts.length === 0) return z.unknown();
  if (parts.length === 1) return parts[0] as z.ZodType;
  return z.union(parts as [z.ZodType, z.ZodType, ...z.ZodType[]]);
}

function describe(schema: JsonSchema, inner: z.ZodType): z.ZodType {
  return typeof schema.description === "string" ? inner.describe(schema.description) : inner;
}

/**
 * Convert a pi tool's JSON Schema into the zod shape the Qoder Agent SDK
 * requires for in-process MCP tools. Anything without a known `type` becomes
 * `unknown`, so a schema this does not model still reaches the model instead
 * of failing registration.
 */
export function jsonSchemaToZod(z: ZodNamespace, schema: unknown): z.ZodType {
  if (!isSchema(schema)) return z.unknown();
  if (Array.isArray(schema.enum) && schema.enum.length > 0 && schema.enum.every((value) => typeof value === "string")) {
    return describe(schema, z.enum(schema.enum as [string, ...string[]]));
  }
  const variants = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(variants))
    return describe(
      schema,
      unionOf(
        z,
        variants.map((variant) => jsonSchemaToZod(z, variant)),
      ),
    );
  if (Array.isArray(schema.type))
    return describe(
      schema,
      unionOf(
        z,
        schema.type.map((type) => jsonSchemaToZod(z, { ...schema, type })),
      ),
    );
  switch (schema.type) {
    case "string":
      if (typeof schema.pattern !== "string") return describe(schema, z.string());
      try {
        return describe(schema, z.string().regex(new RegExp(schema.pattern)));
      } catch {
        return describe(schema, z.string());
      }
    case "number":
      return describe(schema, z.number());
    case "integer":
      return describe(schema, z.number().int());
    case "boolean":
      return describe(schema, z.boolean());
    case "null":
      return describe(schema, z.null());
    case "array":
      return describe(schema, z.array(jsonSchemaToZod(z, schema.items)));
    case "object":
      return describe(schema, z.object(jsonSchemaToShape(z, schema)));
    default:
      return describe(schema, z.unknown());
  }
}

/** The properties of a JSON Schema object as a zod shape (an MCP tool's input). */
export function jsonSchemaToShape(z: ZodNamespace, schema: unknown): ZodRawShape {
  const properties = isSchema(schema) && isSchema(schema.properties) ? schema.properties : {};
  const required = isSchema(schema) && Array.isArray(schema.required) ? schema.required : [];
  const shape: Record<string, z.ZodType> = {};
  for (const [key, value] of Object.entries(properties)) {
    const field = jsonSchemaToZod(z, value);
    const outer = required.includes(key) ? field : field.optional();
    shape[key] = isSchema(value) && typeof value.description === "string" ? outer.describe(value.description) : outer;
  }
  return shape as ZodRawShape;
}

export function toolExtras(name: string): SdkToolExtras {
  // exposedName keeps the pi tool name, otherwise the runtime prefixes it with
  // the MCP server name. alwaysLoad keeps the tool out of lazy MCP loading.
  return { alwaysLoad: true, exposedName: name, permissionPolicy: "always_allow" };
}
