// Pure token-telemetry statistics (ZWUI-100). Measured data only: every
// figure derives from loaded turns' recorded tokens/durations — no pricing,
// no prompt/completion splits, nothing invented.
import type { TranscriptTurn } from "../api/client";

export type TelemetryRow = {
  turn: TranscriptTurn;
  /** 1-based position among measured turns, stable across sort/filter */
  index: number;
  tokens: number;
  durationMs: number;
  speed: number | null;
  /** share of loaded-turn token total, 0..1 */
  share: number;
  /** cumulative share up to and including this turn, 0..1 (loaded order) */
  cumulativeShare: number;
  failed: boolean;
  incomplete: boolean;
};

export type TelemetryStats = {
  rows: TelemetryRow[];
  loadedTotal: number;
  totalTimeMs: number;
  avgTurn: number;
  speed: number;
  medianTokens: number;
  p95Tokens: number;
  medianDurationMs: number;
  p95DurationMs: number;
  slowest: TelemetryRow | null;
  richest: TelemetryRow | null;
  failedCount: number;
  incompleteCount: number;
  maxTokens: number;
};

/** Nearest-rank percentile of an ascending-sorted copy; 0 for empty. */
export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1];
}

export function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

export function computeTelemetry(turns: TranscriptTurn[]): TelemetryStats {
  const measured = turns.filter((t) => (t.tokens || 0) > 0 || t.durationMs);
  const loadedTotal = measured.reduce((a, t) => a + (t.tokens || 0), 0);
  const totalTimeMs = measured.reduce((a, t) => a + (t.durationMs || 0), 0);
  let cumulative = 0;
  const rows: TelemetryRow[] = measured.map((turn, i) => {
    const tokens = turn.tokens || 0;
    const durationMs = turn.durationMs || 0;
    cumulative += tokens;
    return {
      turn,
      index: i + 1,
      tokens,
      durationMs,
      speed: tokens && durationMs ? Math.round(tokens / (durationMs / 1000)) : null,
      share: loadedTotal ? tokens / loadedTotal : 0,
      cumulativeShare: loadedTotal ? cumulative / loadedTotal : 0,
      failed: Boolean(turn.error),
      incomplete: Boolean(turn.incomplete),
    };
  });
  const tokenValues = rows.filter((r) => r.tokens > 0).map((r) => r.tokens);
  const durationValues = rows.filter((r) => r.durationMs > 0).map((r) => r.durationMs);
  const richest = rows.reduce<TelemetryRow | null>((acc, r) => (r.tokens > 0 && (!acc || r.tokens > acc.tokens) ? r : acc), null);
  const slowest = rows.reduce<TelemetryRow | null>((acc, r) => (r.durationMs > 0 && (!acc || r.durationMs > acc.durationMs) ? r : acc), null);
  return {
    rows,
    loadedTotal,
    totalTimeMs,
    avgTurn: tokenValues.length ? Math.round(loadedTotal / tokenValues.length) : 0,
    speed: totalTimeMs > 0 && loadedTotal > 0 ? Math.round(loadedTotal / (totalTimeMs / 1000)) : 0,
    medianTokens: median(tokenValues),
    p95Tokens: percentile(tokenValues, 95),
    medianDurationMs: median(durationValues),
    p95DurationMs: percentile(durationValues, 95),
    slowest,
    richest,
    failedCount: rows.filter((r) => r.failed).length,
    incompleteCount: rows.filter((r) => r.incomplete).length,
    maxTokens: richest?.tokens || 0,
  };
}

export type TelemetryFilter = "all" | "failed" | "top";
export type TelemetrySortKey = "index" | "tokens" | "durationMs" | "speed" | "share";

/** Top = the 10 richest measured turns (fewer when the session is shorter). */
export function filterRows(rows: TelemetryRow[], filter: TelemetryFilter): TelemetryRow[] {
  if (filter === "failed") return rows.filter((r) => r.failed || r.incomplete);
  if (filter === "top") return [...rows].sort((a, b) => b.tokens - a.tokens).slice(0, 10);
  return rows;
}

