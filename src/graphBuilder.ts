import type { DependencyGraph, GraphEdge, GraphNode, ToolProfile } from "./types.ts";

/**
 * Assembles a validated, deduplicated, deterministically ordered DependencyGraph.
 */
export function buildDependencyGraph(
  profiles: ToolProfile[],
  candidateEdges: GraphEdge[],
): DependencyGraph {
  const nodeMap = new Map<string, GraphNode>();

  for (const profile of profiles) {
    if (!nodeMap.has(profile.slug)) {
      nodeMap.set(profile.slug, {
        id: profile.slug,
        service: profile.service,
      });
    }
  }

  const seenEdges = new Set<string>();
  const validatedEdges: GraphEdge[] = [];

  for (const edge of candidateEdges) {
    if (!edge.from || !edge.to || !edge.label) continue;
    if (edge.from === edge.to) continue;
    if (!nodeMap.has(edge.from) || !nodeMap.has(edge.to)) continue;

    const dedupeKey = `${edge.from}\0${edge.to}\0${edge.label}`;
    if (seenEdges.has(dedupeKey)) continue;
    seenEdges.add(dedupeKey);

    validatedEdges.push({
      from: edge.from,
      to: edge.to,
      label: edge.label,
    });
  }

  const nodes = [...nodeMap.values()].sort((a, b) => a.id.localeCompare(b.id));
  const edges = validatedEdges.sort(
    (a, b) =>
      a.from.localeCompare(b.from) ||
      a.to.localeCompare(b.to) ||
      a.label.localeCompare(b.label),
  );

  return { nodes, edges };
}
