import { normalizeTokens, singularize } from "./toolExtractor.ts";
import type { ActionKind, GraphEdge, InputParam, OutputField, ToolProfile } from "./types.ts";

export interface CandidateMatch {
  from: string;
  to: string;
  label: string;
  score: number;
  source: "schema" | "heuristic" | "llm";
  reason: string;
}

export interface MatcherConfig {
  /** Max edges to keep per (consumer, requiredParam) for normal parameters */
  maxProducersPerParam?: number;
  /** Max edges to keep per (consumer, requiredParam) for high-fan-in context parameters */
  maxProducersPerContextParam?: number;
  /** Minimum confidence score for emitting a deterministic edge */
  minScore?: number;
}

const DEFAULT_CONFIG: Required<MatcherConfig> = {
  maxProducersPerParam: 4,
  maxProducersPerContextParam: 3,
  minScore: 4.5,
};

const GENERIC_ATTR_TOKENS = new Set([
  "id",
  "ids",
  "number",
  "name",
  "slug",
  "sha",
  "ref",
  "key",
  "login",
  "username",
  "url",
  "uri",
  "code",
  "handle",
  "token",
]);

const TOKEN_SYNONYMS: Record<string, string[]> = {
  repo: ["repository"],
  repository: ["repo"],
  org: ["organization"],
  organization: ["org"],
  pr: ["pull", "request"],
  pull: ["pull", "request"],
  owner: ["user", "organization", "owner"],
  username: ["user", "owner", "actor", "account"],
  user: ["username", "owner", "account"],
  branch: ["branch", "ref"],
  ref: ["branch", "tag", "ref"],
  sha: ["sha", "commit", "oid"],
  commit: ["commit", "sha"],
  actor: ["user", "login"],
  assignee: ["user", "login"],
  author: ["user", "login"],
  hook: ["webhook"],
  webhook: ["hook"],
};

const ACTION_KIND_SCORE: Record<ActionKind, number> = {
  list: 3.0,
  create: 2.2,
  get: 1.4,
  other: 0.4,
  mutate: -1.5,
  delete: -10.0,
};

export interface MatchResult {
  edges: CandidateMatch[];
  /** Consumers & params that had 0 confident deterministic matches (candidates for LLM inference) */
  unresolved: Array<{ consumer: ToolProfile; param: InputParam }>;
  /** Context params detected dynamically from corpus frequency */
  contextParams: Set<string>;
}

/**
 * Discovers producer -> consumer dependencies across normalized tool profiles
 * using schema structure, entity/token alignment, action semantics, and description clues.
 */
