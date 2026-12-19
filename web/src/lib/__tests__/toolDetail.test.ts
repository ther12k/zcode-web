import { describe, expect, it } from "vitest";
import { friendlyToolRows, parseToolDetail, toolDetailSummary } from "../toolDetail";

describe("tool detail friendly view", () => {
  it("summarizes a Skill call without JSON syntax", () => {
    const detail = JSON.stringify({
      skill: "github:pr",
      args: "Review the current UAT PR heads",
    });
    expect(toolDetailSummary(detail)).toBe("github:pr — Review the current UAT PR heads");
  });

  it("turns JSON fields into readable rows", () => {
    const parsed = parseToolDetail('{"skill":"github:pr","args":"Review #1288","dryRun":true}');
    expect(friendlyToolRows(parsed)).toEqual([
      { label: "Skill", value: "github:pr", depth: 0 },
      { label: "Arguments", value: "Review #1288", depth: 0 },
      { label: "Dry run", value: "Yes", depth: 0 },
    ]);
  });

  it("recovers readable fields from truncated history JSON", () => {
    const detail = '{"skill":"github:pr","args":"Review the current UAT PR heads and old CI state for #1288/#1302. Prepare a precise non-force update of #1288 to the li';
    expect(toolDetailSummary(detail)).toContain("github:pr — Review the current UAT PR heads");
    expect(friendlyToolRows(parseToolDetail(detail))).toEqual([
      { label: "Skill", value: "github:pr", depth: 0 },
      { label: "Arguments", value: "Review the current UAT PR heads and old CI state for #1288/#1302. Prepare a precise non-force update of #1288 to the li", depth: 0 },
    ]);
  });

  it("includes raw output in friendly rows", () => {
    const parsed = parseToolDetail('{"command":"ls","output":"a.txt\\nb.txt","stderr":"warn"}');
    expect(friendlyToolRows(parsed)).toContainEqual({ label: "Output", value: "a.txt\nb.txt", depth: 0 });
    expect(friendlyToolRows(parsed)).toContainEqual({ label: "Error output", value: "warn", depth: 0 });
  });

  it("caps unbounded friendly rows", () => {
    const big = { items: Array.from({ length: 500 }, (_, i) => ({ n: i })) };
    const rows = friendlyToolRows(big);
    expect(rows.length).toBeLessThanOrEqual(201);
    expect(rows[rows.length - 1].value).toContain("Truncated");
  });

  it("keeps plain command text as the summary", () => {
    expect(toolDetailSummary("set -eu\ncommand -v gh")).toBe("set -eu");
    expect(parseToolDetail("set -eu")).toBeNull();
  });
});
