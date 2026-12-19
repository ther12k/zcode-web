// Telemetry surfaces ported from the clone's best ideas, rebuilt on real
// data: the token inspector reads turn_usage-backed transcript fields (no
// invented pricing), and the terminal drawer is read-only evidence of what
// the agent actually executed — not a shell.
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowDownRight, ArrowUp, ArrowUpRight, Check, Coins, Copy, Download, Gauge, Layers, LoaderCircle, SquareTerminal, Terminal, Timer, Trash2, TriangleAlert, X, Zap } from "lucide-react";
import { Dialog, IconButton } from "../ui";
import type { TranscriptTurn } from "../api/client";
import { buildFeed, computeTelemetry, filterFeed, filterRows, sortRows, type FeedFilter, type TelemetryFilter, type TelemetrySortKey } from "../lib/telemetryStats";

function fmtTokens(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 10_000 ? `${Math.round(n / 1000)}k` : n.toLocaleString();
}

function fmtDuration(ms: number): string {
  if (!ms) return "—";
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return s ? `${m}m ${s}s` : `${m}m`;
}

// Session-level token audit: aggregates from completed turns plus the live
// run, a per-turn table (tokens · duration · tokens/s), copy summary and
// JSON export. Everything shown is measured — prompt/completion splits and
// cost estimates are deliberately absent (the store has totals only).
//
// Scope honesty (ZWUI-047): the per-turn table can only ever describe the
// LOADED transcript page. When the server provides a pagination-independent
// session total it is shown as the headline number; otherwise the label says
// exactly what the number covers.
export function TokenTelemetryDialog({ sessionId, title, turns, totalTurns, sessionTotal, contextTokens, liveTokens, onClose }: {
  sessionId: string;
  title: string;
  turns: TranscriptTurn[];
  /** turns available in the session (transcript `total`) */
  totalTurns: number;
  /** server-side token sum over ALL messages, independent of pagination */
  sessionTotal: number | null;
  /** latest step usage ≈ the context the next call re-feeds (the desktop's
      "current context"); each agentic step re-feeds the whole context, so
      cumulative sums are billing figures, not sizes */
  contextTokens?: number | null;
  liveTokens: number | null;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [filter, setFilter] = useState<TelemetryFilter>("all");
  const [sortKey, setSortKey] = useState<TelemetrySortKey>("index");
  const [sortDir, setSortDir] = useState<1 | -1>(1);
  // ZWUI-102: Overview | Feed tabs; feed is sent/received detail per turn.
  const [tab, setTab] = useState<"overview" | "feed">("overview");
  const [feedFilter, setFeedFilter] = useState<FeedFilter>("all");
  const [feedQuery, setFeedQuery] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [rawKeys, setRawKeys] = useState<Set<string>>(new Set());
  const feed = useMemo(() => buildFeed(turns), [turns]);
  const visibleFeed = useMemo(() => filterFeed(feed, feedFilter, feedQuery), [feed, feedFilter, feedQuery]);
  const toggleKey = (set: Set<string>, key: string, apply: (s: Set<string>) => void) => {
    const next = new Set(set); if (next.has(key)) next.delete(key); else next.add(key); apply(next);
  };

  // ZWUI-100: median/p95, slowest/richest, failed counts, share — all from
  // the pure stats module over measured loaded turns.
  const stats = useMemo(() => {
    const base = computeTelemetry(turns);
    return {
      ...base,
      measured: base.rows.map((r) => r.turn),
      totalTokens: liveTokens ? base.loadedTotal + liveTokens : base.loadedTotal,
      liveIncluded: Boolean(liveTokens),
    };
  }, [turns, liveTokens]);
  const visibleRows = useMemo(
    () => sortRows(filterRows(stats.rows, filter), sortKey, sortDir),
    [stats.rows, filter, sortKey, sortDir],
  );
  const pct = (share: number) => (share >= 0.1 ? `${Math.round(share * 100)}%` : share > 0 ? `${(share * 100).toFixed(1)}%` : "—");
  function toggleSort(key: TelemetrySortKey) {
    if (key === sortKey) setSortDir((d) => (d === 1 ? -1 : 1));
    else { setSortKey(key); setSortDir(key === "index" ? 1 : -1); }
  }
  const sortHead = (label: string, key: TelemetrySortKey, num = false) => (
    <th key={key} className={num ? "num" : undefined} aria-sort={sortKey === key ? (sortDir === 1 ? "ascending" : "descending") : undefined}>
      <button type="button" className="token-sort" onClick={() => toggleSort(key)} aria-label={`Sort by ${label}`}>
        {label}{sortKey === key ? (sortDir === 1 ? <ArrowUp size={10} /> : <ArrowDown size={10} />) : null}
      </button>
    </th>
  );

  const headlineTotal = sessionTotal ?? stats.totalTokens;
  const scopeLabel = sessionTotal != null
    ? "all messages of this session"
    : stats.liveIncluded
      ? `loaded turns + live turn (${turns.length} loaded)`
      : `loaded turns only (${turns.length} of ${totalTurns} loaded)`;

  async function copySummary() {
    const lines = [
      `Session token audit: ${title}`,
      `Session: ${sessionId}`,
      contextTokens != null ? `Current context: ${contextTokens.toLocaleString()} (what the next call re-feeds)` : "",
      `Cumulative usage — all steps: ${headlineTotal.toLocaleString()} (scope: ${scopeLabel}; each step re-feeds the context)`,
      `Loaded-turn tokens: ${stats.totalTokens.toLocaleString()}${stats.liveIncluded ? ` (${stats.loadedTotal.toLocaleString()} committed + live turn in flight)` : ""}`,
      `Turns with telemetry: ${stats.measured.length} of ${totalTurns} in session`,
      `Total agent time: ${fmtDuration(stats.totalTimeMs)}`,
      `Average per loaded turn: ${stats.avgTurn.toLocaleString()} tokens`,
      `Median turn: ${stats.medianTokens.toLocaleString()} tokens · p95: ${stats.p95Tokens.toLocaleString()} tokens`,
      `Median duration: ${fmtDuration(stats.medianDurationMs)} · p95: ${fmtDuration(stats.p95DurationMs)}`,
      stats.richest ? `Richest turn: #${stats.richest.index} (${stats.richest.tokens.toLocaleString()} tokens, ${pct(stats.richest.share)} of loaded total)` : "",
      stats.slowest ? `Slowest turn: #${stats.slowest.index} (${fmtDuration(stats.slowest.durationMs)})` : "",
      `Failed turns: ${stats.failedCount} · incomplete/in flight: ${stats.incompleteCount}`,
      stats.speed ? `Aggregate speed: ~${stats.speed.toLocaleString()} tokens/s` : "",
    ].filter(Boolean);
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch { /* clipboard unavailable */ }
  }

  function exportJson() {
    const data = {
      sessionId,
      sessionTitle: title,
      exportedAt: new Date().toISOString(),
      scope: { sessionTotal, loadedTurns: turns.length, totalTurns, note: "per-turn rows cover the loaded transcript page only" },
      totals: {
        tokens: headlineTotal,
        sessionTotal,
        loadedTurnTokens: stats.totalTokens,
        liveTurnTokens: stats.liveIncluded ? liveTokens : null,
        totalTimeMs: stats.totalTimeMs,
        averageTokensPerLoadedTurn: stats.avgTurn,
        medianTokensPerLoadedTurn: stats.medianTokens,
        p95TokensPerLoadedTurn: stats.p95Tokens,
        medianDurationMs: stats.medianDurationMs,
        p95DurationMs: stats.p95DurationMs,
        richestTurn: stats.richest ? { index: stats.richest.index, tokens: stats.richest.tokens, shareOfLoaded: stats.richest.share } : null,
        slowestTurn: stats.slowest ? { index: stats.slowest.index, durationMs: stats.slowest.durationMs } : null,
        failedTurns: stats.failedCount,
        incompleteTurns: stats.incompleteCount,
      },
      turns: stats.rows.map((r) => ({
        index: r.index,
        id: r.turn.id || null,
        role: r.turn.role,
        tokens: r.tokens,
        shareOfLoaded: r.share,
        cumulativeShareOfLoaded: r.cumulativeShare,
        durationMs: r.durationMs || null,
        tokensPerSecond: r.speed,
        failed: r.failed,
        incomplete: r.incomplete,
      })),
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `zcode-token-telemetry-${sessionId}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <Dialog title="Token telemetry." subtitle="Measured usage — per turn, from the CLI's own records." onClose={onClose} xl>
      <div className="dialog-body token-telemetry">
        <div className="token-tabs" role="tablist" aria-label="Telemetry views">
          {(["overview", "feed"] as const).map((t) => (
            <button key={t} type="button" role="tab" aria-selected={tab === t}
              className={tab === t ? "token-tab active" : "token-tab"} onClick={() => setTab(t)}>
              {t === "overview" ? "Overview" : `Feed (${feed.length})`}
            </button>
          ))}
        </div>
        {tab === "feed" ? (
          <div className="token-feed-wrap">
            <div className="token-table-head">
              <span>SENT / RECEIVED — LOADED TURNS</span>
              <span className="token-filters" role="group" aria-label="Filter feed">
                {(["all", "sent", "received", "tool", "errors"] as FeedFilter[]).map((f) => (
                  <button key={f} type="button" aria-pressed={feedFilter === f}
                    className={feedFilter === f ? "token-filter active" : "token-filter"} onClick={() => setFeedFilter(f)}>
                    {f === "all" ? "All" : f === "tool" ? "Tools" : f[0].toUpperCase() + f.slice(1)}
                  </button>
                ))}
                <input className="token-feed-search" type="search" value={feedQuery} placeholder="Search feed…"
                  aria-label="Search feed" onChange={(e) => setFeedQuery(e.target.value)} />
                <span>{visibleFeed.length} entries</span>
              </span>
            </div>
            <p className="token-feed-note">
              Recorded data only. Per-turn model / mode / reasoning level, context tokens fed and
              prompt/completion split are not recorded in the transcript — shown as unavailable, never estimated.
            </p>
            <div className="token-feed-scroll">
              {visibleFeed.map((e) => {
                const open = expanded.has(e.key);
                const raw = rawKeys.has(e.key);
                return (
                  <article key={e.key} className={`token-feed-entry kind-${e.kind}${e.failed ? " failed" : ""}`}>
                    <button type="button" className="token-feed-row" aria-expanded={open}
                      onClick={() => toggleKey(expanded, e.key, setExpanded)}>
                      <span className={`token-feed-kind kind-${e.kind}`}>
                        {e.kind === "sent" ? <ArrowUpRight size={11} /> : e.kind === "tool" ? <Terminal size={11} /> : <ArrowDownRight size={11} />}
                        {e.kind === "tool" ? e.toolName || "tool" : e.kind}
                      </span>
                      <span className="token-feed-preview">{e.preview || <em>(no text recorded)</em>}</span>
                      <span className="token-feed-meta">
                        #{e.turnIndex}
                        {e.createdAt ? ` · ${new Date(e.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}
                        {e.tokens ? ` · ${e.tokens.toLocaleString()} tk` : ""}
                        {e.durationMs ? ` · ${fmtDuration(e.durationMs)}` : ""}
                        {e.speed ? ` · ${e.speed.toLocaleString()}/s` : ""}
                        {` · ${e.status}`}
                      </span>
                    </button>
                    {open && (
                      <div className="token-feed-detail">
                        <dl>
                          <div><dt>Turn</dt><dd>#{e.turnIndex} of {turns.length} loaded</dd></div>
                          <div><dt>Timestamp</dt><dd>{e.createdAt ? new Date(e.createdAt).toLocaleString() : "unavailable"}</dd></div>
                          <div><dt>Text size</dt><dd>{e.chars.toLocaleString()} chars{e.fileCount ? ` · ${e.fileCount} file(s)` : ""}</dd></div>
                          {e.kind === "sent" && <>
                            <div><dt>Model / mode / reasoning</dt><dd>unavailable per turn</dd></div>
                            <div><dt>Context tokens fed</dt><dd>unavailable per turn</dd></div>
                            <div><dt>Tool results fed back</dt><dd>unavailable (tool entries below show recorded calls)</dd></div>
                          </>}
                          {e.kind === "received" && <>
                            <div><dt>Tokens (total)</dt><dd>{e.tokens ? e.tokens.toLocaleString() : "unavailable"} · prompt/completion split unavailable</dd></div>
                            <div><dt>Reasoning</dt><dd>{e.reasoningChars ? `${e.reasoningChars.toLocaleString()} chars recorded (tokens unavailable)` : "none recorded"}</dd></div>
                            <div><dt>Tool calls</dt><dd>{e.toolCount}</dd></div>
                            <div><dt>Duration / speed</dt><dd>{fmtDuration(e.durationMs || 0)}{e.speed ? ` · ${e.speed.toLocaleString()} tk/s` : ""}</dd></div>
                          </>}
                          {e.kind === "tool" && <div><dt>Detail size</dt><dd>{e.chars.toLocaleString()} chars (args/result split unavailable)</dd></div>}
                          <div><dt>Status</dt><dd>{e.status}</dd></div>
                          {e.error && <div><dt>Error</dt><dd className="token-feed-error">{e.error}</dd></div>}
                        </dl>
                        <button type="button" className="token-filter" aria-pressed={raw}
                          onClick={() => toggleKey(rawKeys, e.key, setRawKeys)}>{raw ? "Hide raw" : "Raw JSON"}</button>
                        {raw
                          ? <pre className="token-feed-raw">{JSON.stringify(e, null, 2)}</pre>
                          : e.text && <pre className="token-feed-text">{e.text}</pre>}
                      </div>
                    )}
                  </article>
                );
              })}
              {!visibleFeed.length && <p className="token-empty">No feed entries match.</p>}
            </div>
          </div>
        ) : (<>
        <div className="token-metrics">
          {contextTokens != null && (
            <div className="token-metric">
              <span><Zap size={13} className="amber-text" />Current context<b className="right">{fmtTokens(contextTokens)}</b></span>
              <small>what the next call re-feeds — the desktop's context figure</small>
            </div>
          )}
          <div className="token-metric">
            <span><Coins size={13} className="amber-text" />Cumulative usage — all steps<b className="right">{fmtTokens(headlineTotal)}</b></span>
            <small>{scopeLabel} · every agentic step re-feeds the context, so this grows by ~one context per step (a billing figure, not a size)</small>
          </div>
          <div className="token-metric">
            <span><ArrowDownRight size={13} className="cyan-text" />Turns measured<b className="right">{stats.measured.length}</b></span>
            <small>in {turns.length} loaded of {totalTurns} turns</small>
          </div>
          <div className="token-metric">
            <span><ArrowUpRight size={13} className="violet-text" />Agent time<b className="right">{fmtDuration(stats.totalTimeMs)}</b></span>
            <small>sum of loaded turn durations</small>
          </div>
          <div className="token-metric">
            <span><Layers size={13} className="green-text" />Avg / turn<b className="right">{fmtTokens(stats.avgTurn)}</b></span>
            <small>{stats.speed ? `~${fmtTokens(stats.speed)} tk/s aggregate` : "—"}</small>
          </div>
          <div className="token-metric">
            <span><Gauge size={13} className="cyan-text" />Median turn<b className="right">{fmtTokens(stats.medianTokens)}</b></span>
            <small>p95 {fmtTokens(stats.p95Tokens)} tokens · median {fmtDuration(stats.medianDurationMs)}, p95 {fmtDuration(stats.p95DurationMs)}</small>
          </div>
          <div className="token-metric">
            <span><Coins size={13} className="amber-text" />Richest turn<b className="right">{stats.richest ? `#${stats.richest.index} · ${fmtTokens(stats.richest.tokens)}` : "—"}</b></span>
            <small>{stats.richest ? `${pct(stats.richest.share)} of loaded total` : "no measured turns"}{stats.slowest ? ` · slowest #${stats.slowest.index} (${fmtDuration(stats.slowest.durationMs)})` : ""}</small>
          </div>
          <div className="token-metric">
            <span><TriangleAlert size={13} className="amber-text" />Failed<b className="right">{stats.failedCount}</b></span>
            <small>{stats.incompleteCount} incomplete / in flight, of {stats.rows.length} measured</small>
          </div>
        </div>
        <p className="token-explain">
          <Timer size={12} /> <b>Context vs cumulative:</b> “current context” is roughly what the next call
          re-sends — the conversation size right now. “Cumulative” adds up every step, and each agentic
          step re-feeds the whole context, so cumulative grows by about one context per step. It is a
          usage/billing figure, not how big the conversation is. Per-turn shares below are of the loaded
          turns only.
        </p>
        <div className="token-table-wrap">
          <div className="token-table-head">
            <span>PER-TURN AUDIT — LOADED MESSAGES</span>
            <span className="token-filters" role="group" aria-label="Filter turns">
              {(["all", "failed", "top"] as TelemetryFilter[]).map((f) => (
                <button key={f} type="button" aria-pressed={filter === f} className={filter === f ? "token-filter active" : "token-filter"} onClick={() => setFilter(f)}>
                  {f === "all" ? "All" : f === "failed" ? `Failed (${stats.failedCount + stats.incompleteCount})` : "Top 10"}
                </button>
              ))}
              <span>{visibleRows.length} rows</span>
            </span>
          </div>
          <div className="token-table-scroll">
            <table className="token-table">
              <thead>
                <tr>
                  {sortHead("#", "index")}<th>Role</th>
                  {sortHead("Tokens", "tokens", true)}
                  {sortHead("Share", "share", true)}
                  {sortHead("Duration", "durationMs", true)}
                  {sortHead("Speed", "speed", true)}
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((r) => (
                  <tr key={r.turn.id || r.index} className={[
                    r.failed ? "token-row-failed" : "",
                    stats.richest && r.index === stats.richest.index ? "token-row-richest" : "",
                    r.incomplete ? "token-row-live" : "",
                  ].join(" ").trim() || undefined}>
                    <td>{r.index}</td>
                    <td>{r.turn.role === "user" ? "You" : "Zcode"}</td>
                    <td className="num">
                      <span className="token-bar-cell">
                        <span className="token-bar" style={{ width: `${stats.maxTokens ? Math.max(2, Math.round((r.tokens / stats.maxTokens) * 100)) : 0}%` }} aria-hidden="true" />
                        <span>{r.tokens ? r.tokens.toLocaleString() : "—"}</span>
                      </span>
                    </td>
                    <td className="num" title={`cumulative ${pct(r.cumulativeShare)} up to this turn`}>{pct(r.share)}</td>
                    <td className="num">{fmtDuration(r.durationMs)}</td>
                    <td className="num">{r.speed ? `${r.speed.toLocaleString()}/s` : "—"}</td>
                    <td>{r.failed ? <span className="failed-chip">failed</span> : r.incomplete ? <span className="token-live"><span className="token-live-dot" aria-hidden="true" />in flight</span> : "ok"}</td>
                  </tr>
                ))}
                {filter === "all" && stats.liveIncluded && (
                  <tr className="token-row-live" aria-label="Live turn in flight">
                    <td>•</td>
                    <td>Zcode</td>
                    <td className="num">{liveTokens?.toLocaleString()}</td>
                    <td className="num">{pct(stats.totalTokens ? (liveTokens || 0) / stats.totalTokens : 0)}</td>
                    <td className="num">—</td>
                    <td className="num">—</td>
                    <td><span className="token-live"><span className="token-live-dot" aria-hidden="true" />live</span></td>
                  </tr>
                )}
                {!visibleRows.length && (
                  <tr><td colSpan={7} className="token-empty">{stats.rows.length ? "No turns match this filter." : "No telemetry yet — turns record usage when they finish."}</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
        </>)}
        <div className="token-actions">
          <button className="secondary-button" onClick={() => void copySummary()}>
            {copied ? <Check size={13} className="success-text" /> : <Copy size={13} />}{copied ? "Copied" : "Copy summary"}
          </button>
          <button className="secondary-button" onClick={exportJson} disabled={!stats.measured.length}>
            <Download size={13} />Export JSON
          </button>
        </div>
      </div>
    </Dialog>
  );
}

