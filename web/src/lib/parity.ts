// ZWUI-106 desktop-parity helpers — pure, data-only summaries. Every value
// here derives from real session-store / git data; nothing is fabricated.
import type { SubagentInfo, TodoItem } from "../api/client";

export type TodoSummary = { done: number; total: number; inProgress: number; label: string };

/** Todo snapshot bound to the session it was loaded for (Dot R1 P2): a
 *  snapshot is only visible while that session is active, so switching
 *  sessions (or a delayed/failed load, or no session) can never show the
 *  previous session's todos. */
export type TodoSnapshot = { sessionId: string; todos: TodoItem[] };

export function bindTodoSnapshot(
  activeSessionId: string | null | undefined,
  detailSessionId: string | null | undefined,
  todos: TodoItem[] | null | undefined,
): TodoSnapshot | null {
  if (!activeSessionId || !detailSessionId || activeSessionId !== detailSessionId) return null;
  return { sessionId: detailSessionId, todos: todos ?? [] };
}

export function visibleTodos(
  snapshot: TodoSnapshot | null | undefined,
  activeSessionId: string | null | undefined,
): TodoItem[] {
  if (!snapshot || !activeSessionId || snapshot.sessionId !== activeSessionId) return [];
  return snapshot.todos;
}

/** Expanded-todo state is likewise per-session: open only for its session. */
export function todosExpandedFor(openFor: string | null, activeSessionId: string | null | undefined): boolean {
  return !!activeSessionId && openFor === activeSessionId;
}

/** Poll sequencing guard (Dot R1 P3): begin() returns null while a poll
 *  is in flight (no overlap); a completion only applies if it is still
 *  the latest sequence, so reversed-order responses cannot overwrite. */
export class LatestPoll {
  private seq = 0;
  private inFlight = 0;
  begin(): number | null {
    if (this.inFlight !== 0) return null;
    this.seq += 1;
    this.inFlight = this.seq;
    return this.seq;
  }
  /** Force a new sequence (e.g. cwd changed): older completions go stale. */
  supersede(): void {
    this.seq += 1;
    this.inFlight = 0;
  }
  isCurrent(seq: number): boolean {
    return seq === this.seq;
  }
  finish(seq: number): void {
    if (this.inFlight === seq) this.inFlight = 0;
  }
}

/** Git-status poll bound (Dot R2 P3): a hung fetch must not wedge
 *  LatestPoll in-flight forever — abort after this long (under the 15s
 *  poll interval) so the next tick can begin and recover. */
export const GIT_POLL_TIMEOUT_MS = 10_000;

/** Run `run` under one AbortController bounded by `timeoutMs` (total,
 *  from start) and by `externalSignal` (effect cleanup / session
 *  switch). Timer and listener are released only once `run` settles,
 *  so whatever `run` still awaits stays abortable until it finishes. */
async function withBoundedSignal<T>(
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal?.aborted) controller.abort(externalSignal.reason);
  else externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

/** fetch with a bounded lifetime: rejects via AbortController once
 *  `timeoutMs` elapses, or immediately when `externalSignal` aborts.
 *  NOTE: the bound ends when the Response (headers) arrives — body
 *  consumption after that is NOT covered. Use fetchBoundedJson when
 *  the body must stay inside the deadline. */