export function matchDependencies(
  profiles: ToolProfile[],
  config: MatcherConfig = {},
): MatchResult {
  const cfg = { ...DEFAULT_CONFIG, ...config };

  // 1. Compute required parameter frequencies to identify high-fan-in context params (e.g. owner, repo, org)
  const reqFreq = new Map<string, number>();
  for (const p of profiles) {
    for (const inp of p.requiredInputs) {
      reqFreq.set(inp.name, (reqFreq.get(inp.name) ?? 0) + 1);
    }
  }
  const contextThreshold = Math.max(15, Math.floor(profiles.length * 0.08));
  const contextParams = new Set<string>(
    [...reqFreq.entries()]
      .filter(([, count]) => count >= contextThreshold)
      .map(([name]) => name),
  );

  // 2. Build inverted index from output field tokens & entity tokens to candidate producers
  const eligibleProducers = profiles.filter(
    (p) => !p.isDeprecated && !p.isDestructive && p.actionKind !== "delete" && p.actionKind !== "mutate",
  );

  const byFieldToken = new Map<string, Array<{ producer: ToolProfile; field: OutputField }>>();
  for (const producer of eligibleProducers) {
    for (const field of producer.outputFields) {
      const fTok = singularize(field.field.toLowerCase());
      addToIndex(byFieldToken, fTok, { producer, field });
      for (const tok of field.fieldTokens) {
        addToIndex(byFieldToken, tok, { producer, field });
      }
    }
  }

  const allMatches: CandidateMatch[] = [];
  const unresolved: Array<{ consumer: ToolProfile; param: InputParam }> = [];

  for (const consumer of profiles) {
    const consumerReqNames = new Set(consumer.requiredInputs.map((r) => r.name));
    const consumerContextTokens = buildContextTokens(consumer);

    for (const param of consumer.requiredInputs) {
      if (!param.isLookupCandidate) continue;

      const isContext = contextParams.has(param.name);
      const parsedParam = decomposeParam(param, consumer);
      const candidates = gatherCandidateProducers(
        parsedParam,
        eligibleProducers,
        byFieldToken,
      );

      const scored: CandidateMatch[] = [];

      for (const { producer, bestField, baseMatchScore, reason } of candidates) {
        if (producer.slug === consumer.slug) continue;
        // A tool that requires the exact same parameter cannot be a precursor producer of it
        if (producer.requiredInputs.some((r) => r.name === param.name)) continue;

        if (isContext) {
          const ctxScore = scoreContextProducer(producer, parsedParam, bestField, baseMatchScore);
          if (ctxScore >= cfg.minScore + 1.5) {
            scored.push({
              from: producer.slug,
              to: consumer.slug,
              label: param.name,
              score: ctxScore,
              source: bestField ? "schema" : "heuristic",
              reason,
            });
          }
          continue;
        }

        const totalScore = scoreCandidate(
          producer,
          consumer,
          consumerReqNames,
          consumerContextTokens,
          parsedParam,
          bestField,
          baseMatchScore,
        );

        if (totalScore >= cfg.minScore) {
          scored.push({
            from: producer.slug,
            to: consumer.slug,
            label: param.name,
            score: totalScore,
            source: bestField ? "schema" : "heuristic",
            reason,
          });
        }
      }

      scored.sort((a, b) => b.score - a.score || a.from.localeCompare(b.from));

      const cap = isContext ? cfg.maxProducersPerContextParam : cfg.maxProducersPerParam;
      const topScore = scored[0]?.score ?? 0;
      // Keep credible producers within a tight quality band of the best producer
      const selected = scored
        .filter((m, idx) => idx < cap && m.score >= Math.max(cfg.minScore, topScore - 1.5))
        .slice(0, cap);

      if (selected.length > 0) {
        allMatches.push(...selected);
      } else if (!isContext) {
        unresolved.push({ consumer, param });
      }
    }
  }

  return { edges: allMatches, unresolved, contextParams };
}

interface ParsedParam {
  raw: InputParam;
  lowerName: string;
  tokens: string[];
  entityTokens: string[];
  attrToken: string;
  isSingleToken: boolean;
  isBareGenericAttr: boolean;
}

const SLUG_NOISE_WORDS = new Set([
  "get", "list", "create", "update", "delete", "remove", "add", "set", "check",
  "fetch", "search", "find", "lookup", "enable", "disable", "clear", "sync",
  "a", "an", "the", "for", "of", "in", "on", "to", "by", "from", "with", "and",
  "or", "all", "authenticated", "github", "rest", "graphql", "graph", "ql",
]);

function decomposeParam(param: InputParam, consumer: ToolProfile): ParsedParam {
  const lowerName = param.name.toLowerCase();
  const tokens = param.tokens;
  const last = tokens[tokens.length - 1] ?? lowerName;

  if (tokens.length >= 2 && GENERIC_ATTR_TOKENS.has(last)) {
    return {
      raw: param,
      lowerName,
      tokens,
      entityTokens: tokens.slice(0, -1),
      attrToken: last,
      isSingleToken: false,
      isBareGenericAttr: false,
    };
  }

  // Bare generic attribute (e.g. `name`, `id`, `key`, `url`, `slug`):
  // derive entity context from the consumer's slug so `DELETE_LABEL(name)` only matches `Label`, not `Branch`!
  if (tokens.length === 1 && GENERIC_ATTR_TOKENS.has(last)) {
    const rawEntity = normalizeTokens(consumer.slug).filter((t) => !SLUG_NOISE_WORDS.has(t));
    // Strip broad scope nouns (repository/organization/user) only when more specific entity nouns exist
    const scopeWords = new Set(["repository", "repo", "organization", "org", "user"]);
    const specificEntity = rawEntity.filter((t) => !scopeWords.has(t));
    const inferredEntity = specificEntity.length > 0 ? specificEntity : rawEntity;
    return {
      raw: param,
      lowerName,
      tokens,
      entityTokens: inferredEntity,
      attrToken: last,
      isSingleToken: false,
      isBareGenericAttr: true,
    };
  }

  return {
    raw: param,
    lowerName,
    tokens,
    entityTokens: tokens,
    attrToken: last,
    isSingleToken: tokens.length === 1,
    isBareGenericAttr: false,
  };
}

