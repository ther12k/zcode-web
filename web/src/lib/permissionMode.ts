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
