// ZWUI-106 desktop-parity helpers — pure, data-only summaries. Every value
// here derives from real session-store / git data; nothing is fabricated.
import type { TodoItem } from "../api/client";

export type TodoSummary = { done: number; total: number; inProgress: number; label: string };

export function todoSummary(todos: TodoItem[] | null | undefined): TodoSummary | null {
  if (!todos || todos.length === 0) return null;
  const done = todos.filter((t) => t.status === "completed").length;
  const inProgress = todos.filter((t) => t.status === "in_progress").length;
  const state = done === todos.length ? "Completed" : inProgress > 0 ? "In progress" : "Pending";
  return { done, total: todos.length, inProgress, label: `${state} ${done}/${todos.length}` };
}

export type ChangedSummary = { files: number; insertions: number | null; deletions: number | null; label: string };

export function changedSummary(
  entries: { status: string; path: string }[] | null | undefined,
  stats?: { insertions: number; deletions: number } | null,
): ChangedSummary | null {
  if (!entries || entries.length === 0) return null;
  const files = entries.length;
  const base = `${files} file${files === 1 ? "" : "s"} changed`;
  if (!stats) return { files, insertions: null, deletions: null, label: base };
  return {
    files,
    insertions: stats.insertions,
    deletions: stats.deletions,
    label: `${base} +${stats.insertions}${stats.deletions ? ` −${stats.deletions}` : ""}`,
  };
}

export type ActiveAgentsSummary = { running: number; total: number; label: string };

export function activeAgentsSummary(
  agents: { status: string }[] | null | undefined,
): ActiveAgentsSummary | null {
  if (!agents || agents.length === 0) return null;
  const running = agents.filter((a) => a.status === "running" || a.status === "in_progress").length;
  if (running === 0) return null;
  return { running, total: agents.length, label: `${running} active agent${running === 1 ? "" : "s"}` };
}

/** Sidebar date bucket for a session row (desktop Today/Yesterday grouping). */
export function dayBucket(updatedAt: number, now: number): "Today" | "Yesterday" | "Earlier" {
  const startOfDay = (t: number) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const today = startOfDay(now);
  if (updatedAt >= today) return "Today";
  if (updatedAt >= today - 86_400_000) return "Yesterday";
  return "Earlier";
}

export function groupByDay<T extends { updatedAt: number }>(
  rows: T[],
  now: number,
): { bucket: "Today" | "Yesterday" | "Earlier"; rows: T[] }[] {
  const order = ["Today", "Yesterday", "Earlier"] as const;
  return order
    .map((bucket) => ({ bucket, rows: rows.filter((r) => dayBucket(r.updatedAt, now) === bucket) }))
    .filter((g) => g.rows.length > 0);
}
