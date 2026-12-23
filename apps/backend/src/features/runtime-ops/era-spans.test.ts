import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@chengchenccc/message";
import {
  agentSpanId,
  agentTrigger,
  contentVersion,
  createSkillResolver,
  eraConformance,
  extractSkillCalls,
  inputNamesSkill,
  projectRunSpans,
  projectWorkflowSpans,
  skillDirHash,
  skillInputCause,
  skillSpanRecords,
  skillTrigger,
  workflowNodeSpanId,
  workflowSpanId,
  workflowTrigger,
} from "./era-spans.js";

describe("ERA trigger derivation", () => {
  test("agentTrigger maps authorization and workflowNode deterministically", () => {
    expect(agentTrigger({ authorization: "user", workflowNode: false })).toBe("user");
    expect(agentTrigger({ authorization: "dispatch:pa", workflowNode: false })).toBe("model");
    expect(agentTrigger({ authorization: "cron:nightly", workflowNode: false })).toBe("rule");
    expect(agentTrigger({ authorization: "ambient:watch", workflowNode: false })).toBe("rule");
    expect(agentTrigger({ authorization: "result:worker", workflowNode: false })).toBe("rule");
    expect(agentTrigger({ authorization: "eval:ev-1", workflowNode: false })).toBe("rule");
    expect(agentTrigger({ authorization: "system", workflowNode: false })).toBe("system");
    expect(agentTrigger({ authorization: null, workflowNode: false })).toBe("system");
    // Workflow node overrides any authorization basis.
    expect(agentTrigger({ authorization: "user", workflowNode: true })).toBe("rule");
  });

  test("skillInputCause treats eval prompts as simulated user turns", () => {
    expect(skillInputCause({ authorization: "eval:ev-9", workflowNode: false })).toBe("user");
    expect(skillInputCause({ authorization: "eval:ev-9", workflowNode: true })).toBe("rule");
    expect(skillInputCause({ authorization: "dispatch:pa", workflowNode: false })).toBe("model");
  });

  test("workflowTrigger maps triggered_by sources", () => {
    expect(workflowTrigger("manual")).toBe("user");
    expect(workflowTrigger("replay:ex-1")).toBe("user");
    expect(workflowTrigger("agent:default")).toBe("model");
    expect(workflowTrigger("cron:0 4 * * *")).toBe("rule");
    expect(workflowTrigger("webhook")).toBe("rule");
    expect(workflowTrigger("eval:ev-2")).toBe("rule");
    expect(workflowTrigger(null)).toBe("system");
  });

  test("inputNamesSkill matches slash commands, hyphen/underscore variants, and CJK neighbors", () => {
    expect(inputNamesSkill("请用 /wiki_manage 整理一下", "wiki_manage")).toBeTrue();
    expect(inputNamesSkill("run /skill:wiki-manage now", "wiki_manage")).toBeTrue();
    expect(inputNamesSkill("请按wiki_manage流程执行", "wiki_manage")).toBeTrue();
    expect(inputNamesSkill("unrelated super_wiki_manage_extra text", "wiki_manage")).toBeFalse();
    expect(inputNamesSkill("帮我看看日志", "wiki_manage")).toBeFalse();
  });

  test("skillTrigger attributes named skills to inputCause and unnamed to model", () => {
    expect(
      skillTrigger({
        skillName: "wiki_manage",
        inputText: "用 /wiki_manage 查一下",
        inputCause: "user",
      }),
    ).toBe("user");
    expect(
      skillTrigger({
        skillName: "wiki_manage",
        inputText: "帮我整理知识库",
        inputCause: "user",
      }),
    ).toBe("model");
    expect(
      skillTrigger({
        skillName: "wiki_manage",
        inputText: "Step 1: run wiki_manage",
        inputCause: "rule",
      }),
    ).toBe("rule");
  });
});

