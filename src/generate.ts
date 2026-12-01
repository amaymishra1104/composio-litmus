/**
 * Generator entrypoint. Read a toolkit catalog, infer its dependencies, write a graph.
 *
 * Usage:
 *   node --import tsx src/generate.ts path/to/catalog.json
 */
import { writeFileSync } from "fs";
import { resolve } from "path";
import { loadCatalog } from "./catalogParser.ts";
import { matchDependencies, toGraphEdges } from "./dependencyMatcher.ts";
import { buildDependencyGraph } from "./graphBuilder.ts";
import { refineWithLlm } from "./llmInference.ts";
import { extractToolProfiles } from "./toolExtractor.ts";
import type { DependencyGraph, RawTool } from "./types.ts";

const CATALOG_PATH = process.argv.length > 2 ? process.argv[process.argv.length - 1] : undefined;
const OUT_PATH = resolve(process.cwd(), "dependency_graph.json");

export async function generate(rawTools: RawTool[]): Promise<DependencyGraph> {
  const profiles = extractToolProfiles(rawTools);
  const { edges: deterministicMatches, unresolved } = matchDependencies(profiles);
  const llmMatches = await refineWithLlm(profiles, deterministicMatches, unresolved);
  const allEdges = toGraphEdges([...deterministicMatches, ...llmMatches]);
  return buildDependencyGraph(profiles, allEdges);
}

async function main(): Promise<void> {
  if (!CATALOG_PATH) {
    throw new Error("Pass the toolkit catalog path as the final CLI argument.");
  }

  const rawTools = loadCatalog(CATALOG_PATH);
  const graph = await generate(rawTools);

  writeFileSync(OUT_PATH, JSON.stringify(graph, null, 2), "utf-8");
  console.error(
    `wrote ${graph.nodes.length} nodes, ${graph.edges.length} edges to ${OUT_PATH}`,
  );
}

// Execute CLI only when invoked as entrypoint (so tests can import `generate` cleanly)
const isEntrypoint =
  process.argv[1] && resolve(process.argv[1]).toLowerCase() === resolve(import.meta.filename).toLowerCase();

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