function gatherCandidateProducers(
  parsed: ParsedParam,
  eligibleProducers: ToolProfile[],
  byFieldToken: Map<string, Array<{ producer: ToolProfile; field: OutputField }>>,
): Array<{
  producer: ToolProfile;
  bestField: OutputField | null;
  baseMatchScore: number;
  reason: string;
}> {
  const bestByProducer = new Map<
    string,
    { producer: ToolProfile; bestField: OutputField | null; baseMatchScore: number; reason: string }
  >();

  // Determine which field tokens in output schemas could match this parameter
  const searchFieldTokens = new Set<string>([parsed.attrToken, singularize(parsed.lowerName)]);
  if (parsed.isSingleToken) {
    // A single-token resource identifier (e.g. branch, environment, org, owner) often maps to Entity.name / slug / login / ref
    searchFieldTokens.add("name");
    searchFieldTokens.add("slug");
    searchFieldTokens.add("login");
    searchFieldTokens.add("key");
    if (["branch", "ref", "tag"].includes(parsed.attrToken)) {
      searchFieldTokens.add("ref");
    }
    if (parsed.attrToken === "sha") {
      searchFieldTokens.add("sha");
      searchFieldTokens.add("oid");
    }
  }
  if (parsed.attrToken === "id") {
    searchFieldTokens.add("id");
  }
  if (parsed.attrToken === "name") {
    searchFieldTokens.add("name");
    searchFieldTokens.add("login");
  }

  for (const tok of searchFieldTokens) {
    const entries = byFieldToken.get(tok);
    if (!entries) continue;
    for (const { producer, field } of entries) {
      const match = evaluateFieldMatch(parsed, field);
      if (match.score <= 0) continue;

      const prev = bestByProducer.get(producer.slug);
      if (!prev || match.score > prev.baseMatchScore) {
        bestByProducer.set(producer.slug, {
          producer,
          bestField: field,
          baseMatchScore: match.score,
          reason: match.reason,
        });
      }
    }
  }

  // Fallback for tools with opaque output schemas (e.g., GraphQL additionalProperties: true):
  // match producer slug/primaryEntities against entityTokens + action kind
  if (parsed.entityTokens.length > 0) {
    for (const producer of eligibleProducers) {
      if (bestByProducer.has(producer.slug)) continue;
      const slugTokens = normalizeTokens(producer.slug);
      const entityOverlap = countExpandedOverlap(parsed.entityTokens, slugTokens);
      if (entityOverlap === parsed.entityTokens.length && (producer.actionKind === "list" || producer.actionKind === "create")) {
        // Only allow opaque-schema heuristic if the producer actually lacks concrete outputFields
        if (producer.outputFields.length === 0) {
          bestByProducer.set(producer.slug, {
            producer,
            bestField: null,
            baseMatchScore: 3.2,
            reason: `opaque-schema ${producer.actionKind} match on ${parsed.entityTokens.join("_")}`,
          });
        }
      }
    }
  }

  return [...bestByProducer.values()];
}