describe("ERA skill extraction, directory hashing, and subfile reads", () => {
  let tmpDir: string;
  let builtinDir: string;
  let pluginDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "era-spans-test-"));
    builtinDir = join(tmpDir, "builtin");
    pluginDir = join(tmpDir, "plugin");
    mkdirSync(join(builtinDir, "wiki_manage", "references"), { recursive: true });
    writeFileSync(
      join(builtinDir, "wiki_manage", "SKILL.md"),
      "---\nname: wiki_manage\nversion: 1.2.0\ndescription: Manage wiki\n---\n# Wiki\n",
      "utf8",
    );
    writeFileSync(
      join(builtinDir, "wiki_manage", "references", "lint.md"),
      "# Lint rules v1\n",
      "utf8",
    );
    mkdirSync(join(pluginDir, "pdf_tools"), { recursive: true });
    writeFileSync(
      join(pluginDir, "pdf_tools", "SKILL.md"),
      "---\nname: pdf_tools\ndescription: PDF helper\n---\n# PDF\n",
      "utf8",
    );
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("extractSkillCalls handles oma skill_load, Claude Skill, SKILL.md read, and load errors", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        blocks: [
          { type: "tool_use", id: "c1", name: "skill_load", input: { name: "wiki_manage" } },
          { type: "tool_use", id: "c2", name: "Skill", input: { skill: "ns:pdf_tools" } },
          {
            type: "tool_use",
            id: "c3",
            name: "read",
            input: { path: "/opt/local/custom/SKILL.md" },
          },
        ],
      },
      {
        role: "tool",
        blocks: [
          { type: "tool_result", tool_use_id: "c1", content: "ok" },
          { type: "tool_result", tool_use_id: "c2", content: "not found", is_error: true },
          { type: "tool_result", tool_use_id: "c3", content: "ok" },
        ],
      },
    ];
    expect(extractSkillCalls(messages)).toEqual([
      { callId: "c1", skillName: "wiki_manage", path: "", ok: true },
      { callId: "c2", skillName: "pdf_tools", path: "", ok: false },
      { callId: "c3", skillName: "custom", path: "/opt/local/custom/SKILL.md", ok: true },
    ]);
  });

  test("skillDirHash changes when references/ changes even if SKILL.md is untouched", () => {
    const skillDir = join(builtinDir, "wiki_manage");
    const h1 = skillDirHash(skillDir);
    const resolve1 = createSkillResolver([builtinDir, pluginDir]);
    const id1 = resolve1({ callId: "c1", skillName: "wiki_manage", path: "", ok: true });
    expect(id1.source).toBe("builtin");
    expect(id1.version).toMatch(/^1\.2\.0\+[0-9a-f]{8}$/);

    // Edit references/lint.md without touching SKILL.md or bumping frontmatter version.
    writeFileSync(join(skillDir, "references", "lint.md"), "# Lint rules v2\n", "utf8");
    const h2 = skillDirHash(skillDir);
    const resolve2 = createSkillResolver([builtinDir, pluginDir]);
    const id2 = resolve2({ callId: "c1", skillName: "wiki_manage", path: "", ok: true });

    expect(h1).not.toBe(h2);
    expect(id1.version).not.toBe(id2.version);
    expect(id2.version).toMatch(/^1\.2\.0\+[0-9a-f]{8}$/);

    // Plugin without frontmatter version uses 12-char dir hash.
    const plug = resolve2({ callId: "c2", skillName: "pdf_tools", path: "", ok: true });
    expect(plug.source).toBe("plugin");
    expect(plug.version).toMatch(/^[0-9a-f]{12}$/);
  });

  test("skillSpanRecords captures ok flag and subfiles read under the skill directory", () => {
    const refFile = join(builtinDir, "wiki_manage", "references", "lint.md");
    const messages: Message[] = [
      {
        role: "assistant",
        blocks: [
          { type: "tool_use", id: "c1", name: "skill_load", input: { name: "wiki_manage" } },
          { type: "tool_use", id: "c2", name: "read", input: { path: refFile } },
          { type: "tool_use", id: "c3", name: "skill_load", input: { name: "pdf_tools" } },
        ],
      },
      {
        role: "tool",
        blocks: [
          { type: "tool_result", tool_use_id: "c1", content: "loaded" },
          { type: "tool_result", tool_use_id: "c2", content: "# Lint rules" },
          { type: "tool_result", tool_use_id: "c3", content: "failed", is_error: true },
        ],
      },
    ];
    const records = skillSpanRecords({
      messages,
      skillRoots: [builtinDir, pluginDir],
      inputText: "请帮我检查 wiki",
      inputCause: "user",
    });
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      callId: "c1",
      name: "wiki_manage",
      id: "builtin:wiki_manage",
      source: "builtin",
      trigger: "model",
      ok: true,
      filesRead: ["references/lint.md"],
    });
    expect(records[1]).toMatchObject({
      callId: "c3",
      name: "pdf_tools",
      id: "plugin:pdf_tools",
      source: "plugin",
      trigger: "model",
      ok: false,
    });
    expect(records[1]?.filesRead).toBeUndefined();
  });
});

