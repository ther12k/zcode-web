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
