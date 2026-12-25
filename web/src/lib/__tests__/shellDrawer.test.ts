import { describe, expect, it } from "vitest";
import {
  clampShellHeight,
  mergeCreatedShell,
  shellHeightFromDrag,
  shouldApplyShellResult,
  storedShellHeight,
} from "../shellDrawer";

describe("shell drawer height", () => {
  it("clamps to 160..75vh", () => {
    expect(clampShellHeight(100, 800)).toBe(160);
    expect(clampShellHeight(400, 800)).toBe(400);
    expect(clampShellHeight(900, 800)).toBe(600);
    expect(clampShellHeight(Number.NaN, 800)).toBe(300);
  });

  it("dragging up grows, dragging down shrinks, both clamped", () => {
    // start 300px at y=500; pointer up to 400 => +100
    expect(shellHeightFromDrag(500, 300, 400, 800)).toBe(400);
    expect(shellHeightFromDrag(500, 300, 650, 800)).toBe(160);
    expect(shellHeightFromDrag(500, 300, 0, 800)).toBe(600);
  });

  it("restores a stored height clamped to the current viewport", () => {
    expect(storedShellHeight("420", 800)).toBe(420);
    expect(storedShellHeight("900", 800)).toBe(600);
    expect(storedShellHeight(null, 800)).toBe(300);
    expect(storedShellHeight("junk", 800)).toBe(300);
    expect(storedShellHeight("0", 800)).toBe(300);
    // default also clamped on short viewports
    expect(storedShellHeight(null, 320)).toBe(240);
    expect(storedShellHeight("junk", 320)).toBe(240);
  });
});

describe("mergeCreatedShell", () => {
  it("keeps concurrent creations, dedupes, never mixes projects", () => {
    const a1 = { id: "a1" }, a2 = { id: "a2" };
    expect(mergeCreatedShell([a1], "/a", "/a", a2)).toEqual([a1, a2]);
    expect(mergeCreatedShell([a1, a2], "/a", "/a", a2)).toEqual([a1, a2]);
    expect(mergeCreatedShell([{ id: "b1" }], "/b", "/a", a2)).toEqual([a2]);
    expect(mergeCreatedShell([], null, "/a", a2)).toEqual([a2]);
  });
});

describe("stale project guard", () => {
  it("applies only same-cwd, same-generation results", () => {
    expect(shouldApplyShellResult("/a", "/a", 2, 2)).toBe(true);
    // project switched while load in flight
    expect(shouldApplyShellResult("/a", "/b", 2, 3)).toBe(false);
    // same project reopened: older load must not overwrite newer state
    expect(shouldApplyShellResult("/a", "/a", 1, 2)).toBe(false);
  });
});
