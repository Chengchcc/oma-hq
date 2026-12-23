import { describe, expect, test } from "bun:test";
import type { EvalRunRow } from "@/lib/api";
import {
  extractAgentProposalKnobs,
  extractAutoTuneGateEvidence,
  proposalGateLabel,
  selectProposalGateRuns,
} from "./eval-gate";

function makeRun(overrides: Partial<EvalRunRow>): EvalRunRow {
  return {
    evalRunId: "run-1",
    suiteId: "suite-1",
    suiteCommit: "abc",
    label: null,
    targetKind: "agent",
    targetRef: "pa",
    modelRef: "gpt-5",
    promptOverride: null,
    reasoningEffort: null,
    skillMode: null,
    trials: 1,
    concurrency: 2,
    maxTotalCostUsd: null,
    status: "completed",
    summary: {
      totalCases: 4,
      totalTrials: 4,
      passedTrials: 4,
      passRate: 1,
      passAtK: 1,
      passPowK: 1,
      avgScore: 1,
      totalCostUsd: 0.01,
      totalInputTokens: 100,
      totalOutputTokens: 50,
      totalCacheReadTokens: 0,
      cacheHitRate: 0,
      p50DurationMs: 1000,
      p95DurationMs: 1500,
    },
    error: null,
    createdAt: 1000,
    terminalAt: 2000,
    ...overrides,
  };
}

describe("proposal eval gate helpers", () => {
  test("extractAgentProposalKnobs reads flat and nested runtime_config fields", () => {
    expect(
      extractAgentProposalKnobs({
        model: "anthropic/claude-sonnet-4-6",
        reasoningEffort: "high",
        soul: "# Patched soul",
      }),
    ).toEqual({
      modelOverride: "anthropic/claude-sonnet-4-6",
      reasoningEffort: "high",
      promptOverride: "# Patched soul",
    });

    expect(
      extractAgentProposalKnobs({
        runtime_config: { model: "openai/gpt-5", reasoning_effort: "low" },
        soul: "   ",
      }),
    ).toEqual({
      modelOverride: "openai/gpt-5",
      reasoningEffort: "low",
    });
  });

  test("extractAutoTuneGateEvidence distinguishes rewind forks from full-suite Auto-Tune", () => {
    expect(
      extractAutoTuneGateEvidence({
        _autoTune: { source: "rewind_fork", summary: "Rewind fork knobs" },
      }),
    ).toEqual({
      source: "rewind_fork",
      evalRunId: undefined,
      candidatePassRate: undefined,
      baselinePassRate: undefined,
    });

    expect(
      extractAutoTuneGateEvidence({
        _autoTune: { evalRunId: "ev-9", baselinePassRate: 0.5, candidatePassRate: 1 },
      }),
    ).toEqual({
      source: undefined,
      evalRunId: "ev-9",
      baselinePassRate: 0.5,
      candidatePassRate: 1,
    });
  });

  test("selectProposalGateRuns matches proposal-gate label and detects regression vs baseline", () => {
    const baseline = makeRun({
      evalRunId: "base-1",
      label: "agent-regression",
      createdAt: 1000,
      summary: { ...makeRun({}).summary!, passedTrials: 4, totalTrials: 5, passRate: 0.8 },
    });
    const regressedGate = makeRun({
      evalRunId: "gate-1",
      label: proposalGateLabel("prop-42"),
      createdAt: 2000,
      summary: { ...makeRun({}).summary!, passedTrials: 3, totalTrials: 5, passRate: 0.6 },
    });

    const summary = selectProposalGateRuns([baseline, regressedGate], "prop-42");
    expect(summary.gateRun?.evalRunId).toBe("gate-1");
    expect(summary.baselineRun?.evalRunId).toBe("base-1");
    expect(summary.deltaPassRate).toBeCloseTo(-0.2, 5);
    expect(summary.regressed).toBe(true);
  });

  test("selectProposalGateRuns marks improvement or tie as non-regressed", () => {
    const baseline = makeRun({
      evalRunId: "base-1",
      createdAt: 1000,
      summary: { ...makeRun({}).summary!, passedTrials: 3, totalTrials: 5, passRate: 0.6 },
    });
    const improvedGate = makeRun({
      evalRunId: "gate-2",
      label: proposalGateLabel("prop-7"),
      createdAt: 3000,
      summary: { ...makeRun({}).summary!, passedTrials: 5, totalTrials: 5, passRate: 1 },
    });

    const summary = selectProposalGateRuns([baseline, improvedGate], "prop-7");
    expect(summary.deltaPassRate).toBeCloseTo(0.4, 5);
    expect(summary.regressed).toBe(false);
  });
});
