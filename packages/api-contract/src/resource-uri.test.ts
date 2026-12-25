import { describe, expect, test } from "bun:test";
import {
  extractResourceUris,
  formatResourceUri,
  parseResourceUri,
  resourceWebHref,
  unwrapResourceId,
} from "./resource-uri.js";

describe("resource-uri", () => {
  test("parses and formats all 7 canonical schemes", () => {
    const cases = [
      {
        uri: "artifacts://runs/r1/report.md",
        ref: { kind: "artifact", folder: "runs/r1", filename: "report.md" },
        href: null,
      },
      {
        uri: "artifacts://runs/r1/report.md#L10-L25",
        ref: {
          kind: "artifact",
          folder: "runs/r1",
          filename: "report.md",
          lines: { start: 10, end: 25 },
        },
        href: null,
      },
      {
        uri: "requirement://req-42",
        ref: { kind: "requirement", requirementId: "req-42" },
        href: "/requirements/req-42",
      },
      {
        uri: "workflow://artifact-gc",
        ref: { kind: "workflow", workflowId: "artifact-gc" },
        href: "/workflows/artifact-gc",
      },
      {
        uri: "workflow://artifact-gc/runs/exec-9",
        ref: { kind: "workflow", workflowId: "artifact-gc", executionId: "exec-9" },
        href: "/workflows/artifact-gc/executions/exec-9",
      },
      {
        uri: "wiki://decisions/auth.md#oauth",
        ref: { kind: "wiki", path: "decisions/auth.md", heading: "oauth" },
        href: "/wiki?path=decisions%2Fauth.md",
      },
      {
        uri: "project://proj-1",
        ref: { kind: "project", projectId: "proj-1" },
        href: "/team/projects/proj-1",
      },
      {
        uri: "project://proj-1/tree/feat/login",
        ref: { kind: "project", projectId: "proj-1", branch: "feat/login" },
        href: "/team/projects/proj-1",
      },
      {
        uri: "chat://conv-1#seq=12-18",
        ref: { kind: "chat", conversationId: "conv-1", seq: { start: 12, end: 18 } },
        href: "/chat/conv-1?at=12",
      },
      {
        uri: "agent://default",
        ref: { kind: "agent", agentId: "default" },
        href: "/team/default",
      },
      {
        uri: "skill://core-pack/code-review",
        ref: { kind: "skill", packId: "core-pack", skillName: "code-review" },
        href: "/team/skills",
      },
    ] as const;

    for (const c of cases) {
      const parsed = parseResourceUri(c.uri);
      expect(parsed).toEqual(c.ref);
      expect(formatResourceUri(parsed!)).toBe(c.uri);
      expect(resourceWebHref(parsed!)).toBe(c.href);
    }
  });

  test("ADR 0089 D1: parses, formats, and elides optional @<hubId>/ prefixes across all 8 schemes", () => {
    const cases = [
      {
        uri: "artifacts://@hub-east/runs/r1/report.md#L1-L5",
        bare: "artifacts://runs/r1/report.md#L1-L5",
        ref: {
          kind: "artifact",
          hubId: "hub-east",
          folder: "runs/r1",
          filename: "report.md",
          lines: { start: 1, end: 5 },
        },
      },
      {
        uri: "requirement://@hub-east/req-42",
        bare: "requirement://req-42",
        ref: { kind: "requirement", hubId: "hub-east", requirementId: "req-42" },
      },
      {
        uri: "workflow://@hub-east/artifact-gc/runs/exec-9",
        bare: "workflow://artifact-gc/runs/exec-9",
        ref: {
          kind: "workflow",
          hubId: "hub-east",
          workflowId: "artifact-gc",
          executionId: "exec-9",
        },
      },
      {
        uri: "wiki://@hub-east/decisions/auth.md#oauth",
        bare: "wiki://decisions/auth.md#oauth",
        ref: { kind: "wiki", hubId: "hub-east", path: "decisions/auth.md", heading: "oauth" },
      },
      {
        uri: "project://@hub-east/proj-1/tree/main",
        bare: "project://proj-1/tree/main",
        ref: { kind: "project", hubId: "hub-east", projectId: "proj-1", branch: "main" },
      },
      {
        uri: "chat://@hub-east/conv-1#seq=12-18",
        bare: "chat://conv-1#seq=12-18",
        ref: {
          kind: "chat",
          hubId: "hub-east",
          conversationId: "conv-1",
          seq: { start: 12, end: 18 },
        },
      },
      {
        uri: "agent://@hub-east/default",
        bare: "agent://default",
        ref: { kind: "agent", hubId: "hub-east", agentId: "default" },
      },
      {
        uri: "skill://@hub-east/core-pack/code-review",
        bare: "skill://core-pack/code-review",
        ref: {
          kind: "skill",
          hubId: "hub-east",
          packId: "core-pack",
          skillName: "code-review",
        },
      },
    ] as const;

    for (const c of cases) {
      const parsed = parseResourceUri(c.uri);
      expect(parsed).toEqual(c.ref);
      expect(formatResourceUri(parsed!)).toBe(c.uri);
      expect(formatResourceUri(parsed!, { localHubId: "hub-east" })).toBe(c.bare);
      expect(formatResourceUri(parsed!, { localHubId: "hub-west" })).toBe(c.uri);
      // Cross-hub refs cannot resolve to a local web route.
      expect(resourceWebHref(parsed!)).toBeNull();
    }
  });

  test("accepts input aliases and normalizes to canonical URIs", () => {
    expect(formatResourceUri(parseResourceUri("req://r-1")!)).toBe("requirement://r-1");
    expect(formatResourceUri(parseResourceUri("wf://nightly")!)).toBe("workflow://nightly");
    expect(formatResourceUri(parseResourceUri("artifact://box/a.png")!)).toBe(
      "artifacts://box/a.png",
    );
    expect(formatResourceUri(parseResourceUri("conversation://c1#42")!)).toBe("chat://c1#seq=42");
    expect(formatResourceUri(parseResourceUri("conversation:c1:10-20")!)).toBe(
      "chat://c1#seq=10-20",
    );
  });

  test("rejects traversal, empty segments, wildcards, and unknown schemes", () => {
    const bad = [
      "https://example.com",
      "artifacts://only-folder",
      "artifacts://../secret/a.txt",
      "artifacts://folder/*",
      "wiki://../../etc/passwd",
      "wiki:///abs/path.md",
      "workflow://wf-1/invalid/x",
      "requirement://req/with/slash",
      "chat://c1#seq=20-10",
      "chat://c1#seq=0",
      "artifacts://a/b.txt#L5-L2",
      "project://p1?foo=bar",
      "project://@/p1",
      "project://@hub",
      "project://@hub/",
      "project://@@hub/p1",
      "project://@h1/@h2/p1",
      "project://@../p1",
      "requirement://@only-hub",
      "skill://only-pack",
      "skill://pack/skill/extra",
      "skill://pack/skill#frag",
    ];
    for (const uri of bad) {
      expect(parseResourceUri(uri)).toBeNull();
    }
  });

  test("extractResourceUris handles CJK, @hubId prefixes, skill://, and ASCII punctuation boundaries", () => {
    const text =
      "请结合 requirement://req-1、workflow://@hub-a/artifact-gc/runs/e1 和 wiki://decisions/auth.md。另见 (artifacts://@hub-b/box/pic.png)、skill://core/audit 与 chat://c9#seq=3.";
    const hits = extractResourceUris(text);
    expect(hits.map((h) => h.canonical)).toEqual([
      "requirement://req-1",
      "workflow://@hub-a/artifact-gc/runs/e1",
      "wiki://decisions/auth.md",
      "artifacts://@hub-b/box/pic.png",
      "skill://core/audit",
      "chat://c9#seq=3",
    ]);
  });

  test("unwrapResourceId unwraps matching scheme and leaves bare IDs intact", () => {
    expect(unwrapResourceId("requirement", "requirement://req-9")).toBe("req-9");
    expect(unwrapResourceId("requirement", "requirement://@hub-a/req-9")).toBe("req-9");
    expect(unwrapResourceId("requirement", "req://req-9")).toBe("req-9");
    expect(unwrapResourceId("requirement", "req-9")).toBe("req-9");
    expect(unwrapResourceId("workflow", "workflow://lint/runs/e1")).toBe("lint");
    expect(unwrapResourceId("wiki", "wiki://decisions/auth.md#s1")).toBe("decisions/auth.md");
    expect(unwrapResourceId("project", "project://p1/tree/main")).toBe("p1");
    expect(unwrapResourceId("artifact", "artifacts://a/b.png#L1")).toBe("artifacts://a/b.png");
    expect(unwrapResourceId("artifact", "artifacts://@hub-a/a/b.png#L1")).toBe(
      "artifacts://@hub-a/a/b.png",
    );
    expect(unwrapResourceId("skill", "skill://core/review")).toBe("core/review");
  });
});
