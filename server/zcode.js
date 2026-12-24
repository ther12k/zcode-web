// Spawns the ZCode CLI in headless mode and manages chat jobs.
//
// Each chat message runs:
//   node <ZCODE_CLI_ENTRY> --prompt <text> --output-format stream-json \
//        --cwd <projectDir> --mode <mode> [--resume <sessionId>]
//
// The CLI prints one JSON event per line (envelope:
// {eventId, payload, seq, sessionId, timestamp, traceId, turnId, type}) and
// persists every turn into <ZCODE_HOME>/cli/db/db.sqlite, which is the same
// store the ZCode Desktop app reads.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { AgentHostRegistry } from "./agent-host.mjs";
import { RealtimeBus } from "./realtime.js";
import { modeFields } from "./permission-mode.mjs";

export const config = {
  cliEntry: process.env.ZCODE_CLI_ENTRY || "/opt/zcode/zcode.cjs",
  // Executable used to launch the CLI child process. Defaults to the current
  // runtime (Node today). A Bun-hosted server MUST set ZCODE_CLI_NODE to an
  // approved Node >= 24 path — launching zcode.cjs under Bun is unsupported.
  cliNode: (process.env.ZCODE_CLI_NODE || "").trim() || process.execPath,
  zcodeHome: process.env.ZCODE_HOME || join(homedir(), ".zcode"),
  jobTimeoutMs: Number(process.env.ZCODE_JOB_TIMEOUT_MS || 15 * 60_000),
  // how long a terminal job stays addressable for status + SSE replay
  jobRetentionMs: Number(process.env.ZCODE_JOB_RETENTION_MS || 30 * 60_000),
  maxJobs: Number(process.env.ZCODE_MAX_JOBS || 3),
  maxUploadBytes: Number(process.env.ZCODE_MAX_UPLOAD_BYTES || 15 * 1024 * 1024),
  allowedModes: (process.env.ZCODE_ALLOWED_MODES || "plan,build,edit,yolo")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  // Execution engine (Path 2): "prompt" = one-shot CLI per message (default),
  // "agent" = long-lived agent-server per cwd with native session/stop
  // cancellation. Attachment jobs always use the prompt engine (--attach is
  // a prompt-mode flag; the protocol attachment surface is not wired yet).
  bridgeEngine: (process.env.ZCODE_BRIDGE_ENGINE || "prompt").trim(),
};

export function uploadsDir() {
  return join(config.zcodeHome, "uploads");
}

export function cliRuntimeStatus() {
  return {
    executable: config.cliNode,
    present: existsSync(config.cliNode),
    isExplicit: Boolean((process.env.ZCODE_CLI_NODE || "").trim()),
  };
}

export function cliStatus() {
  return {
    entry: config.cliEntry,
    engine: config.bridgeEngine,
    present: existsSync(config.cliEntry),
    dbPath: join(config.zcodeHome, "cli", "db", "db.sqlite"),
    dbPresent: existsSync(join(config.zcodeHome, "cli", "db", "db.sqlite")),
    configPath: join(config.zcodeHome, "cli", "config.json"),
  };
}

class Job {
  constructor(opts) {
    this.id = randomUUID();
    this.cwd = opts.cwd;
    this.mode = opts.mode;
    this.resumeSessionId = opts.sessionId || null;
    this.sessionId = opts.sessionId || null; // first event updates it for new chats
    // Dot round3 P2: the queue owner is preserved SEPARATELY from the
    // (possibly replaced) session identity. A consented follow-up to a
    // missing session runs under a NEW sessionId, but sends queued behind
    // it were addressed to the OLD id — completion must settle/drain the
    // old owner's FIFO, not the replacement's.
    this.queueOwnerSessionId = opts.sessionId || null;
    this.confirmNewSession = opts.confirmNewSession === true;
    this.text = opts.text;
    this.requestId = opts.requestId || null;
    // ZWUI-101: the explicit per-send choice, kept on the job so queued
    // chips + status can show exactly what will run (never silently the
    // session's previous model)
    this.modelRef = opts.model || null;
    this.reasoningLevel = opts.reasoningLevel || null;
    // Dot round5 P2: authorized attachment refs ride on the job so a
    // SESSION_REPLACED failed card can retry/restore WITH its files
    this.attachments = [...(opts.attachments || [])];
    this.onTerminal = null;
    this.lines = [];
    this.subscribers = new Set();
    // ZWUI-007: immutable status state machine
    // queued -> running -> stopping -> (succeeded | failed | cancelled | timeout)
    this.status = "queued";
    this.timedOut = false;
    this.cancelRequested = false;
    this.killSignal = null;
    this.hasTurnFailed = false;
    this.resultType = null;
    this.createdAt = Date.now();
    this.startedAt = null;
    this.finishedAt = null;
    this.exitCode = null;
    this.error = null;
    this.stderrTail = "";
  }

  setStatus(next) {
    // once terminal, status is immutable
    if (TERMINAL.has(this.status)) return;
    this.status = next;
    if (next === "running" && !this.startedAt) this.startedAt = Date.now();
    if (TERMINAL.has(next)) {
      this.finishedAt = Date.now();
      const cb = this.onTerminal; this.onTerminal = null;
      if (cb) { try { cb(this); } catch { /* terminal hooks must not break settle */ } }
    }
  }

  publish(event) {
    for (const sub of this.subscribers) {
      try {
        sub(event);
      } catch {
        // a dead SSE subscriber must not break the job
      }
    }
  }
}

const TERMINAL = new Set(["succeeded", "failed", "cancelled", "timeout"]);

// ZWUI-072: signal the whole process group (POSIX — spawn runs detached) so
// tool subprocesses die with the CLI. Falls back to the direct child when
// the group is gone or on platforms without negative-PID signals.
function killTree(proc, signal) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    if (process.platform !== "win32" && proc.pid) process.kill(-proc.pid, signal);
    else proc.kill(signal);
  } catch {
    try {
      proc.kill(signal);
    } catch { /* already gone */ }
  }
}

function requestFingerprint({ text, sessionId, cwd, mode, model, reasoningLevel, attachments, confirmNewSession }) {
  return JSON.stringify({
    text: String(text || "").trim(),
    sessionId: sessionId || null,
    cwd: cwd || null,
    mode: mode || null,
    model: model || null,
    reasoningLevel: reasoningLevel || null,
    attachments: (attachments || []).map(String).sort(),
    // Dot round3 P2: replacement consent is part of the payload identity —
    // confirming a missing-session send and retrying under the SAME key
    // must conflict (409), never silently replay the unconfirmed held job;
    // an authorized retry uses a new key. Normalized to a strict boolean
    // so omitted/false/"true" all fingerprint identically.
    confirmNewSession: confirmNewSession === true,
  });
}

/** Dot round7+8 P2: retry target directory is FAIL-CLOSED — only the
 *  server-resolved replacement session row counts, and its stored
 *  directory must itself validate: non-blank, absolute, existing
 *  directory, canonical (realpath) inside an allowed root. Missing
 *  row, lookup error, blank/relative/missing/outside-roots directory
 *  all reject pre-dispatch; never fall back to card.cwd and never
 *  remap an outside path into the workspace (safeCwd's relative-name
 *  reinterpretation must not apply to a stored directory). */