function evaluateFieldMatch(
  parsed: ParsedParam,
  field: OutputField,
): { score: number; reason: string } {
  const fieldType = field.type.toLowerCase();
  // A boolean or object output property cannot supply a string/integer identifier
  if (fieldType === "boolean" || fieldType === "object") {
    return { score: 0, reason: "" };
  }
  if (parsed.raw.type === "integer" && fieldType === "boolean") {
    return { score: 0, reason: "" };
  }

  const fieldLower = field.field.toLowerCase();
  const entitySet = new Set(expandSynonyms(field.entityTokens));
  const fieldTokenSet = new Set(field.fieldTokens);

  // 1. Exact property name match (e.g., issue_number -> issue_number, sha -> sha, ref -> ref)
  if (fieldLower === parsed.lowerName) {
    const entityAligned = parsed.entityTokens.some((t) => entitySet.has(t));
    // Bare generic attributes (`name`, `id`, `key`, `url`, `slug`) MUST align with the consumer's entity
    if (parsed.isBareGenericAttr) {
      if (parsed.entityTokens.length === 0 || !entityAligned || field.depth > 1) {
        return { score: 0, reason: "" };
      }
      const coverage =
        parsed.entityTokens.filter((t) => expandSynonyms([t]).some((s) => entitySet.has(s))).length /
        parsed.entityTokens.length;
      if (coverage < 0.5) return { score: 0, reason: "" };
      return {
        score: 4.0 + coverage * 1.5 - field.depth * 0.6,
        reason: `bare-attr ${field.entity}.${field.field} (d${field.depth})`,
      };
    }

    if (GENERIC_ATTR_TOKENS.has(parsed.lowerName) && field.depth > 1 && !entityAligned) {
      return { score: 1.5, reason: `nested exact field ${field.entity}.${field.field}` };
    }
    const depthPenalty = entityAligned ? Math.max(0, field.depth - 1) * 0.6 : field.depth * 1.4;
    const alignBonus = entityAligned ? 1.0 : 0;
    return {
      score: Math.max(1.0, 5.2 + alignBonus - depthPenalty),
      reason: `exact field ${field.entity}.${field.field} (d${field.depth})`,
    };
  }

  // 2. Entity-qualified attribute match (e.g., issue_number <-> Issue.number, pull_number <-> PullRequest.number)
  const attrMatches =
    fieldLower === parsed.attrToken ||
    (!parsed.isSingleToken && fieldTokenSet.has(parsed.attrToken)) ||
    (parsed.isSingleToken &&
      (fieldLower === "name" ||
        fieldLower === "slug" ||
        fieldLower === "login" ||
        fieldLower === "key" ||
        (["branch", "ref", "tag"].includes(parsed.attrToken) && fieldLower === "ref")));

  if (!attrMatches) {
    return { score: 0, reason: "" };
  }

  if (parsed.entityTokens.length === 0) {
    return { score: 1.0, reason: `attr-only ${field.entity}.${field.field}` };
  }

  // Check how well the param's entityTokens match the output field's entityTokens
  let matchedEntityTokens = 0;
  for (const et of parsed.entityTokens) {
    const expanded = expandSynonyms([et]);
    if (expanded.some((syn) => entitySet.has(syn))) {
      matchedEntityTokens++;
    }
  }

  if (matchedEntityTokens === 0) {
    // Special case: `sha` or `commit_sha` matching `BranchCommit.sha` or `Commit.sha`
    if (parsed.attrToken === "sha" && fieldLower === "sha") {
      return { score: 3.5, reason: `sha field ${field.entity}.${field.field}` };
    }
    return { score: 0, reason: "" };
  }

  const coverage = matchedEntityTokens / parsed.entityTokens.length;
  if (coverage < 0.5) return { score: 0, reason: "" };

  // Strong boost if entity tokens match cleanly and it's not deeply nested
  const exactEntityBonus = matchedEntityTokens === parsed.entityTokens.length ? 1.5 : 0.3;
  const depthPenalty = Math.max(0, field.depth - 1) * 1.1;
  const score = 4.2 * coverage + exactEntityBonus - depthPenalty;

  return {
    score,
    reason: `entity+attr ${field.entity}.${field.field} (d${field.depth})`,
  };
}

function scoreContextProducer(
  producer: ToolProfile,
  parsed: ParsedParam,
  bestField: OutputField | null,
  baseMatchScore: number,
): number {
  if (!bestField) return 0;
  // Context params (owner, repo, org, username) should only come from primary discovery/creation tools
  if (producer.actionKind !== "list" && producer.actionKind !== "create" && !(producer.actionKind === "get" && producer.requiredInputs.length === 0)) {
    return 0;
  }
  // Avoid high-prerequisite tools as root context producers
  if (producer.requiredInputs.length > 1) return 0;
  if (bestField.depth > 2) return 0;

  // Producer's slug/primary entity should be about that context entity
  const slugTokens = normalizeTokens(producer.slug);
  const primaryTokens = producer.primaryEntities.flatMap(normalizeTokens);
  const targetTokens = expandSynonyms(parsed.entityTokens);

  const exactEntityInPrimary = parsed.entityTokens.some((t) => primaryTokens.includes(t));
  const exactEntityInSlug = parsed.entityTokens.some((t) => slugTokens.includes(t));
  const exactFieldEntity = parsed.entityTokens.some((t) => bestField.entityTokens.includes(t));
  const entityInPrimary = targetTokens.some((t) => primaryTokens.includes(t));
  const entityInSlug = targetTokens.some((t) => slugTokens.includes(t));
  if (!entityInPrimary && !entityInSlug) return 0;

  let score = baseMatchScore + ACTION_KIND_SCORE[producer.actionKind];
  if (producer.requiredInputs.length === 0) score += 2.0;
  if (entityInPrimary) score += 1.2;
  if (exactEntityInPrimary || exactEntityInSlug || exactFieldEntity) score += 1.8;
  if (bestField.depth <= 1) score += 1.0;
  if (producer.tags.some((t) => t.toLowerCase() === "important")) score += 1.2;
  // Slightly prefer concise general discovery endpoints over niche multi-clause endpoints
  score -= Math.max(0, slugTokens.length - 4) * 0.4;
  return score;
}

