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

import { buildFeed, filterFeed } from "../telemetryStats";

describe("telemetry feed (ZWUI-102)", () => {
  const turns: TranscriptTurn[] = [
    { id: "u1", role: "user", text: "fix the  bug\nplease", createdAt: 1000 },
    {
      id: "a1", role: "assistant", text: "done", reasoning: "thinking", tokens: 500, durationMs: 2000, createdAt: 3000,
      tools: [{ name: "Bash", status: "completed", detail: "npm test ok" }, { name: "Read", status: "failed", detail: "nope" }],
    },
    { id: "a2", role: "assistant", text: "", tokens: 10, error: "provider boom" },
  ];
  it("builds sent/received/tool entries in order with recorded fields only", () => {
    const feed = buildFeed(turns);
    expect(feed.map((e) => e.kind)).toEqual(["sent", "received", "tool", "tool", "received"]);
    expect(feed[0].preview).toBe("fix the bug please");
    expect(feed[0].tokens).toBeNull(); // no invented split for the prompt
    expect(feed[1].speed).toBe(250);
    expect(feed[1].toolCount).toBe(2);
    expect(feed[1].reasoningChars).toBe(8);
    expect(feed[2].toolName).toBe("Bash");
    expect(feed[3].failed).toBe(true);
    expect(feed[4].status).toBe("failed");
  });
  it("filters by kind/errors and searches text", () => {
    const feed = buildFeed(turns);
    expect(filterFeed(feed, "sent", "")).toHaveLength(1);
    expect(filterFeed(feed, "tool", "")).toHaveLength(2);
    expect(filterFeed(feed, "errors", "").map((e) => e.turnIndex)).toEqual([2, 3]);
    expect(filterFeed(feed, "all", "NPM TEST")).toHaveLength(1);
    expect(filterFeed(feed, "all", "zzz")).toHaveLength(0);
  });
});