export function retryTargetDirectory(card, store, allowedRoots) {
  const fail = () => { throw Object.assign(new Error("replacement session directory unavailable — retry not sent"), { status: 409, code: "TARGET_CONTEXT_UNAVAILABLE" }); };
  if (!card?.replacementSessionId) fail();
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) fail();
  let repl;
  try { repl = store.get(card.replacementSessionId); } catch { fail(); }
  const stored = repl?.directory;
  if (typeof stored !== "string" || !stored.trim() || stored !== stored.trim()) fail();
  if (!isAbsolute(stored)) fail();
  let canonical;
  try {
    canonical = realpathSync(stored);
    if (!statSync(canonical).isDirectory()) fail();
  } catch (e) {
    if (e?.code === "TARGET_CONTEXT_UNAVAILABLE") throw e;
    fail();
  }
  const inside = allowedRoots.some((root) => {
    let realRoot;
    try { realRoot = realpathSync(String(root)); } catch { realRoot = resolve(String(root)); }
    return canonical === realRoot || canonical.startsWith(realRoot + sep);
  });
  if (!inside) fail();
  return canonical;
}

export class JobManager {
  constructor() {
    this.jobs = new Map();
    // ZWUI-007: requestId -> { job, fingerprint } for idempotent submission
    this.byRequest = new Map();
    // Same-session active concurrency lock: sessionId -> job
    this.bySession = new Map();
    // ZWUI-101: per-session FIFO of sends accepted while a turn is running.
    // Server-side (not tab state) so queued messages survive refresh and
    // are visible to every viewer; dispatched in order on terminal.
    this.sessionQueues = new Map(); // sessionId -> [{ job, opts }]
    // Dot round4 P2: queued sends settled SESSION_REPLACED stay visible as
    // failed prompt cards for viewers of the OLD session (the prompt has no
    // transcript entry there) until the user explicitly restores/dismisses
    // or the retention window passes. sessionId -> [card], oldest first.
    this.failedQueued = new Map();
    // ZWUI-104: one realtime bus for every session/job/queue transition,
    // so any open web view follows live instead of polling (see realtime.js)
    this.realtime = new RealtimeBus();
    // ZWUI-008: bounded replay buffers per job (SSE v2 Last-Event-ID)
    this.replayMax = Number(process.env.ZCODE_SSE_REPLAY_MAX || 4000);
    // Path 2: cwd -> agent-server host (lazily created — a registry at boot
    // would spawn processes even when every job uses the prompt engine)
    this.agentHosts = null;
    if (config.bridgeEngine === "agent") {
      this.agentHosts = new AgentHostRegistry({
        cliNode: config.cliNode,
        cliEntry: config.cliEntry,
        zcodeHome: config.zcodeHome,
        log: (m) => console.log(m),
      });
      // best-effort host shutdown (the prompt engine has no long-lived
      // children; graceful-request drain is the separate cleanup branch)
      const shutdown = () => { try { this.agentHosts?.shutdownAll(2000); } catch {} };
      process.once("SIGTERM", shutdown);
      process.once("SIGINT", shutdown);
    }
  }

  get activeCount() {
    let n = 0;
    for (const job of this.jobs.values()) if (!TERMINAL.has(job.status) && job.status !== "queued") n++;
    return n;
  }

  get(jobId) {
    return this.jobs.get(jobId) || null;
  }

  // Active (non-terminal) job currently running for a session, if any.
  // Used by /api/sessions/:id so a reloaded browser can adopt the live
  // run instead of falling back to a polling-only "working" state.
  activeJobForSession(sessionId) {
    if (!sessionId) return null;
    const job = this.bySession.get(sessionId);
    return job && !TERMINAL.has(job.status) ? job : null;
  }

  // The most recent job for a session REGARDLESS of status. The store's
  // runActive heuristic reads the newest message's time.completed — a turn
  // cancelled mid-stream leaves that null and looks busy for the recency
  // window. The registry's terminal verdict is authoritative over it.
  // After the retention window the entry is a COMPACT terminal record
  // (status/finishedAt + session descriptor), not a Job.
  lastJobForSession(sessionId) {
    if (!sessionId) return null;
    return this.bySession.get(sessionId) ?? null;
  }

  /** ZWUI-101: queued sends for a session, oldest first, for UI chips. */
  queueForSession(sessionId) {
    const q = this.sessionQueues.get(sessionId) || [];
    return q.map((e, i) => ({
      jobId: e.job.id,
      status: e.job.status,
      position: i + 1,
      text: String(e.job.text || "").slice(0, 200),
      model: e.job.modelRef,
      ...modeFields(e.job.mode),
      reasoningLevel: e.job.reasoningLevel,
      createdAt: e.job.createdAt,
    }));
  }

  /** Dot round4 P2: failed queued prompt cards for a session (oldest
   *  first) — a viewer opening/refreshing the old session still sees the
   *  unsent prompt and can explicitly restore or dismiss it. */
  failedForSession(sessionId) {
    return (this.failedQueued.get(sessionId) || []).map((c) => ({ ...c }));
  }

  /** Explicit user decision on a failed card (restored to composer or
   *  dismissed): remove it so no viewer keeps seeing a decided prompt. */
  dismissFailedQueued(jobId) {
    for (const [sessionId, cards] of this.failedQueued) {
      const i = cards.findIndex((c) => c.jobId === jobId);
      if (i === -1) continue;
      cards.splice(i, 1);
      if (!cards.length) this.failedQueued.delete(sessionId);
      this.emitQueue(sessionId);
      return true;
    }
    return false;
  }

  /** Dot round6 P2: a pre-accept retry rejection (missing attachment,
   *  cwd mismatch) is recorded ON the card and broadcast — never a
   *  silent no-op; no retry job is started and the card is retained. */
  /** Dot round7 P2: the card's active (or succeeded) retry attempt, if
   *  any — resolved BEFORE pre-accept validation so a second viewer's
   *  rejected request replays/preserves it instead of clearing it. */
  activeRetryFor(jobId) {
    const card = this.findFailedCard(jobId);
    if (!card?.retryJobId) return null;
    const job = this.jobs.get(card.retryJobId);
    if (job && (!TERMINAL.has(job.status) || job.status === "succeeded")) return { job, card: { ...card } };
    return null;
  }

  noteFailedCardRejection(jobId, status, error) {
    const card = this.findFailedCard(jobId);
    if (!card) return null;
    // Dot round7 P2: a rejection must never clear another viewer's
    // ACTIVE retry attempt — ownership/status stay linked.
    if (this.activeRetryFor(jobId)) return { ...card };
    card.retryJobId = null;
    card.retryStatus = status;
    card.retryError = error;
    this.emitQueue(card.sessionId);
    return { ...card };
  }