describe("ERA span projection and conformance", () => {
  test("projectRunSpans nests same-ms tools under skill, preserves unmatched skill_span, and tags eval.run_id", () => {
    const spans = projectRunSpans({
      runId: "r-1",
      parentSpanId: null,
      agentId: "default",
      agentName: "Personal Agent",
      status: "completed",
      authorization: "eval:ev-42",
      workflowNode: false,
      modelId: "deepseek/v4",
      configRevision: 3,
      createdAt: 1000,
      terminalAt: 2000,
      events: [
        {
          type: "span_meta",
          ts: 1001,
          data: {
            "agent.name": "Personal Agent",
            "agent.version": "abc123456789",
            "agent.source": "builtin",
          },
        },
        { type: "llm_turn_started", ts: 1010, data: { turn: 0, ttftMs: 120 } },
        { type: "native_tool_started", ts: 1100, data: { callId: "s1", toolName: "skill_load" } },
        {
          type: "native_tool_completed",
          ts: 1105,
          data: { callId: "s1", toolName: "skill_load", result: { isError: false } },
        },
        // Tool starting at the exact same millisecond as skill load (1100) still nests under s1.
        {
          type: "native_tool_started",
          ts: 1100,
          data: { callId: "t1", toolName: "mcp__wiki_list" },
        },
        {
          type: "native_tool_completed",
          ts: 1200,
          data: { callId: "t1", toolName: "mcp__wiki_list", result: { isError: false } },
        },
        {
          type: "skill_span",
          ts: 1990,
          data: {
            callId: "s1",
            name: "wiki_manage",
            id: "builtin:wiki_manage",
            version: "1.0.0+deadbeef",
            source: "builtin",
            trigger: "user",
            ok: true,
            filesRead: ["references/lint.md"],
          },
        },
        // Unmatched skill_span (e.g. native_tool_started truncated) is preserved via eventTs.
        {
          type: "skill_span",
          ts: 1500,
          data: {
            callId: "s-orphan",
            name: "orphan_skill",
            id: "local:orphan_skill",
            version: "001122334455",
            source: "local",
            trigger: "model",
            ok: false,
          },
        },
      ],
    });

    const agent = spans.find((s) => s.span_id === agentSpanId("r-1"));
    expect(agent).toBeDefined();
    expect(agent!.tags["agent.trigger"]).toBe("rule");
    expect(agent!.tags["eval.run_id"]).toBe("ev-42");
    expect(agent!.tags["agent.version"]).toBe("abc123456789");

    const skill1 = spans.find((s) => s.span_id === "skill:r-1:s1");
    expect(skill1).toBeDefined();
    expect(skill1!.start_ts).toBe(1100);
    expect(skill1!.end_ts).toBe(1500);
    expect(skill1!.tags["skill.load_ms"]).toBe(5);
    expect(skill1!.tags["skill.files_read"]).toBe("references/lint.md");
    expect(skill1!.tags["skill.files_read_count"]).toBe(1);

    const orphan = spans.find((s) => s.span_id === "skill:r-1:s-orphan");
    expect(orphan).toBeDefined();
    expect(orphan!.start_ts).toBe(1500);
    expect(orphan!.status).toBe("error");

    const tool1 = spans.find((s) => s.span_id === "tool:r-1:t1");
    expect(tool1!.parent_span_id).toBe("skill:r-1:s1");
    expect(tool1!.tags["tool.source"]).toBe("mcp");

    const conf = eraConformance(spans);
    expect(conf.requiredMissing).toEqual([]);
    expect(conf.recommendedCoverage).toBe(1);
  });

  test("projectWorkflowSpans tracks version, attempts, cancelled status, and conformance", () => {
    const def = JSON.stringify({
      version: 1,
      id: "wiki-lint",
      meta: { name: "Nightly wiki lint" },
      nodes: [
        { id: "start", type: "start" },
        { id: "lint", type: "agent" },
      ],
    });
    const spans = projectWorkflowSpans({
      executionId: "ex-1",
      workflowId: "wiki-lint",
      definition: def,
      triggeredBy: "cron:0 4 * * *",
      status: "cancelled",
      createdAt: 100,
      terminalAt: 500,
      builtin: true,
      nodes: [
        {
          seq: 1,
          nodeId: "lint",
          runId: "r1",
          status: "superseded",
          createdAt: 110,
          terminalAt: 200,
        },
        { seq: 2, nodeId: "lint", runId: "r2", status: "failed", createdAt: 210, terminalAt: 490 },
      ],
    });

    const wf = spans.find((s) => s.span_id === workflowSpanId("ex-1"));
    expect(wf!.status).toBe("error");
    expect(wf!.tags["workflow.version"]).toBe(contentVersion(def));
    expect(wf!.tags["workflow.source"]).toBe("builtin");
    expect(wf!.tags["workflow.trigger"]).toBe("rule");

    const n1 = spans.find((s) => s.span_id === workflowNodeSpanId("ex-1", 1));
    const n2 = spans.find((s) => s.span_id === workflowNodeSpanId("ex-1", 2));
    expect(n1!.tags["workflow_node.attempt"]).toBe(1);
    expect(n1!.tags["workflow_node.superseded"]).toBeTrue();
    expect(n2!.tags["workflow_node.attempt"]).toBe(2);
    expect(n2!.status).toBe("error");

    const conf = eraConformance(spans);
    expect(conf.requiredMissing).toEqual([]);
    expect(conf.recommendedCoverage).toBe(1);
  });
});
