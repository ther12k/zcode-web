import { describe, expect, it } from "vitest";
import { computeTelemetry, filterRows, median, percentile, sortRows } from "../telemetryStats";
import type { TranscriptTurn } from "../../api/client";

const turn = (tokens: number, durationMs: number, extra: Partial<TranscriptTurn> = {}): TranscriptTurn => ({
  role: "assistant", text: "", tokens, durationMs, ...extra,
});

describe("telemetryStats (ZWUI-100)", () => {
  it("median and nearest-rank p95", () => {
    expect(median([1, 3, 2])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(3); // (2+3)/2 rounded
    expect(median([])).toBe(0);
    expect(percentile([10, 20, 30, 40], 95)).toBe(40);
    expect(percentile(Array.from({ length: 20 }, (_, i) => i + 1), 95)).toBe(19);
    expect(percentile([], 95)).toBe(0);
  });

  it("aggregates measured turns only, with share and cumulative share", () => {
    const s = computeTelemetry([
      turn(100, 1000),
      turn(300, 3000, { error: "boom" }),
      { role: "user", text: "hi" }, // unmeasured — excluded
      turn(600, 2000, { incomplete: true }),
    ]);
    expect(s.rows).toHaveLength(3);
    expect(s.loadedTotal).toBe(1000);
    expect(s.medianTokens).toBe(300);
    expect(s.p95Tokens).toBe(600);
    expect(s.medianDurationMs).toBe(2000);
    expect(s.p95DurationMs).toBe(3000);
    expect(s.richest?.index).toBe(3);
    expect(s.slowest?.index).toBe(2);
    expect(s.failedCount).toBe(1);
    expect(s.incompleteCount).toBe(1);
    expect(s.rows[0].share).toBeCloseTo(0.1);
    expect(s.rows[1].cumulativeShare).toBeCloseTo(0.4);
    expect(s.rows[2].cumulativeShare).toBeCloseTo(1);
    expect(s.rows[0].speed).toBe(100);
  });

  it("empty session is all zeros, no NaN", () => {
    const s = computeTelemetry([]);
    expect(s.loadedTotal).toBe(0);
    expect(s.medianTokens).toBe(0);
    expect(s.richest).toBeNull();
    expect(s.slowest).toBeNull();
  });

  it("filter failed/top and sort keep stable index", () => {
    const s = computeTelemetry([
      turn(50, 500), turn(900, 9000, { error: "x" }), turn(200, 100), turn(10, 50, { incomplete: true }),
    ]);
    expect(filterRows(s.rows, "failed").map((r) => r.index)).toEqual([2, 4]);
    expect(filterRows(s.rows, "top")[0].index).toBe(2);
    expect(sortRows(s.rows, "tokens", -1).map((r) => r.index)).toEqual([2, 3, 1, 4]);
    expect(sortRows(s.rows, "durationMs", 1).map((r) => r.index)).toEqual([4, 3, 1, 2]);
    expect(sortRows(s.rows, "index", -1).map((r) => r.index)).toEqual([4, 3, 2, 1]);
  });
});
