import { describe, expect, it } from "vitest";
import { choosePermission, confirmPermissionChoice, defaultPermissionMode, permissionSyncAllowed, promotePermissionChoice, sessionPermissionMode, syncPermissionChoice, permissionSyncDecision } from "../permissionMode";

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

  it("keeps Full access through draft-to-session promotion", () => {
    let choices = choosePermission({}, "new:3", "yolo");
    choices = promotePermissionChoice(choices, "new:3", "sess_created");
    expect(choices).toEqual({ sess_created: { mode: "yolo", dirty: true } });
    // a load whose DB record does not carry the mode yet must not drop it
    expect(syncPermissionChoice(choices, "sess_created", null)).toEqual(choices);
    expect(syncPermissionChoice(choices, "sess_created", "build")).toEqual(choices);
    // stored record confirming the choice clears dirty
    expect(syncPermissionChoice(choices, "sess_created", "yolo"))
      .toEqual({ sess_created: { mode: "yolo", dirty: false } });
  });

  it("isolates choices per session and never promotes a default", () => {
    let choices = choosePermission({}, "sess_a", "yolo");
    choices = syncPermissionChoice(choices, "sess_b", "build");
    expect(choices.sess_a).toEqual({ mode: "yolo", dirty: true });
    expect(choices.sess_b).toEqual({ mode: "build", dirty: false });
    // non-dirty draft choice does not leak into the created session
    const synced = syncPermissionChoice({}, "new:4", "plan");
    expect(promotePermissionChoice(synced, "new:4", "sess_c")).toEqual(synced);
    // absent stored mode clears a non-dirty choice back to default
    expect(syncPermissionChoice(choices, "sess_b", null).sess_b).toBeUndefined();
    // dirty target choice wins over a promoted draft choice
    const both = { "new:5": { mode: "yolo", dirty: true }, sess_d: { mode: "edit", dirty: true } };
    expect(promotePermissionChoice(both, "new:5", "sess_d")).toEqual(both);
  });

  it("confirmed send clears dirty so a later external switch wins on reload", () => {
    let choices = choosePermission({}, "sess_a", "yolo", 1);
    choices = confirmPermissionChoice(choices, "sess_a", "yolo", 1);
    expect(choices.sess_a).toEqual({ mode: "yolo", dirty: false, rev: 1 });
    // external client switched to Ask; reload sync now applies build
    expect(syncPermissionChoice(choices, "sess_a", "build").sess_a)
      .toEqual({ mode: "build", dirty: false });
    // a newer local selection of a different mode is not confirmed away
    const newer = choosePermission(choices, "sess_a", "edit");
    expect(confirmPermissionChoice(newer, "sess_a", "yolo")).toEqual(newer);
  });

  it("stale session GET arriving after send success cannot restore Full access", () => {
    // session persisted yolo; user selects Build (change 1) and sends;
    // reopen load starts at change 1 and captures stale stored yolo;
    // send succeeds, confirming Build and invalidating in-flight loads (change 2)
    let choices = choosePermission({}, "sess_a", "build", 1);
    const changeAtLoad = 1;
    choices = confirmPermissionChoice(choices, "sess_a", "build", 1);
    const currentChange = 2;
    if (permissionSyncAllowed(changeAtLoad, currentChange)) {
      choices = syncPermissionChoice(choices, "sess_a", "yolo");
    }
    expect(choices.sess_a).toEqual({ mode: "build", dirty: false, rev: 1 });
    // a load started after the confirm syncs normally (external switch wins)
    expect(permissionSyncAllowed(2, 2)).toBe(true);
  });

  it("offscreen success confirmed on return lets external Ask win", () => {
    // A: choose Full, submit, switch to B before A succeeds; A succeeds
    // offscreen; external client switches A to Ask; return to A: confirm
    // (by request identity, before load) clears dirty, load captures the
    // post-confirm sequence, stored Ask syncs
    let choices = choosePermission({}, "sess_a", "yolo", 1);
    choices = confirmPermissionChoice(choices, "sess_a", "yolo", 1);
    const confirmSeqAtLoad = 1; // load issued after confirm effect
    expect(permissionSyncAllowed(1, 1, confirmSeqAtLoad, 1)).toBe(true);
    choices = syncPermissionChoice(choices, "sess_a", "build");
    expect(choices.sess_a).toEqual({ mode: "build", dirty: false });
    // but a load issued before the confirm (stale stored yolo) is blocked
    expect(permissionSyncAllowed(1, 1, 0, 1)).toBe(false);
  });

  it("delayed success during load retries fresh read instead of discarding Ask", () => {
    // load issued (change1/confirm0) reading fresh external Ask; delayed
    // Full-access success confirms during flight (confirm1): retry, then
    // the fresh read syncs Ask over the confirmed Full choice
    expect(permissionSyncDecision(1, 1, 0, 1, 0)).toBe("retry");
    expect(permissionSyncDecision(1, 1, 1, 1, 1)).toBe("sync");
    let choices = confirmPermissionChoice(choosePermission({}, "sess_a", "yolo", 1), "sess_a", "yolo", 1);
    choices = syncPermissionChoice(choices, "sess_a", "build");
    expect(choices.sess_a).toEqual({ mode: "build", dirty: false });
    // user selection during flight aborts; retries are bounded
    expect(permissionSyncDecision(1, 2, 0, 1, 0)).toBe("abort");
    expect(permissionSyncDecision(1, 1, 0, 4, 3)).toBe("abort");
  });

  it("unavailable current mode never falls back to historical Full access", () => {
    const detail = { ...session, permissionMode: "build", mode: "build", lastModel: { ...lastModel, mode: "yolo" } };
    expect(sessionPermissionMode(detail, ["plan", "yolo"])).toBeNull();
    expect(sessionPermissionMode({ ...session, mode: null, lastModel: { ...lastModel, mode: "yolo" } }, modes)).toBe("yolo");
  });

  it("older success cannot confirm a newer same-mode selection", () => {
    // submit Full at rev1; external Ask; user reselects Full at rev2;
    // delayed rev1 success arrives: dirty rev2 choice must survive, and a
    // load syncing stored Ask must not replace it
    let choices = choosePermission({}, "sess_a", "yolo", 1);
    choices = choosePermission(choices, "sess_a", "yolo", 2);
    choices = confirmPermissionChoice(choices, "sess_a", "yolo", 1);
    expect(choices.sess_a).toEqual({ mode: "yolo", dirty: true, rev: 2 });
    expect(syncPermissionChoice(choices, "sess_a", "build")).toEqual(choices);
    // the rev2 submission's own success does confirm it
    expect(confirmPermissionChoice(choices, "sess_a", "yolo", 2).sess_a.dirty).toBe(false);
  });

  it("submission from a clean choice cannot confirm a newer dirty choice", () => {
    // clean Build send (no recorded revision); external Full; user reselects
    // Build dirty rev2; delayed clean-send success must not clear it
    let choices = choosePermission({}, "sess_a", "build", 2);
    choices = confirmPermissionChoice(choices, "sess_a", "build", undefined);
    expect(choices.sess_a).toEqual({ mode: "build", dirty: true, rev: 2 });
    expect(syncPermissionChoice(choices, "sess_a", "yolo")).toEqual(choices);
  });

  it("reload cannot clear newer choice while older different-mode send pending", () => {
    // persisted Build; submit Full (pending, delayed); select Build rev2;
    // switch away/back: GET stored Build must not clear dirty while the
    // Full submission is pending; after it succeeds (rev mismatch, no
    // confirm) revisit stored Full still cannot replace dirty Build
    let choices = choosePermission({}, "sess_a", "build", 2);
    choices = syncPermissionChoice(choices, "sess_a", "build", "yolo");
    expect(choices.sess_a).toEqual({ mode: "build", dirty: true, rev: 2 });
    choices = confirmPermissionChoice(choices, "sess_a", "yolo", 1);
    expect(syncPermissionChoice(choices, "sess_a", "yolo")).toEqual(choices);
    // no pending submission: stored match confirms as before
    expect(syncPermissionChoice(choices, "sess_a", "build", null).sess_a.dirty).toBe(false);
  });
});
