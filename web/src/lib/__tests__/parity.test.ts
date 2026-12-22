import { describe, expect, it, vi } from "vitest";
import { activeAgentsSummary, subagentDetailRows, bindTodoSnapshot, changedSummary, dayBucket, fetchBounded, fetchBoundedJson, gitEnabled, GIT_CAPABILITY_TTL_MS, GIT_CAPABILITY_UNKNOWN_RETRY_MS, handleGitStatusForbidden, GIT_POLL_TIMEOUT_MS, resetGitCapabilityCache, groupByDay, LatestPoll, todosExpandedFor, todoSummary, visibleTodos } from "../parity";

describe("ZWUI-106 parity summaries", () => {
  it("todo chip label mirrors desktop In progress x/y", () => {
    expect(todoSummary([
      { content: "a", status: "completed", priority: "high" },
      { content: "b", status: "in_progress", priority: "high" },
      { content: "c", status: "pending", priority: "low" },
      { content: "d", status: "pending", priority: "low" },
    ])?.label).toBe("In progress 1/4");
    expect(todoSummary([])).toBeNull();
    expect(todoSummary(null)).toBeNull();
  });

  it("changed-files chip includes real +/- only when stats exist", () => {
    expect(changedSummary([{ status: " M", path: "a.ts" }], { insertions: 176, deletions: 0 })?.label)
      .toBe("1 file changed +176");
    expect(changedSummary([{ status: " M", path: "a.ts" }, { status: "??", path: "b.ts" }])?.label)
      .toBe("2 files changed");
    expect(changedSummary([])).toBeNull();
  });

  it("active agents chip only while agents run", () => {
    expect(activeAgentsSummary([{ status: "running" }, { status: "completed" }])?.label).toBe("1 active agent");
    expect(activeAgentsSummary([{ status: "completed" }])).toBeNull();
  });

  it("sidebar day buckets use local midnight", () => {
    const now = new Date("2026-12-20T15:00:00").getTime();
    expect(dayBucket(new Date("2026-12-20T00:01:00").getTime(), now)).toBe("Today");
    expect(dayBucket(new Date("2026-12-19T23:59:00").getTime(), now)).toBe("Yesterday");
    expect(dayBucket(new Date("2026-12-18T12:00:00").getTime(), now)).toBe("Earlier");
    const groups = groupByDay([
      { updatedAt: now }, { updatedAt: now - 90_000_000 }, { updatedAt: now - 200_000_000 },
    ], now);
    expect(groups.map((g) => g.bucket)).toEqual(["Today", "Yesterday", "Earlier"]);
  });

  it("todo snapshot+expanded bind to the active session (switch/delayed/failed/no-session)", () => {
    const todosA = [{ content: "a", status: "in_progress", priority: "high" }];
    const snapA = bindTodoSnapshot("sess-a", "sess-a", todosA);
    expect(visibleTodos(snapA, "sess-a")).toEqual(todosA);
    // switch: previous snapshot invisible, expanded state does not carry
    expect(visibleTodos(snapA, "sess-b")).toEqual([]);
    expect(todosExpandedFor("sess-a", "sess-b")).toBe(false);
    expect(todosExpandedFor("sess-a", "sess-a")).toBe(true);
    // delayed response for the old session cannot bind to the new one
    expect(bindTodoSnapshot("sess-b", "sess-a", todosA)).toBeNull();
    // failed load / no session: nothing binds, nothing visible
    expect(bindTodoSnapshot(null, "sess-a", todosA)).toBeNull();
    expect(bindTodoSnapshot("sess-a", null, todosA)).toBeNull();
    expect(visibleTodos(snapA, null)).toEqual([]);
    expect(todosExpandedFor("sess-a", null)).toBe(false);
    expect(bindTodoSnapshot("sess-a", "sess-a", null)).toEqual({ sessionId: "sess-a", todos: [] });
  });

  it("yesterday is a calendar day across both DST transitions", () => {
    const prevTz = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      // spring forward 2026-03-08 (23h day): Mar 7 23:30 EST is Earlier
      // when "now" is Mar 9 — today-24h would wrongly call it Yesterday
      const springNow = new Date("2026-03-09T12:00:00").getTime();
      expect(dayBucket(new Date("2026-03-08T12:00:00").getTime(), springNow)).toBe("Yesterday");
      expect(dayBucket(new Date("2026-03-07T23:30:00").getTime(), springNow)).toBe("Earlier");
      // fall back 2026-11-01 (25h day): Nov 1 00:30 EDT is Yesterday when
      // "now" is Nov 2 — today-24h would wrongly call it Earlier
      const fallNow = new Date("2026-11-02T12:00:00").getTime();
      expect(dayBucket(new Date("2026-11-01T00:30:00").getTime(), fallNow)).toBe("Yesterday");
      expect(dayBucket(new Date("2026-10-31T23:30:00").getTime(), fallNow)).toBe("Earlier");
    } finally {
      if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz;
    }
  });

  it("git poll sequence: no overlap, reversed-order completion dropped", () => {
    const poll = new LatestPoll();
    const first = poll.begin();
    expect(first).not.toBeNull();
    expect(poll.begin()).toBeNull(); // in flight: no overlap
    poll.finish(first!);
    const second = poll.begin();
    expect(second).not.toBeNull();
    // reversed order: newer completes first and applies, older is stale
    expect(poll.isCurrent(second!)).toBe(true);
    expect(poll.isCurrent(first!)).toBe(false);
    poll.finish(second!);
    // supersede (cwd switch) stales an in-flight completion
    const third = poll.begin();
    poll.supersede();
    expect(poll.isCurrent(third!)).toBe(false);
    expect(poll.begin()).not.toBeNull();
  });

  it("git poll recovery: hung fetch aborts at the bound, next poll begins (Dot R2 P3)", async () => {
    vi.useFakeTimers();
    try {
      const poll = new LatestPoll();
      // a fetch that never settles on its own — only abort ends it
      const hanging = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      }));
      const seq = poll.begin();
      expect(seq).not.toBeNull();
      const attempt = fetchBounded(hanging as typeof fetch, "/api/git/status?cwd=/x", {}, GIT_POLL_TIMEOUT_MS)
        .catch((e) => e)
        .finally(() => poll.finish(seq!));
      // still in flight before the bound: no overlapping poll
      await vi.advanceTimersByTimeAsync(GIT_POLL_TIMEOUT_MS - 1);
      expect(poll.begin()).toBeNull();
      // at the bound the fetch aborts, finish runs, and the poll recovers
      await vi.advanceTimersByTimeAsync(1);
      const err = await attempt;
      expect(err).toBeInstanceOf(DOMException);
      expect((err as DOMException).name).toBe("AbortError");
      expect(hanging).toHaveBeenCalledTimes(1);
      expect(poll.begin()).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fetchBounded: external abort cancels now; a completed request is never aborted late", async () => {
    vi.useFakeTimers();
    try {
      const external = new AbortController();
      let seenSignal: AbortSignal | undefined;
      const hanging = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        seenSignal = init?.signal ?? undefined;
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      }));
      const attempt = fetchBounded(hanging as typeof fetch, "/api/git/status", {}, GIT_POLL_TIMEOUT_MS, external.signal)
        .catch((e) => e);
      external.abort(); // effect cleanup / session switch
      expect(((await attempt) as DOMException).name).toBe("AbortError");
      expect(seenSignal?.aborted).toBe(true);

      // fast success: timer is released, advancing past the bound must
      // not abort the already-completed request's signal
      let okSignal: AbortSignal | undefined;
      const ok = vi.fn(async (_url: string, init?: RequestInit) => {
        okSignal = init?.signal ?? undefined;
        return new Response("{}", { status: 200 });
      });
      const res = await fetchBounded(ok as typeof fetch, "/api/git/status", {}, GIT_POLL_TIMEOUT_MS);
      expect(res.status).toBe(200);
      await vi.advanceTimersByTimeAsync(GIT_POLL_TIMEOUT_MS * 2);
      expect(okSignal?.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // Dot PR66 P3: headers arrive promptly, body stalls — the deadline
  // must stay wired through JSON consumption or LatestPoll wedges.
  const stalledBodyFetch = () => vi.fn(async (_url: string, init?: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // partial JSON, then silence; only abort ends the read, like
        // a real fetch body when its signal aborts mid-stream
        controller.enqueue(new TextEncoder().encode('{"entries":['));
        init?.signal?.addEventListener("abort", () =>
          controller.error(new DOMException("aborted", "AbortError")), { once: true });
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  });

  it("stalled body: deadline aborts JSON read, later poll updates the chip (Dot PR66 P3)", async () => {
    vi.useFakeTimers();
    try {
      const poll = new LatestPoll();
      let chip: string | null = null;
      const seq = poll.begin();
      expect(seq).not.toBeNull();
      const attempt = fetchBoundedJson<{ entries: { status: string; path: string }[] }>(
        stalledBodyFetch() as typeof fetch, "/api/git/status?cwd=/x", {}, GIT_POLL_TIMEOUT_MS)
        .then((j) => { if (poll.isCurrent(seq!)) chip = changedSummary(j.entries)?.label ?? null; })
        .catch((e) => e)
        .finally(() => poll.finish(seq!));
      // headers were prompt but the body is stalled: still in flight,
      // no overlapping poll, chip untouched
      await vi.advanceTimersByTimeAsync(GIT_POLL_TIMEOUT_MS - 1);
      expect(poll.begin()).toBeNull();
      expect(chip).toBeNull();
      // at the total deadline the body read aborts and the poll frees
      await vi.advanceTimersByTimeAsync(1);
      const err = await attempt;
      expect((err as DOMException).name).toBe("AbortError");
      // the next poll begins and its result updates the chip
      const seq2 = poll.begin();
      expect(seq2).not.toBeNull();
      const ok = vi.fn(async () => new Response(
        JSON.stringify({ entries: [{ status: " M", path: "a.ts" }], stats: { insertions: 2, deletions: 1 } }),
        { status: 200, headers: { "content-type": "application/json" } }));
      const j = await fetchBoundedJson<{ entries: { status: string; path: string }[]; stats: { insertions: number; deletions: number } }>(
        ok as typeof fetch, "/api/git/status?cwd=/x", {}, GIT_POLL_TIMEOUT_MS);
      if (poll.isCurrent(seq2!)) chip = changedSummary(j.entries, j.stats)?.label ?? null;
      poll.finish(seq2!);
      expect(chip).toBe("1 file changed +2 −1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stalled body: parent abort cancels the JSON read now, not just its result (Dot PR66 P3)", async () => {
    vi.useFakeTimers();
    try {
      const external = new AbortController();
      const attempt = fetchBoundedJson(
        stalledBodyFetch() as typeof fetch, "/api/git/status", {}, GIT_POLL_TIMEOUT_MS, external.signal)
        .catch((e) => e);
      // let headers land and the body read start, well before deadline
      await vi.advanceTimersByTimeAsync(100);
      external.abort(); // session switch / effect cleanup
      const err = await attempt;
      expect((err as DOMException).name).toBe("AbortError");
      // non-OK still throws the status, body cancelled, no late abort
      const notOk = vi.fn(async () => new Response("nope", { status: 503 }));
      await expect(fetchBoundedJson(notOk as typeof fetch, "/api/git/status", {}, GIT_POLL_TIMEOUT_MS))
        .rejects.toThrow("503");
    } finally {
      vi.useRealTimers();
    }
  });

});

describe("subagentDetailRows", () => {
  it("shows real fields, omits missing", () => {
    const rows = subagentDetailRows({ id: "s1", status: "running", phase: "tool", agentType: "explore", model: "m1", createdAt: 0, workedMs: 65000, lastTool: "Bash", lastToolStatus: "running", updatedAt: 95000 }, 100000);
    expect(rows).toContainEqual({ label: "Status", value: "running · tool" });
    expect(rows).toContainEqual({ label: "Latest tool", value: "Bash (running)" });
    expect(rows).toContainEqual({ label: "Worked", value: "1m 5s" });
    expect(subagentDetailRows({ id: "s2", status: "completed" }, 0)).toEqual([{ label: "Status", value: "completed" }]);
    expect(subagentDetailRows({ id: "s4", status: "running", createdAt: 50000 }, 100000).some((r) => r.label === "Running for")).toBe(true);
    expect(subagentDetailRows({ id: "s3", status: "completed", createdAt: 50000 }, 100000).some((r) => r.label === "Running for")).toBe(false);
  });
});

describe("git capability discovery", () => {
  const jsonRes = (status: number, body: unknown) =>
    ({ ok: status < 300, status, json: async () => body, body: null }) as unknown as Response;

  it("caches a definitive answer per token (one probe, no status polling)", async () => {
    resetGitCapabilityCache();
    const f = vi.fn(async () => jsonRes(200, { enabled: false }));
    expect(await gitEnabled(f as typeof fetch, "tok-a")).toBe("disabled");
    expect(await gitEnabled(f as typeof fetch, "tok-a")).toBe("disabled");
    expect(f).toHaveBeenCalledTimes(1);
    expect(String(f.mock.calls[0][0])).toBe("/api/git/capability");
  });

  it("enabled=true passes through; a different token re-probes", async () => {
    resetGitCapabilityCache();
    const f = vi.fn(async () => jsonRes(200, { enabled: true }));
    expect(await gitEnabled(f as typeof fetch, "tok-a")).toBe("enabled");
    expect(await gitEnabled(f as typeof fetch, "tok-b")).toBe("enabled");
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("404 (pre-capability server) reads disabled and is cached", async () => {
    resetGitCapabilityCache();
    const f = vi.fn(async () => jsonRes(404, { error: "not found" }));
    expect(await gitEnabled(f as typeof fetch, "tok-a")).toBe("disabled");
    expect(await gitEnabled(f as typeof fetch, "tok-a")).toBe("disabled");
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("transient failure is shared/bounded, then retries and can succeed", async () => {
    resetGitCapabilityCache();
    let n = 0;
    const f = vi.fn(async () => (++n === 1 ? jsonRes(500, {}) : jsonRes(200, { enabled: true })));
    expect(await gitEnabled(f as typeof fetch, "tok-a")).toBe("unknown");
    // bounded shared window: concurrent callers share the unknown
    expect(await gitEnabled(f as typeof fetch, "tok-a")).toBe("unknown");
    expect(f).toHaveBeenCalledTimes(1);
    // after the window the retry can succeed (unknown -> enabled)
    expect(await gitEnabled(f as typeof fetch, "tok-a", Date.now() + GIT_CAPABILITY_UNKNOWN_RETRY_MS + 1)).toBe("enabled");
    expect(f).toHaveBeenCalledTimes(2);
  });
});

describe("git capability rollout (Dot PR70 P2)", () => {
  const jsonRes = (status: number, body: unknown) =>
    ({ ok: status < 300, status, json: async () => body, body: null }) as unknown as Response;

  it("enabled -> disabled rollout same token: TTL expiry re-probes", async () => {
    resetGitCapabilityCache();
    let enabled = true;
    const f = vi.fn(async () => jsonRes(200, { enabled }));
    expect(await gitEnabled(f as typeof fetch, "tok-a")).toBe("enabled");
    enabled = false; // server restart with ZCODE_ENABLE_GIT off
    expect(await gitEnabled(f as typeof fetch, "tok-a")).toBe("enabled"); // within TTL
    expect(await gitEnabled(f as typeof fetch, "tok-a", Date.now() + GIT_CAPABILITY_TTL_MS + 1)).toBe("disabled");
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("disabled -> enabled rollout same token: TTL expiry re-probes", async () => {
    resetGitCapabilityCache();
    let enabled = false;
    const f = vi.fn(async () => jsonRes(200, { enabled }));
    expect(await gitEnabled(f as typeof fetch, "tok-a")).toBe("disabled");
    enabled = true;
    expect(await gitEnabled(f as typeof fetch, "tok-a", Date.now() + GIT_CAPABILITY_TTL_MS + 1)).toBe("enabled");
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("status 403 invalidates immediately and re-probes once (no repeated 403)", async () => {
    resetGitCapabilityCache();
    let enabled = true;
    const f = vi.fn(async () => jsonRes(200, { enabled }));
    expect(await gitEnabled(f as typeof fetch, "tok-a")).toBe("enabled");
    enabled = false;
    expect(await handleGitStatusForbidden(f as typeof fetch, "tok-a")).toBe("disabled");
    // fresh disabled answer is cached: further polls probe nothing
    expect(await gitEnabled(f as typeof fetch, "tok-a")).toBe("disabled");
    expect(f).toHaveBeenCalledTimes(2);
  });
});

describe("scopedGitBranch (Dot PR70 R2 P2)", () => {
  it("A -> B scope switch never surfaces A's branch/remote", async () => {
    const { scopedGitBranch } = await import("../parity");
    const a = { cwd: "/a", token: "tok", branch: "main", remote: { host: "github.com", owner: "o", repo: "a" } };
    expect(scopedGitBranch(a, "/a", "tok")).toEqual({ branch: "main", remote: a.remote });
    expect(scopedGitBranch(a, "/b", "tok")).toEqual({ branch: null, remote: null });
    expect(scopedGitBranch(a, "/a", "other")).toEqual({ branch: null, remote: null });
    expect(scopedGitBranch(null, "/b", "tok")).toEqual({ branch: null, remote: null });
  });
});

describe("gitCapabilityRetryDelayMs (Astra PR70 timing)", () => {
  const jsonRes = (status: number, body: unknown) =>
    ({ ok: status < 300, status, json: async () => body, body: null }) as unknown as Response;
  it("late consumption of cached disabled does not stack a full TTL", async () => {
    const { gitCapabilityRetryDelayMs } = await import("../parity");
    resetGitCapabilityCache();
    const f = vi.fn(async () => jsonRes(200, { enabled: false }));
    const t0 = Date.now();
    expect(await gitEnabled(f as typeof fetch, "tok-a")).toBe("disabled");
    // consumer arriving 45s later schedules ~15s, not another 60s
    const delay = gitCapabilityRetryDelayMs("tok-a", t0 + 45_000);
    expect(delay).toBeGreaterThan(10_000);
    expect(delay).toBeLessThanOrEqual(16_000); // +1s slack: cache stamps expiresAt after t0
    expect(gitCapabilityRetryDelayMs("nope")).toBe(0);
  });
});
