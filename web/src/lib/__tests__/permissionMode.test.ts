import { describe, expect, it } from "vitest";
import { defaultPermissionMode, sessionPermissionMode } from "../permissionMode";

const session = { id: "sess_test", title: "test", directory: "/w", createdAt: 1, updatedAt: 2 };
const lastModel = { providerId: "fake", modelId: "test", mode: "edit" };
const modes = ["build", "plan", "edit", "yolo"];

describe("permission picker", () => {
  it("uses the advertised canonical mode in readback priority order", () => {
    expect(sessionPermissionMode({ ...session, permissionMode: "full-access", mode: "build", lastModel }, modes)).toBe("yolo");
    expect(sessionPermissionMode({ ...session, mode: "build", lastModel }, modes)).toBe("build");
    expect(sessionPermissionMode({ ...session, mode: null, lastModel }, modes)).toBe("edit");
    expect(sessionPermissionMode({ ...session, permissionMode: "ask" }, modes)).toBe("build");
  });

  it("does not select a mode the server did not advertise", () => {
    const detail = { ...session, permissionMode: "full-access", mode: "yolo" };
    expect(sessionPermissionMode(detail, ["plan", "build"])).toBeNull();
  });

  it("does not carry the Full access preference into a new or unknown chat", () => {
    expect(defaultPermissionMode("yolo", modes)).toBe("plan");
    expect(defaultPermissionMode("yolo", ["yolo", "build"])).toBe("build");
    expect(defaultPermissionMode("yolo", ["yolo"])).toBe("plan");
    expect(defaultPermissionMode("build", modes)).toBe("build");
  });
});
