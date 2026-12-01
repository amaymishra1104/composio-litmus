import OpenAI from "openai";
import type { CandidateMatch } from "./dependencyMatcher.ts";
import type { InputParam, ToolProfile } from "./types.ts";

interface LlmConfig {
  baseURL: string;
  apiKey: string;
  model: string;
}

function resolveLlmConfig(): LlmConfig | null {
  const apiKey = process.env.LITMUS_ASSESSMENT_TOKEN || process.env.OPENAI_API_KEY;
  const rawBase = process.env.LITMUS_API_URL || process.env.OPENAI_BASE_URL;

  if (!apiKey || !rawBase) {
    return null;
  }

  const trimmed = rawBase.replace(/\/+$/, "");
  const baseURL = trimmed.endsWith("/v1") ? trimmed : `${trimmed}/proxy/openai/v1`;
  const model = process.env.LITMUS_MODEL || "openai/gpt-4o";

  return { baseURL, apiKey, model };
}

interface UnresolvedGroup {
  paramName: string;
  sampleDescription: string;
  consumers: ToolProfile[];
}

/**
 * Uses the OpenAI-compatible Litmus proxy (when credentials are present in env)
 * to resolve semantic dependencies that lack explicit output schema matches
 * (e.g., GraphQL endpoints or opaque schemas), and validates every returned edge
 * strictly against actual catalog slugs and consumer inputs.
 */
