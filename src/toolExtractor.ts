import { resolveRef } from "./catalogParser.ts";
import type { ActionKind, InputParam, JsonSchema, OutputField, RawTool, ToolProfile } from "./types.ts";

const HINT_TAGS = new Set([
  "openworldhint",
  "mcpignore",
  "readonlyhint",
  "idempotenthint",
  "updatehint",
  "destructivehint",
  "createhint",
  "important",
  "deprecated",
  "graphql",
]);

const NON_LOOKUP_PARAM_NAMES = new Set([
  "body",
  "message",
  "commit_message",
  "commit_title",
  "title",
  "description",
  "content",
  "text",
  "summary",
  "reason",
  "note",
  "notes",
  "query",
  "q",
  "page",
  "per_page",
  "limit",
  "offset",
  "cursor",
  "since",
  "until",
  "sort",
  "order",
  "direction",
  "state",
  "status",
  "visibility",
  "merge_method",
  "accept",
  "media_type",
  "clientmutationid",
  "client_mutation_id",
  "amount",
  "color",
  "private",
  "draft",
  "force",
  "confirm",
  "encoding",
  "filter",
  "value",
  "values",
  "payload",
  "secret",
  "password",
  "sarif",
]);

const IDENTIFIER_SUFFIXES = new Set([
  "id",
  "ids",
  "number",
  "slug",
  "name",
  "sha",
  "ref",
  "key",
  "token",
  "login",
  "username",
  "email",
  "owner",
  "repo",
  "org",
  "url",
  "uri",
  "path",
  "branch",
  "tag",
  "node_id",
  "handle",
  "code",
]);

const SKIP_OUTPUT_PROPS = new Set(["error", "successful", "errors", "extensions", "links", "_links"]);

/**
 * Splits camelCase, PascalCase, snake_case, and kebab-case strings into lowercase tokens.
 */
