import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { loadCatalog, resolveRef } from "../src/catalogParser.ts";
import { generate } from "../src/generate.ts";
import { buildDependencyGraph } from "../src/graphBuilder.ts";
import { extractToolProfiles } from "../src/toolExtractor.ts";
import type { DependencyGraph, RawTool } from "../src/types.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

test("loadCatalog throws descriptive errors for missing, empty, or malformed files", () => {
  const tmp = mkdtempSync(join(tmpdir(), "dep-graph-test-"));
  try {
    assert.throws(() => loadCatalog(""), /required/i);
    assert.throws(() => loadCatalog(join(tmp, "missing.json")), /not found/i);

    const badJson = join(tmp, "bad.json");
    writeFileSync(badJson, "{ not valid json", "utf-8");
    assert.throws(() => loadCatalog(badJson), /parse catalog json/i);

    const wrongShape = join(tmp, "wrong.json");
    writeFileSync(wrongShape, JSON.stringify({ hello: "world" }), "utf-8");
    assert.throws(() => loadCatalog(wrongShape), /invalid catalog format/i);

    const emptyArr = join(tmp, "empty.json");
    writeFileSync(emptyArr, "[]", "utf-8");
    assert.throws(() => loadCatalog(emptyArr), /0 tools/i);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolveRef handles cyclic $defs safely without infinite recursion", () => {
  const defs = {
    Node: {
      type: "object",
      properties: {
        id: { type: "string" },
        parent: { $ref: "#/$defs/Node" },
      },
    },
  };
  const res = resolveRef({ $ref: "#/$defs/Node" }, defs, new Set());
  assert.ok(res);
  assert.equal(res.defName, "Node");
  assert.ok(res.resolved.properties?.id);
});

test("buildDependencyGraph deduplicates edges and removes invalid/self-loop references", () => {
  const profiles = extractToolProfiles([
    { slug: "TOOL_A", tags: ["svc1"] },
    { slug: "TOOL_B", tags: ["svc2"] },
  ]);

  const graph = buildDependencyGraph(profiles, [
    { from: "TOOL_A", to: "TOOL_B", label: "item_id" },
    { from: "TOOL_A", to: "TOOL_B", label: "item_id" }, // duplicate
    { from: "TOOL_A", to: "TOOL_A", label: "item_id" }, // self-loop
    { from: "UNKNOWN", to: "TOOL_B", label: "item_id" }, // invalid source
    { from: "TOOL_A", to: "TOOL_B", label: "" }, // empty label
  ]);

  assert.equal(graph.nodes.length, 2);
  assert.deepEqual(graph.edges, [{ from: "TOOL_A", to: "TOOL_B", label: "item_id" }]);
});

test("generalizes to an arbitrary non-GitHub toolkit catalog ({ tools: [...] })", async () => {
  const syntheticCatalog: { tools: RawTool[] } = {
    tools: [
      {
        slug: "JIRA_LIST_PROJECTS",
        name: "List Jira Projects",
        description: "Lists all accessible Jira projects.",
        tags: ["projects", "readOnlyHint"],
        inputParameters: { type: "object", properties: {}, required: [] },
        outputParameters: {
          type: "object",
          properties: {
            data: { $ref: "#/$defs/ListProjectsResponse" },
          },
          $defs: {
            Project: {
              type: "object",
              properties: {
                id: { type: "string" },
                key: { type: "string", description: "Project key, e.g. ENG" },
                name: { type: "string" },
              },
            },
            ListProjectsResponse: {
              type: "object",
              properties: {
                projects: { type: "array", items: { $ref: "#/$defs/Project" } },
              },
            },
          },
        },
      },
      {
        slug: "JIRA_LIST_ISSUES",
        name: "List Jira Issues",
        description: "Lists issues inside a Jira project.",
        tags: ["issues", "readOnlyHint"],
        inputParameters: {
          type: "object",
          properties: {
            project_key: { type: "string", description: "Key of the Jira project" },
          },
          required: ["project_key"],
        },
        outputParameters: {
          type: "object",
          properties: {
            data: {
              type: "object",
              properties: {
                issues: {
                  type: "array",
                  items: {
                    type: "object",
                    title: "Issue",
                    properties: {
                      id: { type: "string" },
                      key: { type: "string", description: "Issue key like ENG-123" },
                    },
                  },
                },
              },
            },
          },
        },
      },
      {
        slug: "JIRA_ADD_COMMENT",
        name: "Add Jira Comment",
        description: "Adds a comment body to an existing Jira issue.",
        tags: ["comments", "createHint"],
        inputParameters: {
          type: "object",
          properties: {
            issue_key: { type: "string", description: "Issue key to comment on" },
            body: { type: "string", description: "Comment text" },
          },
          required: ["issue_key", "body"],
        },
        outputParameters: { type: "object", properties: { id: { type: "string" } } },
      },
      {
        slug: "SLACK_LIST_CHANNELS",
        name: "List Slack Channels",
        description: "Lists channels in the Slack workspace.",
        tags: ["channels", "readOnlyHint"],
        inputParameters: { type: "object", properties: {}, required: [] },
        outputParameters: {
          type: "object",
          properties: {
            channels: {
              type: "array",
              items: {
                type: "object",
                title: "Channel",
                properties: {
                  id: { type: "string" },
                  name: { type: "string" },
                },
              },
            },
          },
        },
      },
      {
        slug: "SLACK_POST_MESSAGE",
        name: "Post Slack Message",
        description: "Sends a message to a Slack channel.",
        tags: ["messages", "createHint"],
        inputParameters: {
          type: "object",
          properties: {
            channel_id: { type: "string" },
            text: { type: "string" },
          },
          required: ["channel_id", "text"],
        },
        outputParameters: { type: "object", properties: { ts: { type: "string" } } },
      },
    ],
  };

  const tmp = mkdtempSync(join(tmpdir(), "dep-graph-synth-"));
  const origEnvUrl = process.env.LITMUS_API_URL;
  const origEnvTok = process.env.LITMUS_ASSESSMENT_TOKEN;
  delete process.env.LITMUS_API_URL;
  delete process.env.LITMUS_ASSESSMENT_TOKEN;

  try {
    const catalogFile = join(tmp, "custom_toolkit.json");
    writeFileSync(catalogFile, JSON.stringify(syntheticCatalog), "utf-8");
    const graph = await generate(loadCatalog(catalogFile));

    assert.equal(graph.nodes.length, 5);
    const hasEdge = (from: string, to: string, label: string) =>
      graph.edges.some((e) => e.from === from && e.to === to && e.label === label);

    assert.ok(hasEdge("JIRA_LIST_PROJECTS", "JIRA_LIST_ISSUES", "project_key"));
    assert.ok(hasEdge("JIRA_LIST_ISSUES", "JIRA_ADD_COMMENT", "issue_key"));
    assert.ok(hasEdge("SLACK_LIST_CHANNELS", "SLACK_POST_MESSAGE", "channel_id"));
    assert.ok(!graph.edges.some((e) => e.label === "body" || e.label === "text"));
  } finally {
    if (origEnvUrl !== undefined) process.env.LITMUS_API_URL = origEnvUrl;
    if (origEnvTok !== undefined) process.env.LITMUS_ASSESSMENT_TOKEN = origEnvTok;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("GitHub catalog CLI execution produces valid graph with expected real-world dependencies", () => {
  const tmp = mkdtempSync(join(tmpdir(), "dep-graph-cli-"));
  try {
    const catalogPath = join(REPO_ROOT, "github_catalog.json");
    const scriptPath = join(REPO_ROOT, "src", "generate.ts");
    const tsxImportUrl = import.meta.resolve("tsx");
    execFileSync("node", ["--import", tsxImportUrl, scriptPath, catalogPath], {
      cwd: tmp,
      stdio: "pipe",
      env: { ...process.env, LITMUS_API_URL: "", LITMUS_ASSESSMENT_TOKEN: "" },
    });

    const graph = JSON.parse(readFileSync(join(tmp, "dependency_graph.json"), "utf-8")) as DependencyGraph;
    assert.equal(graph.nodes.length, 893);
    assert.ok(graph.edges.length > 1000);

    const nodeIds = new Set(graph.nodes.map((n) => n.id));
    const seen = new Set<string>();
    for (const e of graph.edges) {
      assert.ok(nodeIds.has(e.from), `Missing source node: ${e.from}`);
      assert.ok(nodeIds.has(e.to), `Missing target node: ${e.to}`);
      assert.notEqual(e.from, e.to);
      assert.ok(e.label && e.label.trim().length > 0);
      const key = `${e.from}\0${e.to}\0${e.label}`;
      assert.ok(!seen.has(key), `Duplicate edge: ${key}`);
      seen.add(key);
    }

    const hasEdge = (from: string, to: string, label: string) =>
      graph.edges.some((e) => e.from === from && e.to === to && e.label === label);

    // Core benchmark dependencies
    assert.ok(hasEdge("GITHUB_LIST_REPOSITORY_ISSUES", "GITHUB_CREATE_AN_ISSUE_COMMENT", "issue_number"));
    assert.ok(hasEdge("GITHUB_LIST_PULL_REQUESTS", "GITHUB_MERGE_A_PULL_REQUEST", "pull_number"));
    assert.ok(hasEdge("GITHUB_LIST_BRANCHES", "GITHUB_GET_A_BRANCH", "branch"));
    assert.ok(hasEdge("GITHUB_LIST_WORKFLOW_RUNS_FOR_A_REPOSITORY", "GITHUB_CANCEL_WORKFLOW_RUN", "run_id"));
    assert.ok(hasEdge("GITHUB_LIST_ORGANIZATION_WEBHOOKS", "GITHUB_GET_AN_ORGANIZATION_WEBHOOK", "hook_id"));
    assert.ok(hasEdge("GITHUB_LIST_RELEASES", "GITHUB_DELETE_A_RELEASE", "release_id"));

    // Multiple credible producers supported
    const issueProducers = graph.edges.filter(
      (e) => e.to === "GITHUB_CREATE_AN_ISSUE_COMMENT" && e.label === "issue_number",
    );
    assert.ok(issueProducers.length >= 2);

    const pullProducers = graph.edges.filter(
      (e) => e.to === "GITHUB_MERGE_A_PULL_REQUEST" && e.label === "pull_number",
    );
    assert.ok(pullProducers.length >= 2);

    // Anti-false-positive checks: peer consumer is not precursor; create name is user-supplied
    assert.ok(!hasEdge("GITHUB_GET_AN_ISSUE", "GITHUB_CREATE_AN_ISSUE_COMMENT", "issue_number"));
    assert.ok(!graph.edges.some((e) => e.to === "GITHUB_CREATE_A_LABEL" && e.label === "name"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