  findFailedCard(jobId) {
    for (const cards of this.failedQueued.values()) {
      const card = cards.find((c) => c.jobId === jobId);
      if (card) return card;
    }
    return null;
  }

  /** Dot round5 P2: retry a failed card IDEMPOTENTLY per failed-job
   *  identity — two viewers (or a double-click) get the SAME retry job,
   *  never two turns. The card is retained while the retry runs and if
   *  it terminally fails (202 acceptance is not delivery); only a
   *  succeeded retry (or explicit dismiss/restore) clears it. A retry
   *  after a terminal failure is a new attempt under a new request id. */
  retryFailedQueued(jobId, { cwd, mode, model, reasoningLevel, modelApiKey, modelBaseUrl } = {}) {
    const card = this.findFailedCard(jobId);
    if (!card) return null;
    if (!card.replacementSessionId) {
      throw Object.assign(new Error("failed card has no replacement session to retry into"), { status: 409, code: "NO_REPLACEMENT_SESSION" });
    }
    if (card.retryJobId) {
      const existing = this.jobs.get(card.retryJobId);
      if (existing && !TERMINAL.has(existing.status)) return { job: existing, replayed: true, card: { ...card } };
      if (existing?.status === "succeeded") return { job: existing, replayed: true, card: { ...card } };
      card.retryJobId = null; // terminal failure: card retained, new attempt allowed
    }
    card.retryAttempt = (card.retryAttempt || 0) + 1;
    const { job, queued, position } = this.start({
      text: card.text,
      sessionId: card.replacementSessionId,
      cwd: cwd || card.cwd,
      mode: mode || card.mode,
      model: model ?? card.model,
      reasoningLevel: reasoningLevel ?? card.reasoningLevel,
      modelApiKey, modelBaseUrl,
      attachments: [...(card.attachments || [])],
      requestId: `failed-retry:${jobId}:${card.retryAttempt}`,
    });
    card.retryJobId = job.id;
    card.retryStatus = job.status;
    card.retryError = null;
    job.onTerminal = (done) => {
      if (done.status === "succeeded") { this.dismissFailedQueued(jobId); return; }
      const c = this.findFailedCard(jobId);
      if (!c) return;
      c.retryJobId = null;
      c.retryStatus = done.status;
      c.retryError = done.error || `retry ${done.status}`;
      this.emitQueue(c.sessionId);
    };
    if (TERMINAL.has(job.status)) job.onTerminal?.(job);
    this.emitQueue(card.sessionId);
    return { job, replayed: false, queued: !!queued, position, card: { ...card } };
  }

  /** ZWUI-104: publish a job lifecycle event on the realtime bus. */
  emitJob(type, job, extra = {}) {
    this.realtime.publish(type, {
      sessionId: job.sessionId || job.resumeSessionId || null,
      jobId: job.id,
      status: job.status,
      model: job.modelRef,
      mode: job.mode,
      reasoningLevel: job.reasoningLevel,
      ...extra,
    });
  }

  /** ZWUI-104: queue snapshot event — chips/panel/badge reconcile from it. */
  emitQueue(sessionId) {
    if (!sessionId) return;
    this.realtime.publish("queue.changed", {
      sessionId,
      queue: this.queueForSession(sessionId),
      failedQueue: this.failedForSession(sessionId),
    });
  }

