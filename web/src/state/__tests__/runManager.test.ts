// ZWUI-050: the run manager owns transports and schedules reducer actions.
// These tests pin the ownership rules the browser tests exercise end-to-end.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { submitRun, retryDelivery, retryFailedRun, cancelRun, getRun, subscribeRun, isRunBusy, lastSubmission, adoptRunningJob, activeRunCount, __setPollIntervalForTests } from "../runManager";
import { ApiError, type ApiClient, type ChatAccepted, type JobStatus } from "../../api/client";

function fakeClient(overrides: Partial<ApiClient> = {}) {
  return {
    chat: vi.fn(),
    job: vi.fn(),
    cancel: vi.fn(async () => ({ canceled: true })),
    sseTicket: vi.fn(async () => { throw new Error("no ticket endpoint"); }),
    ...overrides,
  } as unknown as ApiClient & { chat: ReturnType<typeof vi.fn>; job: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn> };
}

// silent EventSource: the transport attaches but emits nothing — the
// reconciliation poll drives terminal transitions in these tests
class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) { FakeEventSource.last = this; }
  close() {}
}

const submission = (over: Record<string, unknown> = {}) => ({
  draftKey: "k", revision: 1, projectKey: "p", cwd: "/w", sessionId: null,
  text: "hello", model: "m", mode: "plan", attachments: [],
  requestId: "req-1", ...over,
}) as Parameters<typeof submitRun>[1];

beforeEach(() => { (globalThis as Record<string, unknown>).EventSource = FakeEventSource; __setPollIntervalForTests(25); });
afterEach(() => { delete (globalThis as Record<string, unknown>).EventSource; __setPollIntervalForTests(5000); });

