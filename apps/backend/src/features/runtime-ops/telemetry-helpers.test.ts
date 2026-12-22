import { describe, expect, test } from "bun:test";
import type { Message } from "@chengchenccc/message";
import { extractSkillsFromMessages } from "./telemetry-helpers.js";

function assistantCalls(...calls: Array<{ name: string; input: unknown }>): Message[] {
  return [
    {
      role: "assistant",
      blocks: calls.map((c, i) => ({
        type: "tool_use",
        id: `tc-${i}`,
        name: c.name,
        input: c.input,
      })),
    } as unknown as Message,
  ];
}

describe("extractSkillsFromMessages", () => {
  test("oma skill_load by name is a skill activation (was invisible before)", () => {
    const skills = extractSkillsFromMessages(
      assistantCalls({ name: "skill_load", input: { name: "wiki_manage" } }),
    );
    expect(skills).toEqual([{ skillName: "wiki_manage", path: "" }]);
  });

  test("MCP-prefixed skill_load still counts", () => {
    const skills = extractSkillsFromMessages(
      assistantCalls({ name: "oma__skill_load", input: { name: "team_dispatch" } }),
    );
    expect(skills.map((s) => s.skillName)).toEqual(["team_dispatch"]);
  });

  test("Claude Code Skill tool, including plugin namespace and legacy command field", () => {
    const skills = extractSkillsFromMessages(
      assistantCalls(
        { name: "Skill", input: { skill: "superpowers:brainstorming" } },
        { name: "Skill", input: { command: "/pdf" } },
      ),
    );
    expect(skills.map((s) => s.skillName)).toEqual(["brainstorming", "pdf"]);
  });

  test("reading a SKILL.md path still counts, and its path wins over a name-only load", () => {
    const skills = extractSkillsFromMessages(
      assistantCalls(
        { name: "skill_load", input: { name: "refactor" } },
        { name: "read", input: { path: "/skills/refactor/SKILL.md" } },
      ),
    );
    expect(skills).toEqual([{ skillName: "refactor", path: "/skills/refactor/SKILL.md" }]);
  });

  test("unrelated tools and malformed inputs are ignored", () => {
    const skills = extractSkillsFromMessages(
      assistantCalls(
        { name: "skill_load", input: {} },
        { name: "skill_load", input: { name: "  " } },
        { name: "Skill", input: { skill: 42 } },
        { name: "read", input: { path: "/repo/README.md" } },
        { name: "bash", input: "skill_load wiki" },
      ),
    );
    expect(skills).toEqual([]);
  });
});