  /** Edit a still-queued send in place; its original POST identity is unchanged. */
  editQueued(jobId, { text, mode }) {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== "queued") return null;
    const q = this.sessionQueues.get(job.sessionId) || [];
    const entry = q.find((e) => e.job.id === jobId);
    if (!entry) return null;
    if (text !== undefined) job.text = entry.opts.text = text;
    if (mode !== undefined) job.mode = entry.opts.mode = mode;
    this.emitQueue(job.sessionId);
    return this.queueForSession(job.sessionId);
  }

  /** Dispatch the next queued send for a session whose active job ended. */
  dispatchNext(sessionId) {
    if (!sessionId) return;
    const q = this.sessionQueues.get(sessionId);
    if (!q || !q.length) return;
    const active = this.bySession.get(sessionId);
    if (active && !TERMINAL.has(active.status)) return;
    const next = q.shift();
    if (!q.length) this.sessionQueues.delete(sessionId);
    try {
      this.launch(next.job, next.opts);
    } catch (e) {
      next.job.error = e?.message || String(e);
      next.job.setStatus("failed");
      this.dispatchNext(sessionId);
    }
  }

  /** Dot round3 P2: a consented send replaced its missing session with a
   *  new one. Sends queued under the OLD owner were addressed to that old
   *  chat — they must not sit queued indefinitely (completion drains the
   *  replacement id) and must not be forwarded into the new chat without
   *  their OWN replacement consent. Unconsented entries settle visibly as
   *  failed (terminal done event + realtime + queue snapshot); entries
   *  carrying their own confirmNewSession stay queued under the old owner
   *  and dispatchNext(owner) launches them on completion, where they
   *  create their own replacement. Returns how many settled. */
  settleReplacedQueue(ownerSessionId, replacementSessionId) {
    if (!ownerSessionId || ownerSessionId === replacementSessionId) return 0;
    const q = this.sessionQueues.get(ownerSessionId);
    if (!q || !q.length) return 0;
    const keep = [];
    let settled = 0;
    for (const entry of q) {
      if (entry.opts?.confirmNewSession === true) {
        keep.push(entry);
        continue;
      }
      const job = entry.job;
      if (TERMINAL.has(job.status)) continue;
      job.error =
        `Session ${ownerSessionId} no longer exists and was replaced by a new chat; ` +
        "this queued message was not forwarded to the new chat. Resend it there if still wanted.";
      job.setStatus("failed");
      const done = {
        kind: "done",
        id: (job.lines[job.lines.length - 1]?.id || 0) + 1,
        exitCode: null,
        error: job.error,
        sessionId: ownerSessionId,
        replacementSessionId: replacementSessionId || null,
        status: job.status,
        timedOut: false,
        cancelRequested: false,
        killSignal: null,
        code: "SESSION_REPLACED",
      };
      job.lines.push(done);
      job.publish(done);
      // Dot round4 P2: preserve the unsent prompt as a visible failed card
      // for viewers of the old session — the queue chip disappearing with
      // no transcript entry read as silent loss. The card (and the realtime
      // event) carry the full text so the user can explicitly restore it
      // to the composer; nothing is forwarded automatically.
      const card = {
        jobId: job.id,
        sessionId: ownerSessionId,
        replacementSessionId: replacementSessionId || null,
        code: "SESSION_REPLACED",
        text: String(job.text || ""),
        model: job.modelRef,
        mode: job.mode,
        reasoningLevel: job.reasoningLevel,
        attachments: [...(job.attachments || entry.opts?.attachments || [])],
        cwd: job.cwd,
        retryJobId: null,
        retryStatus: null,
        retryError: null,
        retryAttempt: 0,
        error: job.error,
        createdAt: job.createdAt,
        failedAt: Date.now(),
      };
      const cards = this.failedQueued.get(ownerSessionId) || [];
      cards.push(card);
      while (cards.length > 20) cards.shift();
      this.failedQueued.set(ownerSessionId, cards);
      setTimeout(() => this.dismissFailedQueued(job.id), config.jobRetentionMs).unref();
      this.emitJob("job.done", job, {
        exitCode: null,
        code: "SESSION_REPLACED",
        error: job.error,
        text: card.text,
        attachments: card.attachments,
        replacementSessionId: card.replacementSessionId,
      });
      setTimeout(() => this.evictJob(job), config.jobRetentionMs).unref();
      settled++;
    }
    if (keep.length) this.sessionQueues.set(ownerSessionId, keep);
    else this.sessionQueues.delete(ownerSessionId);
    if (settled) this.emitQueue(ownerSessionId);
    return settled;
  }

  /** Terminal drain for BOTH identities: the replacement session's FIFO
   *  and the preserved queue owner's (settling unconsented old entries,
   *  dispatching consented ones under their own authorization). */
  drainQueuesAfterTerminal(job) {
    const owner = job.queueOwnerSessionId;
    if (owner && owner !== job.sessionId) {
      this.settleReplacedQueue(owner, job.sessionId);
      this.dispatchNext(owner);
    }
    this.dispatchNext(job.sessionId);
  }

  findByIdempotencyKey(requestId, payload) {
    if (!requestId) return null;
    const entry = this.byRequest.get(requestId);
    if (!entry) return null;
    if (payload) {
      const fp = requestFingerprint(payload);
      if (entry.fingerprint && entry.fingerprint !== fp) {
        const err = new Error("Idempotency conflict: same request id with different payload");
        err.status = 409;
        err.code = "IDEMPOTENCY_CONFLICT";
        throw err;
      }
    }
    return entry.job;
  }

  start({ text, sessionId, cwd, mode, model, reasoningLevel, modelApiKey, modelBaseUrl, attachments, requestId, confirmNewSession }) {
    // idempotent resubmission returns the original job (or rejects on conflict)
    const fp = requestId ? requestFingerprint({ text, sessionId, cwd, mode, model, reasoningLevel, attachments, confirmNewSession }) : null;
    if (requestId) {
      const existing = this.byRequest.get(requestId);
      if (existing) {
        if (existing.fingerprint && existing.fingerprint !== fp) {
          const err = new Error("Idempotency conflict: same request id with different payload");
          err.status = 409;
          err.code = "IDEMPOTENCY_CONFLICT";
          throw err;
        }
        return { job: existing.job, replayed: true };
      }
    }
    if (!existsSync(config.cliEntry)) {
      throw Object.assign(new Error("ZCode CLI bundle not found at " + config.cliEntry), { status: 503 });
    }
    if (!config.allowedModes.includes(mode)) {
      throw Object.assign(new Error(`Mode "${mode}" not allowed`), { status: 400 });
    }
    const job = new Job({ text, sessionId, cwd, mode, requestId, model, reasoningLevel, confirmNewSession, attachments });
    if (requestId) this.byRequest.set(requestId, { job, fingerprint: fp });
    this.jobs.set(job.id, job);
    // ZWUI-101: a send while this session's turn is running is ACCEPTED
    // into the server-side FIFO (visible + refresh-persistent), not a 409
    // the sender cannot see. It launches when the active job terminates.
    if (sessionId) {
      const activeSessionJob = this.bySession.get(sessionId);
      if (activeSessionJob && !TERMINAL.has(activeSessionJob.status)) {
        const q = this.sessionQueues.get(sessionId) || [];
        q.push({ job, opts: { text, sessionId, cwd, mode, model, reasoningLevel, modelApiKey, modelBaseUrl, attachments, requestId, confirmNewSession } });
        this.sessionQueues.set(sessionId, q);
        this.emitJob("job.queued", job, { position: q.length, text: String(text || "").slice(0, 200) });
        this.emitQueue(sessionId);
        return { job, replayed: false, queued: true, position: q.length };
      }
    }
    if (this.activeCount >= config.maxJobs) {
      this.jobs.delete(job.id);
      if (requestId) this.byRequest.delete(requestId);
      throw Object.assign(new Error("Too many running jobs, try again shortly"), { status: 429 });
    }
    if (sessionId) this.bySession.set(sessionId, job);
    return this.launch(job, { text, sessionId, cwd, mode, model, reasoningLevel, modelApiKey, modelBaseUrl, attachments, requestId, confirmNewSession });
  }

  /** Launch an accepted job now (immediate send or dequeued FIFO entry). */
  launch(job, { text, sessionId, cwd, mode, model, reasoningLevel, modelApiKey, modelBaseUrl, attachments, confirmNewSession }) {
    if (sessionId) this.bySession.set(sessionId, job);
    // ZWUI-104: dequeued/immediate start is a live transition; the queue
    // snapshot right after shows the remaining FIFO positions
    queueMicrotask(() => {
      this.emitJob("job.started", job, { text: String(text || "").slice(0, 200) });
      this.emitQueue(job.sessionId || sessionId);
    });

    // Path 2: long-lived agent-server engine with native cancellation.
    // Attachment jobs stay on the prompt engine (--attach is prompt-only).
    if (this.agentHosts && !(attachments || []).length) {
      // async on purpose: the API returns 202 immediately and the SSE stream
      // carries session events once the host is up; setup failures terminate
      // the job through the same terminal-event contract as the prompt path
      this.startAgentJob(job, { text, mode, model, reasoningLevel, confirmNewSession: confirmNewSession === true });
      this.jobs.set(job.id, job);
      job.setStatus("running");
      return { job, replayed: false };
    }

    const args = [
      config.cliEntry,
      "--prompt", text,
      "--output-format", "stream-json",
      "--cwd", cwd,
      "--mode", mode,
    ];
    if (sessionId) args.push("--resume", sessionId);
    for (const p of attachments || []) args.push("--attach", p);

    const proc = spawn(config.cliNode, args, {
      cwd,
      // own process group on POSIX (ZWUI-072): cancellation and timeout can
      // then signal the whole tree — the CLI shells out to tools whose
      // grandchildren would otherwise survive a kill of the direct child
      detached: process.platform !== "win32",
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "",
        // ZCODE_MODEL overrides the run's model, but the env-sourced provider
        // entry shadows the one in config.json — its API key AND baseURL must
        // ride along via env or the turn fails (provider_not_configured /
        // wrong endpoint auth).
        ...(model
          ? {
              ZCODE_MODEL: reasoningLevel ? `${model}$${reasoningLevel}` : model,
              ...(modelApiKey ? { ZCODE_API_KEY: modelApiKey } : {}),
              ...(modelBaseUrl ? { ZCODE_BASE_URL: modelBaseUrl } : {}),
            }
          : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    job.proc = proc;

    // ZWUI-008: numbered event stream for Last-Event-ID replay (bounded)
    let lastEventId = 0;
    const record = (event) => {
      event.id = ++lastEventId;
      job.lines.push(event);
      if (job.lines.length > this.replayMax) {
        job.lines.shift();
      }
      job.publish(event);
      // ZWUI-104: mirror onto the global bus as a compact summary (the
      // per-job SSE keeps the full line; the bus carries type + tokens)
      if (event.kind === "done") {
        this.emitJob("job.done", job, { exitCode: event.exitCode ?? null });
        this.emitQueue(job.sessionId);
      } else if (event.kind === "line") {
        const line = event.line || {};
        const usage = line.payload?.usage || line.payload?.tokens || null;
        this.emitJob("job.event", job, {
          lineType: line.type || null,
          ...(usage ? { tokens: usage.total ?? usage.totalTokens ?? null } : {}),
        });
      }
      return event;
    };

    // ZWUI-072: streaming UTF-8 decode — naively concatenating chunks splits
    // multibyte characters at chunk boundaries and corrupts the JSONL
    const decoder = new StringDecoder("utf8");
    const handleLine = (line) => {
      if (!line) return;
      let parsed = null;
      try {
        parsed = JSON.parse(line);
      } catch {
        parsed = { raw: line };
      }
      if (parsed.sessionId && !job.sessionId) {
        job.sessionId = parsed.sessionId;
        this.bySession.set(job.sessionId, job);
      }
      if (parsed.type === "turn.failed") {
        job.hasTurnFailed = true;
        if (parsed.payload?.error?.message) job.error = String(parsed.payload.error.message);
        else if (parsed.payload?.error) job.error = String(parsed.payload.error);
      }
      record({ kind: "line", line: parsed });
    };
    let stdoutBuf = "";
    proc.stdout.on("data", (chunk) => {
      stdoutBuf += decoder.write(chunk);
      let nl;
      while ((nl = stdoutBuf.indexOf("\n")) !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        handleLine(line);
      }
    });
    proc.stdout.on("end", () => {
      // flush the decoder tail and any final unterminated line
      stdoutBuf += decoder.end();
      handleLine(stdoutBuf.trim());
      stdoutBuf = "";
    });

    let stderrBuf = "";
    proc.stderr.on("data", (chunk) => {
      stderrBuf += chunk;
      job.stderrTail = stderrBuf.slice(-4000);
    });

    const finish = (exitCode, error) => {
      if (TERMINAL.has(job.status)) return;
      job.finishedAt = Date.now();
      // bySession KEEPS the terminal verdict (for BOTH fresh and resumed
      // runs — resumeSessionId and sessionId are the same identity on a
      // resume, so deleting "the resume entry" deletes the verdict itself).
      // The detail/list routes read it to override the store's runActive
      // heuristic: a turn cancelled mid-stream leaves the newest message's
      // time.completed null and would otherwise look busy for the whole
      // recency window. Replacement is guarded so a newer job's entry is
      // never clobbered.
      job.exitCode = exitCode;
      job.error = error ? String(error) : (job.hasTurnFailed && !job.error ? "turn failed" : job.error);
      if (job.status === "stopping") {
        job.setStatus("cancelled");
      } else if (job.timedOut) {
        job.setStatus("timeout");
      } else if (error || job.hasTurnFailed || exitCode !== 0) {
        job.setStatus("failed");
      } else {
        job.setStatus("succeeded");
      }
      // ZWUI-040: the terminal event carries the AUTHORITATIVE job status —
      // the browser must not re-derive cancelled/failed/succeeded from
      // exitCode and error (a cancelled run closes with exitCode null and
      // a graceful post-cancel exit can be 0; both are still cancelled)
      record({
        kind: "done",
        exitCode,
        error: job.error,
        sessionId: job.sessionId,
        stderrTail: job.stderrTail,
        status: job.status,
        timedOut: job.timedOut,
        cancelRequested: job.cancelRequested,
        killSignal: job.killSignal,
      });
      clearTimeout(timer);
      // terminal jobs stay addressable (status + replay) for a window; the
      // session map only keeps a SMALL terminal record afterwards so replay
      // buffers and process references cannot accumulate per session. The
      // record carries the session DESCRIPTOR (title text, cwd, createdAt)
      // because the synthetic session-detail path serves web-only sessions
      // from it after expiry. Full-job retention is bounded by this window;
      // terminal-record cardinality itself is still unbounded — any future
      // eviction policy must preserve reconciliation, not silently restore
      // false busy states.
      setTimeout(() => this.evictJob(job), config.jobRetentionMs).unref();
      this.drainQueuesAfterTerminal(job);
    };

    const timer = setTimeout(() => {
      if (!TERMINAL.has(job.status)) {
        job.timedOut = true;
        record({ kind: "timeout" });
        killTree(proc, "SIGKILL");
      }
    }, config.jobTimeoutMs);
    timer.unref();

    proc.on("error", (err) => finish(null, err));
    proc.on("close", (code, signal) => {
      if (signal) job.killSignal = signal;
      if (job.timedOut) finish(code, null);
      else finish(code);
    });

    // live → running (single transition; errors surface via finish)
    job.setStatus("running");
    this.jobs.set(job.id, job);
    return { job, replayed: false };
  }

  // ---- Path 2: agent-server engine --------------------------------------
  //
  // One TURN per job, executed on a long-lived per-cwd agent-server via the
  // ZCode Protocol. session/event notifications carry the SAME envelope shape
  // the prompt engine's stream-json lines do ({eventId,payload,seq,
  // sessionId,timestamp,type}), so they are recorded as {kind:"line"} events
  // and the SSE/ frontend contract is unchanged. Cancellation is NATIVE:
  // session/stop aborts the turn and the CLI itself tree-kills the turn's
  // tools (pinned-verified on 0.16.9) — no process kill, session stays
  // usable, host stays alive for the next message.
  async startAgentJob(job, { text, mode, model, reasoningLevel, confirmNewSession }) {
    let lastEventId = 0;
    const record = (event) => {
      event.id = ++lastEventId;
      job.lines.push(event);
      if (job.lines.length > this.replayMax) job.lines.shift();
      job.publish(event);
      // ZWUI-104: mirror onto the global bus as a compact summary (the
      // per-job SSE keeps the full line; the bus carries type + tokens)
      if (event.kind === "done") {
        this.emitJob("job.done", job, { exitCode: event.exitCode ?? null });
        this.emitQueue(job.sessionId);
      } else if (event.kind === "line") {
        const line = event.line || {};
        const usage = line.payload?.usage || line.payload?.tokens || null;
        this.emitJob("job.event", job, {
          lineType: line.type || null,
          ...(usage ? { tokens: usage.total ?? usage.totalTokens ?? null } : {}),
        });
      }
      return event;
    };

    let settled = false;
    const finishAgent = (error) => {
      if (TERMINAL.has(job.status)) return;
      job.finishedAt = Date.now();
      job.exitCode = null;
      job.error = error ? String(error) : (job.hasTurnFailed && !job.error ? "turn failed" : job.error);
      if (job.status === "stopping") job.setStatus("cancelled");
      else if (job.timedOut) job.setStatus("timeout");
      else if (error || job.hasTurnFailed || job.resultType === "error_during_execution") job.setStatus("failed");
      else job.setStatus("succeeded");
      // same authoritative terminal contract as the prompt engine (ZWUI-040)
      record({
        kind: "done",
        exitCode: null,
        error: job.error,
        sessionId: job.sessionId,
        stderrTail: job.stderrTail,
        status: job.status,
        timedOut: job.timedOut,
        cancelRequested: job.cancelRequested,
        killSignal: null,
        ...(job.resultType ? { resultType: job.resultType } : {}),
      });
      settled = true;
      this.drainQueuesAfterTerminal(job);
      clearTimeout(timeoutTimer);
      host?.listeners?.delete(listener);
      setTimeout(() => this.evictJob(job), config.jobRetentionMs).unref();
    };

    // routed notifications for THIS job's session
    let host = null;
    let modelRef = model && model.includes("/") ? model : null;
    let levelRetried = false;
    const listener = (n) => {
      if (n.method === "__host_exited") {
        if (!TERMINAL.has(job.status)) {
          finishAgent(`agent-server exited (${n.params?.code ?? n.params?.signal ?? "unknown"})`);
        }
        return;
      }
      if (n.method === "__permission_request" || n.method === "__permission_resolved"
        || n.method === "__userinput_request" || n.method === "__userinput_resolved") {
        // held interaction lifecycle from the host — surfaced as ordinary
        // stream lines so replay and live viewers see the same card state
        const p = n.params || {};
        if (p.sessionId && job.sessionId && p.sessionId !== job.sessionId) return;
        const isPerm = n.method.startsWith("__permission");
        record({
          kind: "line",
          line: {
            type: isPerm
              ? (n.method === "__permission_request" ? "permission.request" : "permission.resolved")
              : (n.method === "__userinput_request" ? "userinput.request" : "userinput.resolved"),
            sessionId: p.sessionId || job.sessionId || null,
            payload: p,
          },
        });
        return;
      }
      if (n.method !== "session/event" || !n.params) return;
      const ev = n.params;
      if (ev.sessionId && ev.sessionId !== job.sessionId) return; // other sessions on the shared host
      if (ev.type === "turn.failed") {
        job.hasTurnFailed = true;
        if (ev.payload?.error?.message) job.error = String(ev.payload.error.message);
        // self-heal the known first-turn shape: the registry demands a
        // reasoning level, and the level list only arrives on the state
        // patch that FOLLOWS this failure — wait briefly for it, resend once
        if (
          !levelRetried && modelRef && job.status === "running"
          && /reasoning level is required/i.test(String(ev.payload?.error?.message || ""))
        ) {
          levelRetried = true;
          record({ kind: "line", line: ev });
          job.hasTurnFailed = false;
          job.error = null;
          const tryResend = async () => {
            // passive cache polling alone can never recover on the real
            // wire (levels only arrive via session/read), so re-read the
            // projection explicitly; a short grace poll covers hosts whose
            // patch envelope does carry availability
            let level = host?.levelFor(job.sessionId, modelRef);
            if (!level && host) {
              level = await host.refreshLevels(job.sessionId, modelRef).catch(() => null);
            }
            if (!level) {
              const grace = Date.now() + 1000;
              while (Date.now() < grace && !host?.levelFor(job.sessionId, modelRef)) {
                await new Promise((r) => setTimeout(r, 50));
              }
              level = host?.levelFor(job.sessionId, modelRef);
            }
            if (!level || TERMINAL.has(job.status)) {
              job.hasTurnFailed = true;
              job.error = String(ev.payload?.error?.message || "turn failed");
              finishAgent(job.error);
              return;
            }
            try {
              const slash = modelRef.indexOf("/");
              await host.send(job.sessionId, job.text, {
                providerId: modelRef.slice(0, slash),
                modelId: modelRef.slice(slash + 1),
                options: { reasoningLevel: level },
              });
            } catch (e) {
              finishAgent(e?.message || String(e));
            }
          };
          tryResend();
          return;
        }
      }
      if (ev.type === "turn.completed" || ev.type === "turn.failed") {
        // per-session send lock means the terminal turn event arriving while
        // this job is active IS this job's turn; any interaction still held
        // for it is dead on the CLI side (late answers are ignored there)
        host?.sweepInteractions?.(job.sessionId, "turn ended");
        job.resultType = ev.payload?.resultType ?? null;
        if (job.status === "stopping" || ev.payload?.resultType === "cancelled") {
          // stopping → cancelled; a completed turn after a stop request is
          // still a cancelled RUN even if the CLI finished the sentence
          job.resultType = "cancelled";
        }
        record({ kind: "line", line: ev });
        finishAgent(job.hasTurnFailed ? (job.error || "turn failed") : null);
        return;
      }
      record({ kind: "line", line: ev });
    };

    const timeoutTimer = setTimeout(() => {
      if (TERMINAL.has(job.status)) return;
      job.timedOut = true;
      record({ kind: "timeout" });
      // native stop, then a bounded wait; a wedged agent must not hold the
      // job addressable forever (the host itself is reaped independently)
      host?.stop(job.sessionId).catch(() => {});
      // the stop aborts the CLI-side RPCs too — held interactions for this
      // session will never be consumed
      host?.sweepInteractions?.(job.sessionId, "job timeout");
      setTimeout(() => {
        if (!settled && !TERMINAL.has(job.status)) finishAgent("timeout waiting for turn to settle after session/stop");
      }, 8000).unref();
    }, config.jobTimeoutMs);
    timeoutTimer.unref();

    try {
      host = await this.agentHosts.acquire(job.cwd, (tail) => { job.stderrTail = tail.slice(-4000); });
      host.listeners.add(listener);
      job.agent = { host, sessionId: job.resumeSessionId };

      const { sessionId, resumed } = await host.ensureSession({ resumeId: job.resumeSessionId, mode, confirmNewSession: confirmNewSession === true });
      job.sessionId = sessionId;
      job.agent.sessionId = sessionId;
      this.bySession.set(sessionId, job);
      // Dot round3 P2: the missing session was replaced — settle sends
      // already queued under the old owner NOW (visibly, no forwarding
      // without their own consent) instead of leaving them for a
      // completion drain keyed by the replacement id. Sends arriving
      // later still queue under the old owner (bySession keeps this job
      // there until terminal) and drainQueuesAfterTerminal settles them.
      if (job.queueOwnerSessionId && sessionId !== job.queueOwnerSessionId) {
        this.settleReplacedQueue(job.queueOwnerSessionId, sessionId);
      }
      // follow-ups may change the mode (the UI sends it with every message);
      // resume keeps the session's old mode, so reconcile before sending.
      // Dot round4 P2: the cache now holds the ACTUAL runtime mode (or null
      // when unknown) — a mismatch/unknown forces setMode, and a rejected
      // transition fails the job BEFORE send instead of silently sending
      // with the prior mode's behavior (e.g. Plan ask running as Build).
      const stored = host.sessions.get(sessionId);
      if (mode && stored?.mode !== mode) {
        try {
          await host.setMode(sessionId, mode);
        } catch (e) {
          throw new Error(
            `Could not switch session to ${mode} mode (${e?.message || e}). ` +
            "Your message was NOT sent — retry sending.",
          );
        }
      }
      if (!resumed && !job.resumeSessionId) {
        record({ kind: "line", line: { type: "session.created", sessionId, payload: {} } });
      }

      if (modelRef) {
        const slash = modelRef.indexOf("/");
        const base = { providerId: modelRef.slice(0, slash), modelId: modelRef.slice(slash + 1) };
        // an explicit user choice wins; otherwise the registry demands a
        // level whenever the merged spec declares values. The create-time
        // read can race provider startup and return empty availability
        // (observed live: fresh browser chats failed their first message
        // this way) — one explicit re-read beats sending a doomed request
        let level = reasoningLevel || host.levelFor(sessionId, modelRef);
        if (!level) {
          level = await host.refreshLevels(sessionId, modelRef).catch(() => null);
        }
        await host.send(sessionId, text, level
          ? { ...base, options: { reasoningLevel: level } }
          : base);
        // if a level-requiring model still has no known level, the turn
        // fails and the listener self-heals it (see turn.failed above)
      } else {
        await host.send(sessionId, text, null);
      }
      // turn events now stream through `listener` until the terminal event
    } catch (e) {
      finishAgent(e?.message || String(e));
    }
  }

  /** Compact a session's history (context maintenance). Engine-aware:
   *  agent → protocol session/compact on the session's host (session must be
   *  idle; compaction itself runs a summarization turn inside the CLI);
   *  prompt → a regular one-shot job whose prompt text IS the /compact
   *  slash command, followed via the normal job/SSE surface. */
  async compactSession({ sessionId, cwd, instructions }) {
    if (!sessionId) throw Object.assign(new Error("sessionId is required"), { status: 400 });
    const active = this.bySession.get(sessionId);
    if (active && !TERMINAL.has(active.status)) {
      throw Object.assign(new Error("Session is busy with an active run"), { status: 409, code: "SESSION_BUSY" });
    }
    const text = instructions ? `/compact ${instructions}` : "/compact";
    if (this.agentHosts) {
      const host = await this.agentHosts.acquire(cwd);
      // strict: compacting must target THIS session — never a fresh one
      await host.ensureSession({ resumeId: sessionId, strict: true });
      const result = await host.compact(sessionId, instructions);
      return { engine: "agent", result };
    }
    const { job } = this.start({ text, sessionId, cwd, mode: "plan" });
    return { engine: "prompt", jobId: job.id };
  }

  /** Fork a session at a message boundary. Agent-engine only — the prompt
   *  engine has no fork concept. The CLI persists the child session itself
   *  (parent's directory), so it lands in the sidebar via normal listing;
   *  history is copied up to and including the boundary message. */
  async forkSession({ sessionId, cwd, messageId }) {
    if (!sessionId) throw Object.assign(new Error("sessionId is required"), { status: 400 });
    const active = this.bySession.get(sessionId);
    if (active && !TERMINAL.has(active.status)) {
      throw Object.assign(new Error("Session is busy with an active run"), { status: 409, code: "SESSION_BUSY" });
    }
    if (!this.agentHosts) {
      throw Object.assign(new Error("session fork requires the agent engine"), { status: 501, code: "ENGINE_UNSUPPORTED" });
    }
    const host = await this.agentHosts.acquire(cwd);
    // strict: forking must target THIS session — never a fresh one
    await host.ensureSession({ resumeId: sessionId, strict: true });
    try {
      const result = await host.fork(sessionId, messageId ? { kind: "message", messageId } : undefined);
      return { engine: "agent", result };
    } catch (e) {
      // the CLI's own guard fires when ANY writer (desktop, CLI) holds the
      // session — surface it as the same busy verdict our fast path returns
      if (/cannot fork/i.test(e.message || "")) {
        throw Object.assign(e, { status: 409, code: "SESSION_BUSY" });
      }
      throw e;
    }
  }

  /** Answer a held permission request from the web UI (agent engine).
   *  Echoing the chosen option's response is exactly how a legacy desktop
   *  answers on this wire; unknown requests/options are distinguishable
   *  errors (404 vs 400) for the route layer. */
  async resolvePermission({ sessionId, requestId, optionId }) {
    if (!this.agentHosts) {
      throw Object.assign(new Error("permission UI requires the agent engine"), { status: 501, code: "ENGINE_UNSUPPORTED" });
    }
    const id = String(requestId || "");
    const candidates = [];
    const active = this.bySession.get(sessionId);
    if (active?.agent?.host) candidates.push(active.agent.host);
    for (const host of this.agentHosts.hosts.values()) {
      if (!candidates.includes(host)) candidates.push(host);
    }
    for (const host of candidates) {
      if (!host.pendingPermissions?.has(id)) continue;
      const resolved = host.resolvePermission(id, optionId, sessionId);
      if (resolved === "mismatch") {
        throw Object.assign(new Error(`permission request ${id} does not belong to session ${sessionId}`), { status: 409, code: "PERMISSION_SESSION_MISMATCH" });
      }
      if (!resolved) {
        throw Object.assign(new Error(`unknown option "${optionId}" for permission request ${id}`), { status: 400, code: "BAD_PERMISSION_OPTION" });
      }
      return resolved;
    }
    throw Object.assign(new Error(`no pending permission request ${id}`), { status: 404, code: "PERMISSION_NOT_FOUND" });
  }

  /** Answer a held AskUserQuestion escalation from the web UI (agent
   *  engine). accept carries answers keyed by question text; the host
   *  forwards them as the wire content the CLI feeds back into the tool. */
  async resolveUserInput({ sessionId, requestId, action, answers, cwd }) {
    if (!this.agentHosts) {
      throw Object.assign(new Error("user input UI requires the agent engine"), { status: 501, code: "ENGINE_UNSUPPORTED" });
    }
    const id = String(requestId || "");
    const act = String(action || "");
    if (act !== "accept" && act !== "decline" && act !== "cancel") {
      throw Object.assign(new Error("action must be accept, decline, or cancel"), { status: 400, code: "BAD_REQUEST" });
    }
    const candidates = [];
    const active = this.bySession.get(sessionId);
    if (active?.agent?.host) candidates.push(active.agent.host);
    for (const host of this.agentHosts.hosts.values()) {
      if (!candidates.includes(host)) candidates.push(host);
    }
    const tryHosts = () => {
      for (const host of candidates) {
        if (!host.pendingUserInputs?.has(id)) continue;
        const resolved = host.resolveUserInput(id, act, answers, sessionId);
        if (resolved === "mismatch") {
          // exact sessionId+requestId binding: reject, settle nothing, and
          // do not fall into desktop-recovery for someone else's question
          throw Object.assign(new Error(`user input request ${id} does not belong to session ${sessionId}`), { status: 409, code: "USER_INPUT_SESSION_MISMATCH" });
        }
        if (!resolved) {
          throw Object.assign(new Error("an accepted answer needs at least one non-empty answer"), { status: 400, code: "BAD_USER_INPUT" });
        }
        return resolved;
      }
      return null;
    };
    const direct = tryHosts();
    if (direct) return direct;
    // The question may be held by the desktop app's agent-server, not one
    // of ours. Resuming + subscribing the session on our host gives the CLI
    // a chance to replay/recover the held interaction to us; if it does,
    // answer it here. If not, the desktop still owns it — say so plainly.
    if (cwd) {
      try {
        const host = await this.agentHosts.acquire(cwd);
        if (!candidates.includes(host)) candidates.push(host);
        await host.ensureSession({ resumeId: sessionId, strict: true });
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          const recovered = tryHosts();
          if (recovered) return recovered;
          await new Promise((r) => setTimeout(r, 200));
        }
      } catch (e) {
        if (e?.code === "BAD_USER_INPUT" || e?.code === "USER_INPUT_SESSION_MISMATCH") throw e;
        // recovery is best-effort; fall through to the honest 404 below
      }
    }
    throw Object.assign(new Error("This question is waiting in the ZCode desktop app — answer it there, or keep this page open and it will update once answered."), { status: 404, code: "USER_INPUT_NOT_FOUND" });
  }

  /** Read-only dynamic-workflow faces (agent engine only): runs list,
   *  artifacts of a run, board report items, and content bytes. These are
   *  journal queries — deliberately NOT busy-guarded; reading while a turn
   *  streams is the normal case (live boards). */
  #requireAgent(cwd, sessionId) {
    if (!this.agentHosts) {
      throw Object.assign(new Error("workflow artifacts require the agent engine"), { status: 501, code: "ENGINE_UNSUPPORTED" });
    }
    return this.agentHosts.acquire(cwd).then((host) => host.ensureReadSession(sessionId).then(() => host));
  }

  async workflowRuns({ sessionId, cwd }) {
    const host = await this.#requireAgent(cwd, sessionId);
    const r = await host.workflowRuns(sessionId);
    return { engine: "agent", runs: Array.isArray(r?.runs) ? r.runs : [] };
  }

  async workflowRunArtifacts({ sessionId, cwd, runId }) {
    const host = await this.#requireAgent(cwd, sessionId);
    const r = await host.workflowRunArtifacts(sessionId, runId);
    return { engine: "agent", artifacts: Array.isArray(r?.artifacts) ? r.artifacts : [] };
  }

  async workflowArtifactData({ sessionId, cwd, runId, artifactId, afterSequence }) {
    const host = await this.#requireAgent(cwd, sessionId);
    const r = await host.workflowRunArtifactData(sessionId, runId, artifactId, afterSequence);
    return { engine: "agent", items: Array.isArray(r?.items) ? r.items : [], hasMore: !!r?.hasMore };
  }

  async readWorkflowArtifact({ sessionId, cwd, runId, artifactId, version }) {
    const host = await this.#requireAgent(cwd, sessionId);
    try {
      return await host.readWorkflowArtifact(sessionId, runId, artifactId, version);
    } catch (e) {
      // the CLI's journal lookup reports a missing version as a structured
      // fault — a client asking for a stale/absent version gets 404, not 500
      if (/fault\.workflowRunArtifactRead\.notFound/.test(e.message || "")) {
        throw Object.assign(e, { status: 404, code: "ARTIFACT_NOT_FOUND" });
      }
      throw e;
    }
  }

  // Bounded fallback when a native stop never produces a terminal event:
  // the run verdict is cancelled (the stop WAS requested); any events that
  // arrive later are recorded but cannot resurrect the job.
  settleAgentCancelled(job) {
    if (TERMINAL.has(job.status)) return;
    job.error = null;
    job.hasTurnFailed = false;
    job.resultType = "cancelled";
    job.setStatus("cancelled");
    job.finishedAt = Date.now();
    const done = {
      kind: "done",
      id: (job.lines[job.lines.length - 1]?.id || 0) + 1,
      exitCode: null,
      error: null,
      sessionId: job.sessionId,
      status: job.status,
      timedOut: false,
      cancelRequested: true,
      killSignal: null,
      resultType: "cancelled",
      lateSettlement: true,
    };
    job.lines.push(done);
    job.publish(done);
    this.emitJob("job.done", job, { exitCode: null });
    this.emitQueue(job.sessionId);
    this.drainQueuesAfterTerminal(job);
    setTimeout(() => this.evictJob(job), config.jobRetentionMs).unref();
  }

  // Shared terminal retention: drop the full job after the window, keep a
  // compact terminal record in the session map (see finish() notes).
  evictJob(job) {
    this.jobs.delete(job.id);
    if (job.requestId) this.byRequest.delete(job.requestId);
    for (const key of [job.sessionId, job.resumeSessionId]) {
      if (key && this.bySession.get(key) === job) {
        this.bySession.set(key, {
          sessionId: key,
          status: job.status,
          finishedAt: job.finishedAt,
          text: String(job.text || "").slice(0, 200),
          cwd: job.cwd,
          mode: key === job.sessionId ? job.mode : null,
          createdAt: job.createdAt,
          terminalRecord: true,
        });
      }
    }
  }

  cancel(jobId) {
    const job = this.jobs.get(jobId);
    if (!job || TERMINAL.has(job.status)) return false;
    if (job.status === "queued") {
      const q = this.sessionQueues.get(job.sessionId) || [];
      const i = q.findIndex((e) => e.job.id === job.id);
      if (i >= 0) q.splice(i, 1);
      if (!q.length) this.sessionQueues.delete(job.sessionId);
      job.setStatus("cancelled");
      this.emitJob("job.done", job, { exitCode: null });
      this.emitQueue(job.sessionId);
      return true;
    }
    if (job.status === "stopping") return true;
    job.cancelRequested = true;
    job.setStatus("stopping");
    if (job.agent) {
      // NATIVE cancellation: session/stop aborts the turn and the CLI kills
      // the turn's tools itself; the host and session stay alive. A bounded
      // fallback settles the job if the terminal event never arrives — a
      // late terminal event is then recorded but the verdict stands.
      job.agent.host.stop(job.agent.sessionId).catch(() => {});
      setTimeout(() => this.settleAgentCancelled(job), 8000).unref();
      return true;
    }
    killTree(job.proc, "SIGTERM");
    // Escalation targets the PROCESS GROUP and runs even after the job goes
    // terminal: the CLI can exit promptly on SIGTERM while a tool subprocess
    // it spawned ignores the term signal — "group leader exited" is not
    // proof the owned group is empty. ESRCH means the group is gone (the
    // clean case); pid reuse before this fires would require the entire
    // group to die and a new session leader to take the id.
    const pgid = job.proc?.pid;
    setTimeout(() => {
      if (!job.cancelRequested || !pgid) return;
      try { process.kill(-pgid, "SIGKILL"); } catch { /* group already empty */ }
    }, 5000).unref();
    return true;
  }

  // ZWUI-008: events after a cursor for Last-Event-ID replay (bounded window)
  replay(jobId, afterId) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    return job.lines.filter((e) => (e.id || 0) > afterId);
  }
}
