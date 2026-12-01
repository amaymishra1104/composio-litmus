import { existsSync, readFileSync } from "fs";
import type { JsonSchema, RawTool } from "./types.ts";

/**
 * Reads and validates a toolkit catalog JSON file.
 * Supports top-level tool arrays as well as `{ tools: [...] }` or `{ items: [...] }`.
 */
export function loadCatalog(catalogPath: string): RawTool[] {
  if (!catalogPath || !catalogPath.trim()) {
    throw new Error("Catalog path argument is required (e.g. node --import tsx src/generate.ts path/to/catalog.json).");
  }
  if (!existsSync(catalogPath)) {
    throw new Error(`Catalog file not found: ${catalogPath}`);
  }

  let parsed: unknown;
  try {
    const rawText = readFileSync(catalogPath, "utf-8");
    parsed = JSON.parse(rawText);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse catalog JSON at ${catalogPath}: ${message}`);
  }

  const tools = extractToolArray(parsed);
  if (!tools) {
    throw new Error(
      `Invalid catalog format in ${catalogPath}: expected a JSON array of tools or an object with a 'tools' or 'items' array.`,
    );
  }
  if (tools.length === 0) {
    throw new Error(`Catalog at ${catalogPath} contains 0 tools.`);
  }

  return tools;
}

function extractToolArray(parsed: unknown): RawTool[] | null {
  if (Array.isArray(parsed)) {
    return parsed as RawTool[];
  }
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.tools)) return obj.tools as RawTool[];
    if (Array.isArray(obj.items)) return obj.items as RawTool[];
    if (Array.isArray(obj.actions)) return obj.actions as RawTool[];
  }
  return null;
}

/**
 * Resolves a local JSON Schema `$ref` (e.g. `#/$defs/Issue` or `#/definitions/Issue`).
 */
export function resolveRef(
  schema: JsonSchema | undefined,
  defs: Record<string, JsonSchema>,
  visited: Set<string>,
): { resolved: JsonSchema; defName?: string } | null {
  if (!schema || typeof schema !== "object") return null;

  if (typeof schema.$ref === "string") {
    const refName = schema.$ref.split("/").pop();
    if (!refName || visited.has(refName)) return null;
    const target = defs[refName];
    if (!target) return null;
    const nextVisited = new Set(visited);
    nextVisited.add(refName);
    const deeper = resolveRef(target, defs, nextVisited);
    if (deeper) {
      return {
        resolved: { ...target, ...deeper.resolved },
        defName: deeper.defName ?? refName,
      };
    }
    return { resolved: target, defName: refName };
  }

  // Handle single-branch or object-like anyOf / oneOf / allOf wrappers
  for (const compositeKey of ["allOf", "anyOf", "oneOf"] as const) {
    const variants = schema[compositeKey];
    if (Array.isArray(variants) && variants.length > 0) {
      if (compositeKey === "allOf") {
        const mergedProps: Record<string, JsonSchema> = {};
        let mergedDesc = schema.description as string | undefined;
        let lastDef: string | undefined;
        for (const v of variants) {
          const r = resolveRef(v, defs, visited);
          if (r?.resolved?.properties) {
            Object.assign(mergedProps, r.resolved.properties);
          }
          if (!mergedDesc && r?.resolved?.description) {
            mergedDesc = r.resolved.description;
          }
          if (r?.defName) lastDef = r.defName;
        }
        if (Object.keys(mergedProps).length > 0) {
          return {
            resolved: { ...schema, type: "object", properties: mergedProps, description: mergedDesc },
            defName: lastDef,
          };
        }
      } else {
        const nonNull = variants.find((v) => v && v.type !== "null");
        if (nonNull) {
          return resolveRef(nonNull, defs, visited);
        }
      }
    }
  }

  return { resolved: schema };
}
