export type JsonSchema = Record<string, any>;

export interface RawTool {
  slug?: string;
  name?: string;
  description?: string;
  inputParameters?: JsonSchema;
  outputParameters?: JsonSchema;
  tags?: string[];
  toolkit?: {
    slug?: string;
    name?: string;
  };
  isDeprecated?: boolean;
  function?: {
    name?: string;
    description?: string;
    parameters?: JsonSchema;
  };
  [key: string]: unknown;
}

export type ActionKind = "list" | "get" | "create" | "mutate" | "delete" | "other";

export interface InputParam {
  name: string;
  tokens: string[];
  required: boolean;
  type: string;
  description: string;
  isLookupCandidate: boolean;
}

export interface OutputField {
  /** Normalized entity name where the field lives (e.g., "Issue", "PullRequest", "Branch") */
  entity: string;
  entityTokens: string[];
  /** Exact property name in the schema (e.g., "number", "id", "sha", "login") */
  field: string;
  fieldTokens: string[];
  /** Dot path from data root (e.g., "issues[].number", "head.ref") */
  path: string;
  type: string;
  description: string;
  depth: number;
  isArrayElement: boolean;
}

export interface ToolProfile {
  slug: string;
  name: string;
  description: string;
  service: string;
  tags: string[];
  actionKind: ActionKind;
  isDeprecated: boolean;
  isReadOnly: boolean;
  isDestructive: boolean;
  requiredInputs: InputParam[];
  optionalInputs: InputParam[];
  allInputs: Map<string, InputParam>;
  outputFields: OutputField[];
  /** Primary entity names suggested by response wrapper / tool slug / output arrays */
  primaryEntities: string[];
}

export interface GraphNode {
  id: string;
  service: string;
}

export interface GraphEdge {
  from: string;
  to: string;
  label: string;
}

export interface DependencyGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}