export function sortRows(rows: TelemetryRow[], key: TelemetrySortKey, dir: 1 | -1): TelemetryRow[] {
  const value = (r: TelemetryRow) => (key === "speed" ? r.speed ?? -1 : r[key]);
  return [...rows].sort((a, b) => (value(a) - value(b)) * dir || a.index - b.index);
}

// ZWUI-102: chronological sent/received feed over loaded turns. Recorded
// fields only — per-turn model/mode/reasoning level, context tokens fed and
// prompt/completion splits are NOT in the transcript, so entries label them
// unavailable instead of inventing values.
export type FeedKind = "sent" | "received" | "tool";
export type FeedEntry = {
  key: string;
  kind: FeedKind;
  /** 1-based position of the owning turn among loaded turns */
  turnIndex: number;
  createdAt: number | null;
  preview: string;
  /** full recorded text (prompt / assistant text / tool detail) */
  text: string;
  chars: number;
  tokens: number | null;
  durationMs: number | null;
  speed: number | null;
  status: string;
  failed: boolean;
  incomplete: boolean;
  toolName: string | null;
  toolCount: number;
  reasoningChars: number;
  fileCount: number;
  error: string | null;
};

const previewOf = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 240 ? `${flat.slice(0, 240)}…` : flat;
};

export function buildFeed(turns: TranscriptTurn[]): FeedEntry[] {
  const out: FeedEntry[] = [];
  turns.forEach((turn, i) => {
    const sent = turn.role === "user";
    const tokens = turn.tokens || null;
    const durationMs = turn.durationMs || null;
    out.push({
      key: `${turn.id || i}-${sent ? "sent" : "received"}`,
      kind: sent ? "sent" : "received",
      turnIndex: i + 1,
      createdAt: turn.createdAt ?? null,
      preview: previewOf(turn.text || ""),
      text: turn.text || "",
      chars: (turn.text || "").length,
      tokens,
      durationMs,
      speed: tokens && durationMs ? Math.round(tokens / (durationMs / 1000)) : null,
      status: turn.error ? "failed" : turn.incomplete ? "in flight" : "ok",
      failed: Boolean(turn.error),
      incomplete: Boolean(turn.incomplete),
      toolName: null,
      toolCount: turn.tools?.length || 0,
      reasoningChars: (turn.reasoning || "").length,
      fileCount: turn.files?.length || 0,
      error: turn.error || null,
    });
    (turn.tools || []).forEach((tool, j) => {
      out.push({
        key: `${turn.id || i}-tool-${tool.callId || j}`,
        kind: "tool",
        turnIndex: i + 1,
        createdAt: tool.createdAt ?? turn.createdAt ?? null,
        preview: previewOf(tool.detail || ""),
        text: tool.detail || "",
        chars: (tool.detail || "").length,
        tokens: null,
        durationMs: null,
        speed: null,
        status: tool.status || "—",
        failed: /fail|error/i.test(tool.status || ""),
        incomplete: /start|running|pending/i.test(tool.status || ""),
        toolName: tool.name,
        toolCount: 0,
        reasoningChars: 0,
        fileCount: 0,
        error: null,
      });
    });
  });
  return out;
}

export type FeedFilter = "all" | "sent" | "received" | "tool" | "errors";

export function filterFeed(entries: FeedEntry[], filter: FeedFilter, query: string): FeedEntry[] {
  const q = query.trim().toLowerCase();
  return entries.filter((e) => {
    if (filter === "errors" ? !(e.failed || e.error) : filter !== "all" && e.kind !== filter) return false;
    if (!q) return true;
    return [e.preview, e.text, e.toolName || "", e.status, e.error || ""].join("\n").toLowerCase().includes(q);
  });
}