function scoreCandidate(
  producer: ToolProfile,
  consumer: ToolProfile,
  consumerReqNames: Set<string>,
  consumerContextTokens: Set<string>,
  parsed: ParsedParam,
  bestField: OutputField | null,
  baseMatchScore: number,
): number {
  let score = baseMatchScore;
  score += ACTION_KIND_SCORE[producer.actionKind];

  // Prefer producers whose required inputs are a subset of the consumer's required inputs
  const producerReqNames = producer.requiredInputs.map((r) => r.name);
  const extraReqs = producerReqNames.filter((r) => !consumerReqNames.has(r));
  score -= extraReqs.length * 1.1;
  if (extraReqs.length === 0) score += 0.8;

  // Service / domain affinity (helpful tie-breaker when multiple entities share `id` or `number`)
  if (producer.service === consumer.service) {
    score += 1.0;
  }

  // Slug & description alignment between producer and param/consumer context
  const producerTokens = new Set([
    ...normalizeTokens(producer.slug),
    ...producer.primaryEntities.flatMap(normalizeTokens),
  ]);

  const paramEntityOverlap = countExpandedOverlap(parsed.entityTokens, [...producerTokens]);
  score += paramEntityOverlap * 0.9;

  // Disambiguate generic params and compound entities using consumer context
  // e.g. `run_id` in `CANCEL_WORKFLOW_RUN` prefers `WorkflowRun` over `CheckRun`
  const consumerQualifiers = [...consumerContextTokens].filter(
    (t) => !["get", "list", "create", "update", "delete", "github", "repository", "repo", "owner", "a", "an", "the", "for", "of", "in", "to"].includes(t),
  );
  const qualifierOverlap = consumerQualifiers.filter((t) => producerTokens.has(t)).length;
  score += Math.min(2.4, qualifierOverlap * 0.8);

  // Prefer array-returning list tools when field is inside a list item
  if (bestField?.isArrayElement && producer.actionKind === "list") {
    score += 0.6;
  }

  // Slight boost for tools tagged `important`
  if (producer.tags.some((t) => t.toLowerCase() === "important")) {
    score += 0.3;
  }

  return score;
}

function buildContextTokens(tool: ToolProfile): Set<string> {
  return new Set([
    ...normalizeTokens(tool.slug),
    ...normalizeTokens(tool.service),
  ]);
}

function expandSynonyms(tokens: string[]): string[] {
  const out = new Set<string>();
  for (const t of tokens) {
    out.add(t);
    const syns = TOKEN_SYNONYMS[t];
    if (syns) {
      for (const s of syns) out.add(s);
    }
  }
  return [...out];
}

function countExpandedOverlap(needles: string[], haystack: string[]): number {
  const haySet = new Set(haystack);
  let count = 0;
  for (const n of needles) {
    if (expandSynonyms([n]).some((s) => haySet.has(s))) {
      count++;
    }
  }
  return count;
}

function addToIndex<T>(map: Map<string, T[]>, key: string, item: T): void {
  if (!key) return;
  let arr = map.get(key);
  if (!arr) {
    arr = [];
    map.set(key, arr);
  }
  arr.push(item);
}

export function toGraphEdges(matches: CandidateMatch[]): GraphEdge[] {
  return matches.map((m) => ({
    from: m.from,
    to: m.to,
    label: m.label,
  }));
}
