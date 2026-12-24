import type { SessionInfo } from "../api/client";

export function sessionPermissionMode(session: SessionInfo, modes: readonly string[]) {
  for (const value of [session.permissionMode, session.mode, session.lastModel?.mode]) {
    const mode = value === "full-access" || value === "allow-all" ? "yolo" : value === "ask" ? "build" : value;
    if (mode && modes.includes(mode)) return mode;
  }
  return null;
}

// Full access is a session choice, not a default inherited by other chats.
export function defaultPermissionMode(preferred: string, modes: readonly string[]) {
  if (preferred !== "yolo" && modes.includes(preferred)) return preferred;
  return modes.includes("plan") ? "plan" : modes.find((m) => m !== "yolo") ?? "plan";
}

// A choice the user made in this panel, keyed by draft key (new:<nonce>)
// or session id. `dirty` = explicit user choice not yet confirmed by the
// persisted session record; it must survive draft->session promotion and
// must not be overwritten by a load whose stored mode is older/absent.
export interface PermissionChoice { mode: string; dirty: boolean }
export type PermissionChoices = Record<string, PermissionChoice>;

export function choosePermission(choices: PermissionChoices, key: string, mode: string): PermissionChoices {
  return { ...choices, [key]: { mode, dirty: true } };
}

// Draft promoted to a real session: carry the explicit choice over so
// Full access selected before the first send is still selected after.
// A dirty choice already made for the target session wins; a non-dirty
// draft (default) never leaks into the session.
export function promotePermissionChoice(choices: PermissionChoices, fromKey: string, toKey: string): PermissionChoices {
  const draft = choices[fromKey];
  if (!draft?.dirty || fromKey === toKey || choices[toKey]?.dirty) return choices;
  const next = { ...choices, [toKey]: draft };
  delete next[fromKey];
  return next;
}

// Session load sync: stored mode confirms a dirty choice (clear dirty),
// but a differing/absent stored mode never overwrites an explicit choice
// (promotion race: DB record may not carry the mode yet). Without a dirty
// choice the stored mode is authoritative, absent stored clears to default.
export function syncPermissionChoice(choices: PermissionChoices, sessionId: string, storedMode: string | null): PermissionChoices {
  const current = choices[sessionId];
  if (current?.dirty) {
    return storedMode === current.mode
      ? { ...choices, [sessionId]: { mode: current.mode, dirty: false } }
      : choices;
  }
  if (!storedMode) {
    if (!current) return choices;
    const next = { ...choices };
    delete next[sessionId];
    return next;
  }
  return { ...choices, [sessionId]: { mode: storedMode, dirty: false } };
}

// A successful send in the chosen mode proves the session record now
// carries it, so the choice stops being dirty: a later external switch
// (another client) followed by a reload must win over our stale pick.
// A newer local selection of a different mode stays dirty.
export function confirmPermissionChoice(choices: PermissionChoices, key: string, mode: string): PermissionChoices {
  const current = choices[key];
  if (!current?.dirty || current.mode !== mode) return choices;
  return { ...choices, [key]: { mode, dirty: false } };
}

// A session load may only sync the picker if no permission-relevant event
// (user selection, or a send confirming a mode) happened while it was in
// flight. Otherwise its stored mode may predate that event — e.g. a GET
// that captured yolo before a Build send switched the session, arriving
// after success cleared the Build choice's dirty flag, would silently
// restore Full access.
export function permissionSyncAllowed(
  changeAtLoad: number, currentChange: number,
  confirmAtLoad = 0, currentConfirm = 0,
): boolean {
  return changeAtLoad === currentChange && confirmAtLoad === currentConfirm;
}

// What a session load whose counters moved in flight should do: sync when
// nothing moved; abort when the user selected a mode meanwhile (their dirty
// choice wins); retry with a fresh read when only a send confirmation
// landed — the in-flight stored mode may be stale (pre-switch) or fresh
// (external switch after the turn ended), and discarding it without a
// re-read could leave Full access selected over a fresh Ask record.
export function permissionSyncDecision(
  changeAtLoad: number, currentChange: number,
  confirmAtLoad: number, currentConfirm: number,
  attempt: number,
): "sync" | "retry" | "abort" {
  if (permissionSyncAllowed(changeAtLoad, currentChange, confirmAtLoad, currentConfirm)) return "sync";
  if (changeAtLoad !== currentChange || attempt >= 3) return "abort";
  return "retry";
}