export async function refineWithLlm(
  profiles: ToolProfile[],
  deterministicMatches: CandidateMatch[],
  unresolved: Array<{ consumer: ToolProfile; param: InputParam }>,
): Promise<CandidateMatch[]> {
  const config = resolveLlmConfig();
  if (!config || unresolved.length === 0) {
    return [];
  }

  const client = new OpenAI({
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    timeout: 25_000,
    maxRetries: 1,
  });

  const profileBySlug = new Map(profiles.map((p) => [p.slug, p]));

  // Compact catalog of discovery/creation producers so prompts remain small & fast
  const producerCatalog = profiles
    .filter(
      (p) =>
        !p.isDeprecated &&
        !p.isDestructive &&
        (p.actionKind === "list" || p.actionKind === "create" || p.actionKind === "get"),
    )
    .map((p) => `${p.slug}: ${p.description.slice(0, 110).replace(/\s+/g, " ")}`);

  // Group unresolved items by parameter name so we make minimal LLM calls (1 per ~15 params)
  const groupsMap = new Map<string, UnresolvedGroup>();
  for (const { consumer, param } of unresolved) {
    // Skip raw encoded/text/file payloads that must be supplied by the user
    if (/\b(base64|gzip|markdown|raw text|plain text|public ssh key|passphrase)\b/i.test(param.description)) {
      continue;
    }
    let g = groupsMap.get(param.name);
    if (!g) {
      g = {
        paramName: param.name,
        sampleDescription: param.description.slice(0, 140),
        consumers: [],
      };
      groupsMap.set(param.name, g);
    }
    g.consumers.push(consumer);
  }

  const groups = [...groupsMap.values()].filter((g) => g.consumers.length > 0);
  const existingKeys = new Set(deterministicMatches.map((m) => `${m.from}\0${m.to}\0${m.label}`));
  const inferred: CandidateMatch[] = [];

  // Process parameter groups in batches of 12
  const BATCH_SIZE = 12;
  const MAX_GROUPS = 48; // Guard token & latency budget
  const targetGroups = groups.slice(0, MAX_GROUPS);

  for (let i = 0; i < targetGroups.length; i += BATCH_SIZE) {
    const batch = targetGroups.slice(i, i + BATCH_SIZE);

    // Select relevant producer candidates for this batch via lightweight keyword match
    const relevantProducers = selectRelevantProducers(batch, profiles, producerCatalog);
    if (relevantProducers.length === 0) continue;

    const promptPayload = {
      parameters: batch.map((g) => ({
        param: g.paramName,
        description: g.sampleDescription,
        consumers: g.consumers.slice(0, 8).map((c) => ({
          slug: c.slug,
          service: c.service,
          description: c.description.slice(0, 120),
        })),
      })),
      candidate_producers: relevantProducers,
    };

    try {
      const response = await client.chat.completions.create({
        model: config.model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content:
              "You identify API tool producer->consumer dependencies. For each parameter and its consumer tools, select ONLY credible precursor producer tools from `candidate_producers` whose output actually supplies that parameter (not peer consumers that also require it, and not user-authored text inputs). Return JSON: {\"mappings\":[{\"param\":\"...\",\"producers\":[\"SLUG1\"],\"consumers\":[\"SLUG2\"]}]}. Omit parameters that must come directly from the user.",
          },
          {
            role: "user",
            content: JSON.stringify(promptPayload),
          },
        ],
      });

      const content = response.choices[0]?.message?.content;
      if (!content) continue;

      const parsed = JSON.parse(content) as {
        mappings?: Array<{ param?: string; producers?: string[]; consumers?: string[] }>;
      };

      for (const mapping of parsed.mappings ?? []) {
        const paramName = mapping.param;
        if (!paramName) continue;

        const paramTokens = paramName
          .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter((t) => t.length >= 3 && !["id", "ids", "name", "number", "slug", "key", "url", "sha"].includes(t));

        const validProducers = (mapping.producers ?? []).filter((slug) => {
          const p = profileBySlug.get(slug);
          if (!p || p.isDeprecated || p.isDestructive || p.actionKind === "delete" || p.actionKind === "mutate") {
            return false;
          }
          if (p.requiredInputs.some((r) => r.name === paramName)) return false;
          if (paramTokens.length > 0) {
            const hay = `${p.slug} ${p.service} ${p.description}`.toLowerCase();
            if (!paramTokens.some((tok) => hay.includes(tok))) return false;
          }
          return true;
        });

        const groupConsumers = groupsMap.get(paramName)?.consumers ?? [];
        const targetConsumerSlugs =
          mapping.consumers && mapping.consumers.length > 0
            ? mapping.consumers
            : groupConsumers.map((c) => c.slug);

        for (const consumerSlug of targetConsumerSlugs) {
          const consumer = profileBySlug.get(consumerSlug);
          if (!consumer || !consumer.allInputs.has(paramName)) continue;

          for (const producerSlug of validProducers.slice(0, 3)) {
            if (producerSlug === consumerSlug) continue;
            const key = `${producerSlug}\0${consumerSlug}\0${paramName}`;
            if (existingKeys.has(key)) continue;
            existingKeys.add(key);

            inferred.push({
              from: producerSlug,
              to: consumerSlug,
              label: paramName,
              score: 5.0,
              source: "llm",
              reason: `llm-resolved ${paramName}`,
            });
          }
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[llmInference] batch skipped (${msg})`);
    }
  }

  return inferred;
}

function selectRelevantProducers(
  batch: UnresolvedGroup[],
  profiles: ToolProfile[],
  _producerCatalog: string[],
): Array<{ slug: string; action: string; description: string }> {
  const keywords = new Set<string>();
  for (const g of batch) {
    for (const part of g.paramName.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/)) {
      if (part && !["id", "ids", "name", "number", "slug", "key", "url"].includes(part)) {
        keywords.add(part);
      }
    }
  }

  const scored = profiles
    .filter(
      (p) =>
        !p.isDeprecated &&
        !p.isDestructive &&
        (p.actionKind === "list" || p.actionKind === "create" || p.actionKind === "get"),
    )
    .map((p) => {
      const hay = `${p.slug} ${p.service} ${p.description}`.toLowerCase();
      let hits = 0;
      for (const kw of keywords) {
        if (hay.includes(kw)) hits++;
      }
      if (p.actionKind === "list") hits += 0.5;
      if (p.actionKind === "create") hits += 0.3;
      return { profile: p, hits };
    })
    .filter((x) => x.hits >= 1)
    .sort((a, b) => b.hits - a.hits)
    .slice(0, 60);

  return scored.map(({ profile }) => ({
    slug: profile.slug,
    action: profile.actionKind,
    description: profile.description.slice(0, 120),
  }));
}
