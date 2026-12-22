import { describe, expect, it } from "vitest";
import { fileBreadcrumbs, projectFilePath } from "../fileTree";

describe("project file paths", () => {
  it("joins server entry names without changing or pre-encoding them", () => {
    expect(projectFilePath("/work/my project///", ["src #1", "100% 日本語.ts"])).toBe("/work/my project/src #1/100% 日本語.ts");
    expect(projectFilePath("/work/my project/", [])).toBe("/work/my project");
  });

  it("keeps filesystem-root paths absolute", () => {
    expect(projectFilePath("/", [])).toBe("/");
    expect(projectFilePath("/", ["src"])).toBe("/src");
    expect(fileBreadcrumbs("/", [])).toEqual([{ label: "/", depth: 0 }]);
  });

  it("labels the project root and gives repeated directory names distinct depths", () => {
    expect(fileBreadcrumbs("/work/project/", ["src", "src"])).toEqual([
      { label: "project", depth: 0 }, { label: "src", depth: 1 }, { label: "src", depth: 2 },
    ]);
  });
});