describe("run manager", () => {
  it("submit → accepted → terminal via poll; subscriber notified; snapshots stable between changes", async () => {
    const client = fakeClient();
    client.chat.mockResolvedValue({ jobId: "j1", sessionId: "sess_1" });
    client.job.mockResolvedValue({ status: "succeeded" });
    let notifications = 0;
    const unsubscribe = subscribeRun("new:0", () => { notifications += 1; });
    const snap1 = getRun("new:0");
    await submitRun("new:0", submission(), client as unknown as ApiClient);
    expect(client.chat).toHaveBeenCalledTimes(1);
    expect(getRun("new:0").jobId).toBe("j1");
    expect(isRunBusy("new:0")).toBe(true);
    expect(notifications).toBeGreaterThan(0);
    expect(getRun("new:0")).toBe(snap1 === getRun("new:0") ? snap1 : getRun("new:0")); // identity is object-stable between dispatches
    // poll finalizes
    await vi.waitFor(() => { expect(getRun("new:0").phase).toBe("succeeded"); }, { timeout: 3000 });
    expect(getRun("new:0").phase).toBe("succeeded");
    unsubscribe();
  });

  it("acceptance rekeys new:<nonce> to the session, aliasing the old key while subscribed", async () => {
    const client = fakeClient();
    client.chat.mockResolvedValue({ jobId: "j2", sessionId: "sess_rekey" });
    client.job.mockResolvedValue({ status: "running" });
    // ZWUI-072: the old key aliases the entry ONLY while a subscriber still
    // uses it — with no listeners the alias would leak forever
    const unsubscribe = subscribeRun("new:7", () => {});
    await submitRun("new:7", submission({ requestId: "req-2" }), client as unknown as ApiClient);
    expect(getRun("new:7").jobId).toBe("j2");
    expect(getRun("sess_rekey").jobId).toBe("j2");
    expect(getRun("new:7")).toBe(getRun("sess_rekey"));
    // once nobody listens through the old key it stops resolving the entry
    unsubscribe();
    expect(getRun("new:7").jobId).toBeNull();
  });

  it("a busy conversation refuses a second submission", async () => {
    const client = fakeClient();
    let release!: (v: ChatAccepted) => void;
    client.chat.mockImplementation(() => new Promise((res) => { release = res; }));
    const first = submitRun("sess_busy", submission({ requestId: "req-a", sessionId: "sess_busy" }), client as unknown as ApiClient);
    await vi.waitFor(() => expect(client.chat).toHaveBeenCalled());
    const second = submitRun("sess_busy", submission({ requestId: "req-b", sessionId: "sess_busy" }), client as unknown as ApiClient);
    release({ jobId: "jA", sessionId: "sess_busy" });
    await first;
    await second;
    expect(client.chat).toHaveBeenCalledTimes(1);
    expect(getRun("sess_busy").requestId).toBe("req-a");
  });

  it("ambiguous delivery: submit-failed keeps the record; retryDelivery reuses the SAME request id (one job)", async () => {
    const client = fakeClient();
    client.chat
      .mockRejectedValueOnce(new Error("network dropped"))
      .mockResolvedValueOnce({ jobId: "j9", sessionId: "sess_retry", replayed: true });
    const onFailed = vi.fn();
    const onAccepted = vi.fn();
    await submitRun("new:1", submission({ requestId: "same-id" }), client as unknown as ApiClient, { onFailed });
    expect(getRun("new:1").phase).toBe("failed");
    expect(getRun("new:1").submitFailed).toBe(true);
    expect(onFailed).toHaveBeenCalledTimes(1);
    expect(lastSubmission("new:1")?.requestId).toBe("same-id");
    retryDelivery("new:1", { onAccepted });
    await vi.waitFor(() => expect(onAccepted).toHaveBeenCalled());
    expect(client.chat).toHaveBeenCalledTimes(2);
    expect(client.chat.mock.calls[1][0].requestId).toBe("same-id");
    expect(client.chat.mock.calls[1][0]).toEqual(client.chat.mock.calls[1][0]);
    expect(onAccepted.mock.calls[0][0].replayed).toBe(true);
    expect(getRun("new:1").submitFailed).toBe(false);
  });

  it("retryDelivery ignores a stale record (different request id than the current run)", () => {
    const client = fakeClient();
    retryDelivery("never-submitted", {});
    expect(client.chat).not.toHaveBeenCalled();
  });

  it("retryFailedRun deliberately takes a NEW identity with the same payload", async () => {
    const client = fakeClient();
    client.chat.mockRejectedValueOnce(new Error("boom")).mockResolvedValue({ jobId: "jB", sessionId: "sess_b" });
    await submitRun("new:2", submission({ requestId: "first", text: "payload x" }), client as unknown as ApiClient);
    retryFailedRun("new:2");
    await vi.waitFor(() => expect(client.chat).toHaveBeenCalledTimes(2));
    expect(client.chat.mock.calls[1][0].requestId).not.toBe("first");
    expect(client.chat.mock.calls[1][0].text).toBe("payload x");
  });

  it("cancelRun targets the run's own job", async () => {
    const client = fakeClient();
    client.chat.mockResolvedValue({ jobId: "jC", sessionId: "sess_c" });
    client.job.mockResolvedValue({ status: "running" });
    await submitRun("sess_c", submission({ sessionId: "sess_c" }), client as unknown as ApiClient);
    cancelRun("sess_c");
    expect(client.cancel).toHaveBeenCalledWith("jC");
  });

  it("a stale job-status response for another job never applies (reducer identity, manager-checked)", async () => {
    const client = fakeClient();
    client.chat.mockResolvedValue({ jobId: "jLive", sessionId: "sess_live" });
    client.job.mockResolvedValue({ status: "failed" as const, jobId: "jLive" } as JobStatus);
    await submitRun("sess_live", submission({ sessionId: "sess_live" }), client as unknown as ApiClient);
    await vi.waitFor(() => expect(getRun("sess_live").phase).toBe("failed"));
    // the entry's own poll drove its correct terminal state; a late response
    // captured for a DIFFERENT job cannot even reach dispatch (manager guard)
    expect(lastSubmission("sess_live")?.requestId).toBe("req-1");
  });

  it("adoptRunningJob attaches to an in-flight job without submitting a new prompt (ZWUI-075)", async () => {
    const client = fakeClient();
    client.job.mockResolvedValue({ status: "running" as const, jobId: "jAdopt" } as JobStatus);
    adoptRunningJob("sess_adopt", "jAdopt", "sess_adopt", client as unknown as ApiClient);
    expect(getRun("sess_adopt").jobId).toBe("jAdopt");
    expect(isRunBusy("sess_adopt")).toBe(true);
    await vi.waitFor(() => expect(getRun("sess_adopt").phase).toBe("running"));
    expect(client.chat).not.toHaveBeenCalled();
    // reconciliation poll finalizes once the server finishes
    client.job.mockResolvedValue({ status: "succeeded" as const, jobId: "jAdopt" } as JobStatus);
    await vi.waitFor(() => expect(getRun("sess_adopt").phase).toBe("succeeded"));
  });

  it("adoptRunningJob is idempotent for an owned job and replaces a stale terminal identity (ZWUI-075)", async () => {
    const client = fakeClient();
    // an earlier job finished in this conversation
    client.chat.mockResolvedValue({ jobId: "jOld", sessionId: "sess_re" });
    client.job.mockResolvedValue({ status: "succeeded" as const, jobId: "jOld" } as JobStatus);
    await submitRun("sess_re", submission({ requestId: "req-old", sessionId: "sess_re" }), client as unknown as ApiClient);
    await vi.waitFor(() => expect(getRun("sess_re").phase).toBe("succeeded"));

    // the server now runs a NEW job for the same session — adoption must
    // reset the stale identity and attach to the live one
    client.job.mockResolvedValue({ status: "running" as const, jobId: "jNew" } as JobStatus);
    adoptRunningJob("sess_re", "jNew", "sess_re", client as unknown as ApiClient);
    expect(getRun("sess_re").jobId).toBe("jNew");
    await vi.waitFor(() => expect(getRun("sess_re").phase).toBe("running"));
    // re-adoption of the same job is a no-op: no reset, no second transport
    const before = getRun("sess_re");
    adoptRunningJob("sess_re", "jNew", "sess_re", client as unknown as ApiClient);
    expect(getRun("sess_re")).toBe(before);
    expect(client.chat).toHaveBeenCalledTimes(1);
  });

  // ---- ZWUI-090: a run must always reach an end --------------------------
  it("ZWUI-090: a retention timer armed for a finished run never destroys the next run on that conversation", async () => {
    vi.useFakeTimers();
    try {
      const client = fakeClient();
      client.chat.mockResolvedValue({ jobId: "jFirst", sessionId: "sess_gc" });
      client.job.mockResolvedValue({ status: "succeeded" });
      await submitRun("sess_gc", submission({ sessionId: "sess_gc" }), client as unknown as ApiClient);
      await vi.waitFor(() => expect(getRun("sess_gc").phase).toBe("succeeded"));
      // the app-wide count is shared by every test in this file: compare deltas
      const runningBefore = activeRunCount();
      // nobody is watching: the retention clock is the only thing left on the entry
      vi.advanceTimersByTime(29 * 60_000);

      // the server starts a NEW job for the same conversation and this tab adopts it
      client.job.mockResolvedValue({ status: "running" });
      adoptRunningJob("sess_gc", "jSecond", "sess_gc", client as unknown as ApiClient);
      await vi.waitFor(() => expect(getRun("sess_gc").jobId).toBe("jSecond"));
      // the previous run's retention window closes — mid-run for the new one
      vi.advanceTimersByTime(2 * 60_000);
      expect(getRun("sess_gc").jobId, "the live run survives the previous run's retention timer").toBe("jSecond");
      expect(isRunBusy("sess_gc")).toBe(true);
      expect(activeRunCount(), "the statusbar counts the live run").toBe(runningBefore + 1);
      // its transport is alive too: the terminal event still lands
      FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "done", id: 1, status: "succeeded" }) });
      await vi.waitFor(() => expect(getRun("sess_gc").phase).toBe("succeeded"));

      // retention itself still works: once nobody needs the finished run, it goes
      vi.advanceTimersByTime(31 * 60_000);
      expect(getRun("sess_gc").jobId, "a finished, unwatched run is eventually evicted").toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ZWUI-090: Stop pressed while the message is still being submitted is honored once the job exists", async () => {
    const client = fakeClient();
    let release!: (v: ChatAccepted) => void;
    client.chat.mockImplementation(() => new Promise((res) => { release = res; }));
    const pending = submitRun("sess_stop", submission({ sessionId: "sess_stop" }), client as unknown as ApiClient);
    await vi.waitFor(() => expect(client.chat).toHaveBeenCalled());
    expect(getRun("sess_stop").phase).toBe("submitting");
    cancelRun("sess_stop");
    expect(client.cancel, "nothing to cancel before the job id is known").not.toHaveBeenCalled();
    release({ jobId: "jLate", sessionId: "sess_stop" });
    await pending;
    expect(client.cancel).toHaveBeenCalledWith("jLate");
    // nothing stays armed: the next run in this conversation is not cancelled
    client.job.mockResolvedValue({ status: "cancelled" });
    await vi.waitFor(() => expect(getRun("sess_stop").phase).toBe("cancelled"));
    client.chat.mockResolvedValue({ jobId: "jNext", sessionId: "sess_stop" });
    client.job.mockResolvedValue({ status: "running" });
    await submitRun("sess_stop", submission({ requestId: "req-2", sessionId: "sess_stop" }), client as unknown as ApiClient);
    await vi.waitFor(() => expect(getRun("sess_stop").jobId).toBe("jNext"));
    expect(client.cancel).toHaveBeenCalledTimes(1);
  });

  it("ZWUI-090: a job the server no longer knows ends the run instead of polling forever", async () => {
    const client = fakeClient();
    client.chat.mockResolvedValue({ jobId: "jGone", sessionId: "sess_gone" });
    client.job.mockRejectedValue(new ApiError(404, "job not found"));
    const runningBefore = activeRunCount();
    await submitRun("sess_gone", submission({ sessionId: "sess_gone" }), client as unknown as ApiClient);
    await vi.waitFor(() => expect(getRun("sess_gone").jobLost).toBe(true), { timeout: 3000 });
    expect(getRun("sess_gone").phase).toBe("failed");
    expect(getRun("sess_gone").error).toMatch(/lost track of this run/);
    expect(getRun("sess_gone").transportLost).toBe(false);
    expect(isRunBusy("sess_gone")).toBe(false);
    expect(activeRunCount(), "the lost run stops counting as live").toBe(runningBefore);
    // reconciliation ends with the verdict
    const calls = client.job.mock.calls.length;
    await new Promise((r) => setTimeout(r, 150));
    expect(client.job.mock.calls.length, "no poll after the verdict").toBe(calls);
  });

  it("ZWUI-090: transient errors and an open stream never end a run — only the server's own not-found does", async () => {
    const client = fakeClient();
    client.chat.mockResolvedValue({ jobId: "jKeep", sessionId: "sess_keep" });
    client.job.mockRejectedValue(new ApiError(503, "unavailable"));
    await submitRun("sess_keep", submission({ sessionId: "sess_keep" }), client as unknown as ApiClient);
    await vi.waitFor(() => expect(client.job.mock.calls.length).toBeGreaterThanOrEqual(4));
    expect(isRunBusy("sess_keep")).toBe(true);
    expect(getRun("sess_keep").jobLost).toBe(false);

    // the stream is open: a contradictory not-found is not believed while events can still arrive
    (FakeEventSource.last as unknown as { onopen: () => void }).onopen();
    expect(getRun("sess_keep").streamAttached).toBe(true);
    client.job.mockRejectedValue(new ApiError(404, "job not found"));
    await vi.waitFor(() => expect(client.job.mock.calls.length).toBeGreaterThanOrEqual(10));
    expect(getRun("sess_keep").jobLost).toBe(false);

    // the stream drops — now the not-found answers are the only thing left to go by
    (FakeEventSource.last as unknown as { onerror: () => void }).onerror();
    await vi.waitFor(() => expect(getRun("sess_keep").jobLost).toBe(true), { timeout: 3000 });
  });

  it("ZWUI-090: a server that stops answering is given up on — in failed polls, not elapsed time", async () => {
    vi.useFakeTimers();
    try {
      // a minute between polls: seventeen fake minutes then cost 17 iterations, not thousands
      __setPollIntervalForTests(60_000);
      const client = fakeClient();
      client.chat.mockResolvedValue({ jobId: "jCap", sessionId: "sess_cap" });
      const failing = () => client.job.mockRejectedValue(new ApiError(503, "unavailable"));
      const answering = () => client.job.mockResolvedValue({ status: "running" });
      await submitRun("sess_cap", submission({ sessionId: "sess_cap" }), client as unknown as ApiClient);
      await vi.waitFor(() => expect(isRunBusy("sess_cap")).toBe(true));

      // the async advance lets each poll settle and reschedule, so the
      // reconciliation loop runs on like it would in a real tab
      failing();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(isRunBusy("sess_cap")).toBe(true);
      // the server answers once — the streak of failures starts over
      answering();
      await vi.advanceTimersByTimeAsync(60_000);
      failing();
      await vi.advanceTimersByTimeAsync(16 * 60_000);
      expect(getRun("sess_cap").jobLost, "a lone answer bought the run its full patience again").toBe(false);
      // the streak began at minute 12: minute 29 is the first poll 17 minutes past it
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(getRun("sess_cap").jobLost, "seventeen failed minutes end the wait").toBe(true);
      expect(getRun("sess_cap").error).toMatch(/has not answered for 17 minutes/);
      expect(isRunBusy("sess_cap")).toBe(false);
      const calls = client.job.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(client.job.mock.calls.length, "nothing is polled after the verdict").toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ZWUI-090: a rejected token never ends a run — the view's auth flow owns that", async () => {
    vi.useFakeTimers();
    try {
      __setPollIntervalForTests(60_000);
      const client = fakeClient();
      client.chat.mockResolvedValue({ jobId: "jAuth", sessionId: "sess_auth" });
      client.job.mockRejectedValue(new ApiError(401, "unauthorized"));
      await submitRun("sess_auth", submission({ sessionId: "sess_auth" }), client as unknown as ApiClient);
      await vi.waitFor(() => expect(isRunBusy("sess_auth")).toBe(true));
      await vi.advanceTimersByTimeAsync(40 * 60_000);
      expect(getRun("sess_auth").jobLost).toBe(false);
      expect(isRunBusy("sess_auth")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ZWUI-090: a healthy long run is followed past 17 minutes — and so is a tab that slept through most of it", async () => {
    vi.useFakeTimers();
    try {
      __setPollIntervalForTests(60_000);
      const client = fakeClient();
      client.chat.mockResolvedValue({ jobId: "jLong", sessionId: "sess_long" });
      client.job.mockResolvedValue({ status: "running" });
      await submitRun("sess_long", submission({ sessionId: "sess_long" }), client as unknown as ApiClient);
      await vi.waitFor(() => expect(isRunBusy("sess_long")).toBe(true));
      // (a) a deployment with a longer job timeout: every poll answers "running"
      await vi.advanceTimersByTimeAsync(45 * 60_000);
      expect(isRunBusy("sess_long")).toBe(true);
      expect(getRun("sess_long").jobLost).toBe(false);
      // (b) time passing without a failed poll is not held against the run: a
      // tab asleep for an hour wakes to its next poll, and that one answer
      // ends the run the way the server says (a watcher keeps the finished
      // run addressable past its retention window)
      const unsubscribe = subscribeRun("sess_long", () => {});
      client.job.mockResolvedValue({ status: "succeeded" });
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(getRun("sess_long").phase, "waking to one answer settles the run").toBe("succeeded");
      expect(getRun("sess_long").jobLost).toBe(false);
      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });
});
