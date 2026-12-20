import { describe, expect, it } from "vitest";
import { activeAgentsSummary, changedSummary, dayBucket, groupByDay, todoSummary } from "../parity";

describe("ZWUI-106 parity summaries", () => {
  it("todo chip label mirrors desktop In progress x/y", () => {
    expect(todoSummary([
      { content: "a", status: "completed", priority: "high" },
      { content: "b", status: "in_progress", priority: "high" },
      { content: "c", status: "pending", priority: "low" },
      { content: "d", status: "pending", priority: "low" },
    ])?.label).toBe("In progress 1/4");
    expect(todoSummary([])).toBeNull();
    expect(todoSummary(null)).toBeNull();
  });

  it("changed-files chip includes real +/- only when stats exist", () => {
    expect(changedSummary([{ status: " M", path: "a.ts" }], { insertions: 176, deletions: 0 })?.label)
      .toBe("1 file changed +176");
    expect(changedSummary([{ status: " M", path: "a.ts" }, { status: "??", path: "b.ts" }])?.label)
      .toBe("2 files changed");
    expect(changedSummary([])).toBeNull();
  });

  it("active agents chip only while agents run", () => {
    expect(activeAgentsSummary([{ status: "running" }, { status: "completed" }])?.label).toBe("1 active agent");
    expect(activeAgentsSummary([{ status: "completed" }])).toBeNull();
  });

  it("sidebar day buckets use local midnight", () => {
    const now = new Date("2026-12-20T15:00:00").getTime();
    expect(dayBucket(new Date("2026-12-20T00:01:00").getTime(), now)).toBe("Today");
    expect(dayBucket(new Date("2026-12-19T23:59:00").getTime(), now)).toBe("Yesterday");
    expect(dayBucket(new Date("2026-12-18T12:00:00").getTime(), now)).toBe("Earlier");
    const groups = groupByDay([
      { updatedAt: now }, { updatedAt: now - 90_000_000 }, { updatedAt: now - 200_000_000 },
    ], now);
    expect(groups.map((g) => g.bucket)).toEqual(["Today", "Yesterday", "Earlier"]);
  });
});