export async function fetchBounded(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<Response> {
  return withBoundedSignal(timeoutMs, externalSignal, (signal) =>
    fetchFn(url, { ...init, signal }));
}

/** fetch + JSON body consumption under ONE bound (Dot PR66 P3): the
 *  deadline and the parent abort stay live through `res.json()`, so a
 *  response whose headers arrive promptly but whose body then stalls
 *  still aborts at `timeoutMs` (total, not per-phase) instead of
 *  wedging the caller — e.g. LatestPoll in-flight — forever. Timer
 *  and listener are released on every settle path (success, HTTP
 *  error, parse error, abort), so a completed request is never
 *  aborted late. Throws Error(status) on a non-OK response. */
export async function fetchBoundedJson<T>(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<T> {
  return withBoundedSignal(timeoutMs, externalSignal, async (signal) => {
    const res = await fetchFn(url, { ...init, signal });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new Error(String(res.status));
    }
    return (await res.json()) as T;
  });
}

/** Git capability discovery: ask /api/git/capability instead of
 *  polling /api/git/status into a 403 on deployments where
 *  ZCODE_ENABLE_GIT is off. Answers are cached per token for a BOUNDED
 *  TTL (Dot PR70 P2): a config rollout/restart with an existing tab
 *  and the same token is picked up within GIT_CAPABILITY_TTL_MS (+ consumer cadence) in
 *  both directions (enabled->disabled and disabled->enabled), and a
 *  status 403 invalidates the cache and re-probes once immediately
 *  (handleGitStatusForbidden) so the poll never logs repeated 403s.
 *  A transient failure is "unknown", shared by concurrent callers and
 *  retried after a short bounded window — never latched disabled.
 *  404 (pre-capability server) reads disabled: this assumes the web
 *  bundle and server are deployed as a paired version; a legacy
 *  server with git enabled but no capability endpoint would read
 *  disabled until upgraded (documented paired-version assumption). */
export type GitCapability = "enabled" | "disabled" | "unknown";
export const GIT_CAPABILITY_TTL_MS = 60_000;
export const GIT_CAPABILITY_UNKNOWN_RETRY_MS = 5_000;
const gitCapabilityCache = new Map<string, { probe: Promise<GitCapability>; expiresAt: number }>();
export function gitEnabled(fetchFn: typeof fetch, token: string, now: number = Date.now()): Promise<GitCapability> {
  const cached = gitCapabilityCache.get(token);
  if (cached && now < cached.expiresAt) return cached.probe;
  let entry!: { probe: Promise<GitCapability>; expiresAt: number };
  entry = {
    expiresAt: Number.POSITIVE_INFINITY, // in-flight: share one probe
    probe: (async (): Promise<GitCapability> => {
      try {
        const j = await fetchBoundedJson<{ enabled?: boolean }>(
          fetchFn, "/api/git/capability",
          { headers: { authorization: `Bearer ${token}` } },
          GIT_POLL_TIMEOUT_MS,
        );
        entry.expiresAt = Date.now() + GIT_CAPABILITY_TTL_MS;
        return j.enabled === true ? "enabled" : "disabled";
      } catch (e) {
        // 404 = pre-capability server (paired-version assumption above)
        if (e instanceof Error && e.message === "404") {
          entry.expiresAt = Date.now() + GIT_CAPABILITY_TTL_MS;
          return "disabled";
        }
        // transient: NOT disabled — bounded shared retry window
        entry.expiresAt = Date.now() + GIT_CAPABILITY_UNKNOWN_RETRY_MS;
        return "unknown";
      }
    })(),
  };
  gitCapabilityCache.set(token, entry);
  return entry.probe;
}
/** Drop the cached answer (e.g. status just returned 403 after a
 *  rollout): the next gitEnabled call re-probes immediately. */
/** Ms until the cached answer for token expires (0 if none/expired).
 *  Consumers schedule re-probe by THIS, not a fresh full TTL, so UI
 *  recovery after a rollout is bounded by one TTL from the probe plus the consumer's own poll cadence (ChatPanel 15s; App schedules at expiry) —
 *  late consumption of a cached disabled answer cannot stack delays. */
export function gitCapabilityRetryDelayMs(token: string, now: number = Date.now()): number {
  const cached = gitCapabilityCache.get(token);
  if (!cached || !Number.isFinite(cached.expiresAt)) return 0;
  return Math.max(0, cached.expiresAt - now);
}
export function invalidateGitCapability(token: string): void {
  gitCapabilityCache.delete(token);
}
/** Status 403 after a cached "enabled": invalidate and re-probe ONCE.
 *  Returns the fresh capability; callers latch off (bounded by TTL)
 *  when it reads disabled instead of polling into repeated 403s. */
export async function handleGitStatusForbidden(fetchFn: typeof fetch, token: string): Promise<GitCapability> {
  invalidateGitCapability(token);
  return gitEnabled(fetchFn, token);
}
/** Branch/remote bound to the {cwd, token} scope that produced them
 *  (Dot PR70 R2 P2): a scope switch can never surface the previous
 *  repo's branch or bare-issue binding, however loads interleave. */
export type GitRemote = { host: string; owner: string; repo: string };
export type ScopedGitBranch = { cwd: string; token: string; branch: string | null; remote: GitRemote | null };
export function scopedGitBranch(state: ScopedGitBranch | null, cwd: string, token: string): { branch: string | null; remote: GitRemote | null } {
  if (!state || state.cwd !== cwd || state.token !== token) return { branch: null, remote: null };
  return { branch: state.branch, remote: state.remote };
}
/** Test-only: drop cached capability answers. */
export function resetGitCapabilityCache(): void {
  gitCapabilityCache.clear();
}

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
  // calendar yesterday, not today-24h: DST days are 23h/25h long
  const y = new Date(today); y.setDate(y.getDate() - 1);
  if (updatedAt >= y.getTime()) return "Yesterday";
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

/** Detail rows for a clicked subagent chip — real store fields only;
 *  missing fields are omitted, never invented. */
export function subagentDetailRows(a: SubagentInfo, now: number): { label: string; value: string }[] {
  const rows: { label: string; value: string }[] = [];
  const dur = (ms: number) => {
    const sec = Math.max(0, Math.round(ms / 1000));
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60);
    return m < 60 ? `${m}m ${sec % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
  };
  rows.push({ label: "Status", value: a.phase ? `${a.status} · ${a.phase}` : a.status });
  if (a.agentType) rows.push({ label: "Agent", value: a.agentType });
  if (a.model) rows.push({ label: "Model", value: a.model });
  if (a.title && a.title !== a.label) rows.push({ label: "Task", value: a.title });
  if (a.createdAt && (a.status === "running" || a.status === "in_progress")) rows.push({ label: "Running for", value: dur(now - a.createdAt) });
  if (a.workedMs) rows.push({ label: "Worked", value: dur(a.workedMs) });
  if (a.lastTool) rows.push({ label: "Latest tool", value: a.lastToolStatus ? `${a.lastTool} (${a.lastToolStatus})` : a.lastTool });
  if (a.updatedAt) rows.push({ label: "Updated", value: `${dur(now - a.updatedAt)} ago` });
  return rows;
}