export type TerminalEntry = {
  key: string;
  command: string;
  /** the call's own lifecycle status (started/running/completed/failed) */
  status: string;
  /** where the entry came from — never conflated with its status (ZWUI-046) */
  source: "history" | "live";
};

// Read-only agent terminal: every Bash command the session actually ran
// (transcript tool parts + the live stream), terminal-styled. It is evidence,
// not a shell — there is deliberately no free-text execution input.
export function AgentTerminalDrawer({ open, entries, onClose, onClear }: {
  open: boolean;
  entries: TerminalEntry[];
  onClose: () => void;
  onClear: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [entries, open]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);
  if (!open) return null;
  const isRunning = (e: TerminalEntry) => e.source === "live" && /start|running|pending/i.test(e.status);
  return (
    <section className="workspace-terminal" aria-label="Agent terminal">
      <header>
        <SquareTerminal size={13} />
        <span>Agent terminal</span>
        <span className="terminal-badge">read-only</span>
        <span className="terminal-spacer" />
        <span className="terminal-count">{entries.length} command{entries.length === 1 ? "" : "s"}</span>
        <IconButton label="Clear terminal view" onClick={onClear}><Trash2 size={12} /></IconButton>
        <IconButton label="Close terminal" onClick={onClose}><X size={13} /></IconButton>
      </header>
      <div className="terminal-output" ref={scrollRef}>
        {!entries.length && (
          <p className="terminal-welcome"><Terminal size={12} /> <span>Commands Zcode runs in this workspace appear here as they execute.</span></p>
        )}
        {entries.map((e) => {
          const running = isRunning(e);
          return (
            <div className="terminal-item" key={e.key}>
              <p className="terminal-command">
                <span>$</span>{e.command}
                {running && <LoaderCircle size={10} className="spin terminal-live" />}
                <small className={e.status === "failed" || e.status === "error" ? "deletions" : running ? "muted" : "success-text"}>
                  {running ? "running" : e.status || "—"}
                </small>
              </p>
            </div>
          );
        })}
      </div>
    </section>
  );
}
