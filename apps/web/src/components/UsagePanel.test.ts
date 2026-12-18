import { describe, expect, test } from "bun:test";
import {
  cacheHitRatePct,
  cacheHitToneClass,
  fmtCacheHitPct,
  fmtTokens,
  fmtTokPerSec,
  steadyCacheHitRatePct,
  totalUsageTokens,
} from "./UsagePanel";

describe("UsagePanel usage and cache metrics", () => {
  test("totalUsageTokens sums uncached input, cache read, cache write, and output", () => {
    expect(
      totalUsageTokens({
        runs: 10,
        inputTokens: 24_592_097,
        cacheReadTokens: 33_075_200,
        cacheWriteTokens: 100_000,
        outputTokens: 392_951,
        costUsd: 12.34,
      }),
    ).toBe(58_160_248);
  });

  test("cacheHitRatePct computes cacheRead / (input + cacheRead + cacheWrite)", () => {
    expect(
      cacheHitRatePct({
        runs: 1,
        inputTokens: 20,
        cacheReadTokens: 80,
        cacheWriteTokens: 0,
        outputTokens: 10,
        costUsd: 0,
      }),
    ).toBeCloseTo(80, 5);
    expect(
      cacheHitRatePct({
        runs: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      }),
    ).toBeNull();
  });

  test("steadyCacheHitRatePct excludes the first run and returns null on empty denominators", () => {
    // Multi-run conversation: cold first run excluded -> warm 90%.
    expect(
      steadyCacheHitRatePct({
        runs: 3,
        inputTokens: 1150,
        cacheReadTokens: 1850,
        cacheWriteTokens: 0,
        outputTokens: 30,
        costUsd: 0,
        steadyRuns: 2,
        steadyInputTokens: 200,
        steadyCacheReadTokens: 1800,
        steadyCacheWriteTokens: 0,
      }),
    ).toBeCloseTo(90, 5);

    // Single-run conversation: nothing left after removing the cold start.
    expect(
      steadyCacheHitRatePct({
        runs: 1,
        inputTokens: 20,
        cacheReadTokens: 80,
        cacheWriteTokens: 0,
        outputTokens: 10,
        costUsd: 0,
        steadyRuns: 0,
        steadyInputTokens: 0,
        steadyCacheReadTokens: 0,
        steadyCacheWriteTokens: 0,
      }),
    ).toBeNull();

    // First run had no usage: steady sums equal the rest, same formula.
    expect(
      steadyCacheHitRatePct({
        runs: 2,
        inputTokens: 100,
        cacheReadTokens: 900,
        cacheWriteTokens: 0,
        outputTokens: 10,
        costUsd: 0,
        steadyRuns: 1,
        steadyInputTokens: 100,
        steadyCacheReadTokens: 900,
        steadyCacheWriteTokens: 0,
      }),
    ).toBeCloseTo(90, 5);

    // Missing steady fields (e.g. legacy payloads) are null, never NaN.
    expect(
      steadyCacheHitRatePct({
        runs: 2,
        inputTokens: 100,
        cacheReadTokens: 900,
        cacheWriteTokens: 0,
        outputTokens: 10,
        costUsd: 0,
      }),
    ).toBeNull();
  });

  test("fmtCacheHitPct renders one decimal and an em dash for null/NaN", () => {
    expect(fmtCacheHitPct(78.312)).toBe("78.3%");
    expect(fmtCacheHitPct(0)).toBe("0.0%");
    expect(fmtCacheHitPct(null)).toBe("—");
    expect(fmtCacheHitPct(Number.NaN)).toBe("—");
  });

  test("cacheHitToneClass maps thresholds to ok / warn / err", () => {
    expect(cacheHitToneClass(null)).toBe("text-(--mute)");
    expect(cacheHitToneClass(85)).toBe("text-(--ok)");
    expect(cacheHitToneClass(62)).toBe("text-amber-400");
    expect(cacheHitToneClass(35)).toBe("text-(--err)");
  });

  test("fmtTokens formats M, k, and small integers", () => {
    expect(fmtTokens(58_160_248)).toBe("58.16M");
    expect(fmtTokens(12_500)).toBe("12.5k");
    expect(fmtTokens(420)).toBe("420");
  });

  test("fmtTokPerSec formats output generation speed cleanly", () => {
    expect(fmtTokPerSec(null)).toBeNull();
    expect(fmtTokPerSec(0)).toBeNull();
    expect(fmtTokPerSec(42.8)).toBe("42.8 tok/s");
    expect(fmtTokPerSec(136.8)).toBe("137 tok/s");
  });
});