export function tokenizeIdentifier(raw: string): string[] {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Simple singularization for English nouns used in API schemas.
 */
export function singularize(word: string): string {
  if (word.length <= 3) return word;
  if (word.endsWith("ies") && word.length > 4) return word.slice(0, -3) + "y";
  if (word.endsWith("ses") || word.endsWith("ches") || word.endsWith("shes") || word.endsWith("xes")) {
    return word.slice(0, -2);
  }
  if (word.endsWith("s") && !word.endsWith("ss") && !word.endsWith("us") && !word.endsWith("is")) {
    return word.slice(0, -1);
  }
  return word;
}

export function normalizeTokens(raw: string): string[] {
  return tokenizeIdentifier(raw).map(singularize);
}

export function slugOf(tool: RawTool): string | undefined {
  const s = tool.slug ?? tool.name ?? tool.function?.name;
  return typeof s === "string" && s.trim() ? s.trim() : undefined;
}

/**
 * Extracts normalized profiles for all valid tools in a catalog.
 */
export function extractToolProfiles(rawTools: RawTool[]): ToolProfile[] {
  const profiles: ToolProfile[] = [];
  const seenSlugs = new Set<string>();

  for (const tool of rawTools) {
    const slug = slugOf(tool);
    if (!slug || seenSlugs.has(slug)) continue;
    seenSlugs.add(slug);
    profiles.push(extractSingleProfile(tool, slug));
  }

  return profiles;
}

function extractSingleProfile(tool: RawTool, slug: string): ToolProfile {
  const tags = Array.isArray(tool.tags) ? tool.tags.filter((t): t is string => typeof t === "string") : [];
  const lowerTags = new Set(tags.map((t) => t.toLowerCase()));
  const description = String(tool.description ?? tool.function?.description ?? "").trim();
  const name = String(tool.name ?? slug).trim();

  const isDeprecated = Boolean(tool.isDeprecated) || lowerTags.has("deprecated");
  const isReadOnly = lowerTags.has("readonlyhint");
  const isDestructive = lowerTags.has("destructivehint");

  const service = inferService(slug, tags, tool);
  const actionKind = inferActionKind(slug, name, lowerTags);

  const inputSchema: JsonSchema = tool.inputParameters ?? tool.function?.parameters ?? {};
  const requiredSet = new Set<string>(
    Array.isArray(inputSchema.required) ? inputSchema.required.map(String) : [],
  );
  const inputProps: Record<string, JsonSchema> = inputSchema.properties ?? {};

  const requiredInputs: InputParam[] = [];
  const optionalInputs: InputParam[] = [];
  const allInputs = new Map<string, InputParam>();

  for (const [paramName, propSchema] of Object.entries(inputProps)) {
    const param = buildInputParam(paramName, propSchema ?? {}, requiredSet.has(paramName), actionKind, slug);
    allInputs.set(paramName, param);
    if (param.required) {
      requiredInputs.push(param);
    } else {
      optionalInputs.push(param);
    }
  }

  // Handle required keys that might be omitted from `properties`
  for (const reqName of requiredSet) {
    if (!allInputs.has(reqName)) {
      const param = buildInputParam(reqName, {}, true, actionKind, slug);
      allInputs.set(reqName, param);
      requiredInputs.push(param);
    }
  }

  const { fields: outputFields, primaryEntities } = extractOutputFields(tool.outputParameters, slug);

  return {
    slug,
    name,
    description,
    service,
    tags,
    actionKind,
    isDeprecated,
    isReadOnly,
    isDestructive,
    requiredInputs,
    optionalInputs,
    allInputs,
    outputFields,
    primaryEntities,
  };
}

function inferService(slug: string, tags: string[], tool: RawTool): string {
  const toolkitPrefix = tool.toolkit?.slug ? `${tool.toolkit.slug.toLowerCase()}_` : "";
  const domainTags = tags.filter((t) => !HINT_TAGS.has(t.toLowerCase()));

  // Prefer concise lowercase/slug-like domain tags (e.g. "issues", "pulls", "repos", "actions")
  const conciseTag = domainTags.find((t) => !t.includes(" ") && t === t.toLowerCase());
  if (conciseTag) return conciseTag;

  if (domainTags.length > 0) {
    return domainTags[0].toLowerCase().replace(/\s+/g, "-");
  }

  // Fallback: derive resource from slug (strip toolkit prefix + action verb)
  let trimmed = slug.toLowerCase();
  if (toolkitPrefix && trimmed.startsWith(toolkitPrefix)) {
    trimmed = trimmed.slice(toolkitPrefix.length);
  } else {
    const firstSep = trimmed.indexOf("_");
    if (firstSep > 0) trimmed = trimmed.slice(firstSep + 1);
  }
  const tokens = trimmed.split("_").filter(Boolean);
  const stopWords = new Set(["get", "list", "create", "update", "delete", "remove", "add", "set", "check", "a", "an", "the", "for", "of", "in", "on", "to", "by", "all"]);
  const meaningful = tokens.filter((t) => !stopWords.has(t));
  if (meaningful.length > 0) {
    return meaningful[meaningful.length - 1];
  }
  return "general";
}

function inferActionKind(slug: string, name: string, lowerTags: Set<string>): ActionKind {
  const tokens = tokenizeIdentifier(slug);
  const nameTokens = tokenizeIdentifier(name);
  // Inspect leading action verbs (first 1-2 words after toolkit prefix), not noun suffixes like "user list"
  const verbCandidates = [tokens[1], tokens[2], nameTokens[0], nameTokens[1]].filter(
    (t): t is string => Boolean(t),
  );

  if (verbCandidates.some((t) => ["list", "search", "find", "discover", "query"].includes(t))) {
    return "list";
  }
  if (
    lowerTags.has("destructivehint") ||
    verbCandidates.some((t) => ["delete", "remove", "destroy", "purge", "revoke", "clear", "uninstall", "abort", "cancel"].includes(t))
  ) {
    return "delete";
  }
  if (
    lowerTags.has("createhint") ||
    verbCandidates.some((t) => ["create", "add", "open", "start", "trigger", "generate", "fork", "publish", "upload", "queue", "dispatch", "request", "invite"].includes(t))
  ) {
    return "create";
  }
  if (
    lowerTags.has("readonlyhint") ||
    verbCandidates.some((t) => ["get", "fetch", "read", "retrieve", "show", "view", "check", "download", "export", "inspect", "lookup"].includes(t))
  ) {
    return "get";
  }
  if (
    lowerTags.has("updatehint") ||
    verbCandidates.some((t) => ["update", "edit", "patch", "set", "merge", "close", "reopen", "lock", "unlock", "approve", "assign", "unassign", "enable", "disable", "sync", "rename", "replace", "transfer", "manage", "configure", "rotate", "refresh"].includes(t))
  ) {
    return "mutate";
  }
  return "other";
}

function buildInputParam(
  name: string,
  schema: JsonSchema,
  required: boolean,
  actionKind: ActionKind,
  toolSlug: string,
): InputParam {
  const type = inferSchemaType(schema);
  const description = String(schema.description ?? schema.title ?? "").trim();
  const tokens = normalizeTokens(name);
  const lower = name.toLowerCase();
  const lastToken = tokens[tokens.length - 1] ?? "";
  const slugHead = tokenizeIdentifier(toolSlug).slice(0, 3);
  const isCreationVerb = slugHead.some((t) =>
    ["create", "new", "open", "fork", "generate", "start", "configure"].includes(t),
  );

  let isLookupCandidate = true;
  if (type === "boolean" || type === "object") {
    isLookupCandidate = false;
  } else if (NON_LOOKUP_PARAM_NAMES.has(lower)) {
    isLookupCandidate = false;
  } else if (actionKind === "create" && isCreationVerb && (lower === "name" || lower === "slug" || lower === "label")) {
    // Creating a brand-new entity takes its name/slug from the user, not from another tool's output
    isLookupCandidate = false;
  } else if (/\b(base64|gzip|public\s+(?:ssh\s+)?key|private\s+key|passphrase)\b/i.test(description)) {
    isLookupCandidate = false;
  } else if (Array.isArray(schema.enum) && schema.enum.length > 0 && !IDENTIFIER_SUFFIXES.has(lastToken)) {
    isLookupCandidate = false;
  } else if (type === "array" && !lower.endsWith("_ids") && !lower.endsWith("ids") && !IDENTIFIER_SUFFIXES.has(lastToken)) {
    isLookupCandidate = false;
  }

  return {
    name,
    tokens,
    required,
    type,
    description,
    isLookupCandidate,
  };
}

function inferSchemaType(schema: JsonSchema): string {
  if (typeof schema.type === "string") return schema.type;
  if (Array.isArray(schema.anyOf)) {
    const first = schema.anyOf.find((x: JsonSchema) => x?.type && x.type !== "null");
    if (first?.type) return String(first.type);
  }
  return "string";
}

function extractOutputFields(
  outputSchema: JsonSchema | undefined,
  slug: string,
): { fields: OutputField[]; primaryEntities: string[] } {
  if (!outputSchema || typeof outputSchema !== "object") {
    return { fields: [], primaryEntities: [] };
  }

  const defs: Record<string, JsonSchema> = {
    ...(outputSchema.$defs ?? {}),
    ...(outputSchema.definitions ?? {}),
  };

  // Unwrap Composio's `{ properties: { data: ..., error, successful } }` wrapper if present
  let rootSchema = outputSchema;
  let rootEntity = cleanResponseEntityName(outputSchema.title ?? slug, slug);

  if (outputSchema.properties?.data) {
    const resolvedData = resolveRef(outputSchema.properties.data, defs, new Set());
    if (resolvedData) {
      rootSchema = resolvedData.resolved;
      rootEntity = cleanResponseEntityName(
        resolvedData.defName ?? resolvedData.resolved.title ?? rootEntity,
        slug,
      );
    }
  }

  const fields: OutputField[] = [];
  const primaryEntities = new Set<string>();
  if (rootEntity) primaryEntities.add(rootEntity);

  const visitedPaths = new Set<string>();

  function walk(
    schema: JsonSchema,
    entity: string,
    prefixPath: string,
    depth: number,
    inArray: boolean,
  ): void {
    if (!schema || typeof schema !== "object" || depth > 3) return;
    if (entity.toLowerCase().includes("graphqlerror")) return;

    const resolvedWrap = resolveRef(schema, defs, new Set());
    if (!resolvedWrap) return;
    const node = resolvedWrap.resolved;
    const activeEntity = resolvedWrap.defName
      ? cleanResponseEntityName(resolvedWrap.defName, slug)
      : entity;

    if (node.type === "array" && node.items) {
      const itemWrap = resolveRef(node.items, defs, new Set());
      if (itemWrap) {
        const itemEntity = cleanResponseEntityName(
          itemWrap.defName ?? itemWrap.resolved.title ?? activeEntity,
          slug,
        );
        if (depth <= 1 && itemEntity) primaryEntities.add(itemEntity);
        walk(itemWrap.resolved, itemEntity, `${prefixPath}[]`, depth, true);
      }
      return;
    }

    const props = node.properties;
    if (!props || typeof props !== "object") return;

    for (const [propName, rawPropSchema] of Object.entries<JsonSchema>(props)) {
      if (SKIP_OUTPUT_PROPS.has(propName.toLowerCase())) continue;

      const fullPath = prefixPath ? `${prefixPath}.${propName}` : propName;
      if (visitedPaths.has(fullPath)) continue;
      visitedPaths.add(fullPath);

      const propWrap = resolveRef(rawPropSchema, defs, new Set());
      const propSchema = propWrap?.resolved ?? rawPropSchema ?? {};
      const propType = inferSchemaType(propSchema);

      if (propSchema.type === "array" && propSchema.items) {
        const itemWrap = resolveRef(propSchema.items, defs, new Set());
        if (itemWrap) {
          const itemEntity = cleanResponseEntityName(
            itemWrap.defName ?? itemWrap.resolved.title ?? propName,
            slug,
          );
          if (itemWrap.resolved.properties) {
            if (depth === 0 && itemEntity) primaryEntities.add(itemEntity);
            walk(itemWrap.resolved, itemEntity, `${fullPath}[]`, depth + 1, true);
          } else {
            fields.push(makeOutputField(activeEntity, propName, fullPath, "array", propSchema, depth, true));
          }
        }
        continue;
      }

      if (propSchema.properties && depth < 3) {
        const nestedEntity = cleanResponseEntityName(
          propWrap?.defName ?? propSchema.title ?? propName,
          slug,
        );
        // Also record if nested object name itself represents a useful field
        walk(propSchema, nestedEntity, fullPath, depth + 1, inArray);
        continue;
      }

      // Skip raw container objects (`data` with additionalProperties: true and no concrete properties)
      if (propType === "object" && !propSchema.properties) {
        continue;
      }

      fields.push(makeOutputField(activeEntity, propName, fullPath, propType, propSchema, depth, inArray));
    }
  }

  walk(rootSchema, rootEntity, "", 0, false);

  return {
    fields,
    primaryEntities: [...primaryEntities].filter(Boolean),
  };
}

function makeOutputField(
  entity: string,
  field: string,
  path: string,
  type: string,
  schema: JsonSchema,
  depth: number,
  isArrayElement: boolean,
): OutputField {
  return {
    entity,
    entityTokens: normalizeTokens(entity),
    field,
    fieldTokens: normalizeTokens(field),
    path,
    type,
    description: String(schema.description ?? schema.title ?? "").trim(),
    depth,
    isArrayElement,
  };
}

function cleanResponseEntityName(rawName: string, fallbackSlug: string): string {
  let cleaned = rawName.trim();
  // Strip common response wrapper suffixes like ListRepositoryIssuesResponse -> RepositoryIssues
  cleaned = cleaned.replace(/ResponseWrapper$/i, "").replace(/Response$/i, "");
  // Strip leading action verbs on response type names like ListRepositoryIssues -> RepositoryIssues
  cleaned = cleaned.replace(
    /^(List|Get|Fetch|Search|Find|Create|Update|Delete|Add|Remove|Check|Merge)(For[A-Z]|Of[A-Z]|In[A-Z])?/i,
    "",
  );
  // Strip leading English articles like ARepository -> Repository, AnIssue -> Issue
  cleaned = cleaned.replace(/^(A|An|The)(?=[A-Z])/, "");
  if (!cleaned) {
    return fallbackSlug;
  }
  return cleaned;
}
