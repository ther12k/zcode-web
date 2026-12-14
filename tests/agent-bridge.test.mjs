// Agent-bridge tests (Path 2): protocol client against a fake agent-server,
// legacy→v4 provider translation, and JobManager's agent engine end-to-end —
// including the load-bearing property: NATIVE cancel (session/stop) ends the
// turn while the HOST and SESSION stay alive for the next message.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = join(dirname(new URL(import.meta.url).pathname), "..");
const FIXTURE = join(ROOT, "tests", "fixtures", "fake-agent-server.mjs");

// env must be in place BEFORE zcode.js reads it at module init
const home = mkdtempSync(join(tmpdir(), "zc-agent-test-"));
mkdirSync(join(home, "provider"), { recursive: true });
writeFileSync(join(home, "provider", "zcode-builtin.json"), "{}");
const scenarioFile = join(home, "scenario");
writeFileSync(scenarioFile, "plain");
process.env.ZCODE_HOME = home;
process.env.ZCODE_CLI_ENTRY = FIXTURE; // client spawns [node, FIXTURE, "agent-server"]
process.env.ZCODE_CLI_NODE = process.execPath;
process.env.ZCODE_BRIDGE_ENGINE = "agent";
process.env.ZCODE_JOB_TIMEOUT_MS = String(30_000);
process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = join(home, "provider", "zcode-builtin.json");
// the fake re-reads this file per turn, letting tests flip behavior mid-run
process.env.FAKE_SCENARIO_FILE = scenarioFile;
// how late the fake answers in the startup-race scenarios (ZWUI-089)
const FAKE_DELAY_MS = 600;
process.env.FAKE_DELAY_MS = String(FAKE_DELAY_MS);

const { JobManager, config } = await import("../server/zcode.js");
const { translateLegacyProviders, resolveBuiltinProviderPath } = await import("../server/agent-host.mjs");
const { ProtocolClient } = await import("../server/protocol-client.mjs");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, timeoutMs = 10_000, what = "condition") => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = fn();
    if (v) return v;
    await sleep(50);
  }
  throw new Error(`timeout waiting for ${what}`);
};

function newManager() {
  return new JobManager();
}

// request frames the fake agent-server has received so far (FAKE_LOG); a
// half-written last line is skipped, not a crash
const framesOf = (file) => {
  let raw = "";
  try { raw = readFileSync(file, "utf8"); } catch { return []; }
  return raw.split("\n").filter(Boolean).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter(Boolean);
};
const sent = (file, method) => framesOf(file).filter((f) => f.method === method).length;

async function disposeManager(mgr) {
  await mgr.agentHosts?.shutdownAll(1500);
}

// ---------------------------------------------------------------------------

test("default engine stays prompt when ZCODE_BRIDGE_ENGINE is unset", () => {
  const childEnv = { ...process.env };
  delete childEnv.ZCODE_BRIDGE_ENGINE;
  const out = execFileSync(process.execPath, [
    "--input-type=module", "-e",
    'const { config } = await import("./server/zcode.js"); process.stdout.write(config.bridgeEngine)',
  ], { cwd: ROOT, env: childEnv }).toString();
  assert.equal(out, "prompt");
});

test("translateLegacyProviders maps kinds, models, defaults, and reasoning", () => {
  const legacy = {
    model: { main: "builtin:mockprov/m1" },
    provider: {
      mockprov: {
        name: "Mock Prov",
        kind: "openai-compatible",
        options: { apiKey: "k", baseURL: "http://x/v1" },
        models: {
          m1: { name: "M1" },
          m2: { reasoning: { enabled: true, variants: ["low", "high"] } },
        },
      },
      weird: { kind: " exotic ", options: {} },
    },
  };
  const { doc, skipped } = translateLegacyProviders(legacy);
  assert.equal(doc.schemaVersion, 1);
  const rule = doc.config.providerConfigRules.providerRules[0];
  assert.equal(rule.providerId, "mockprov");
  assert.equal(rule.config.api.type, "openai-chat-completions");
  assert.equal(rule.config.api.baseUrl, "http://x/v1");
  assert.deepEqual(rule.config.personalModelIds, ["m1", "m2"]);
  assert.deepEqual(doc.config.modelConfigRules.providerModelRules, [
    { providerId: "mockprov", modelId: "m2", config: { optionSpecs: { reasoningLevel: { values: ["low", "high"], map: "{}" } } } },
  ]);
  assert.deepEqual(doc.config.defaultModelSelection, { providerId: "mockprov", modelId: "m1" });
  assert.equal(skipped.length, 1);
  assert.match(skipped[0], /weird/);
});

test("resolveBuiltinProviderPath honors the env override", () => {
  assert.equal(resolveBuiltinProviderPath("/nonexistent/cli.cjs"), join(home, "provider", "zcode-builtin.json"));
});

test("ProtocolClient correlates requests and routes notifications", async () => {
  const notifications = [];
  const client = new ProtocolClient({
    command: process.execPath,
    args: [FIXTURE, "agent-server"],
    cwd: ROOT,
    env: { ...process.env, FAKE_SCENARIO: "plain" },
    onNotification: (n) => notifications.push(n),
  });
  try {
    const caps = await client.request("runtime/capabilities", {});
    assert.equal(caps.protocol.name, "ZCode Protocol");
    const created = await client.request("session/create", { workspace: { workspacePath: "/tmp", workspaceKey: "/tmp" }, mode: "build" });
    assert.match(created.sessionId, /^sess_fake_\d+$/);
    // the fake never sends server requests; unknown methods error cleanly
    await assert.rejects(() => client.request("no/such-method", {}), /method not found/);
  } finally {
    await client.dispose(1500);
  }
});

test("agent engine: plain turn succeeds with the SSE line/done contract", async () => {
  writeFileSync(scenarioFile, "plain");
  const mgr = newManager();
  try {
    const { job } = mgr.start({ text: "hello", sessionId: null, cwd: ROOT, mode: "build", model: null });
    assert.equal(job.status, "running");
    const done = await waitFor(
      () => job.lines.find((l) => l.kind === "done"),
      15_000,
      "done event",
    );
    assert.equal(done.status, "succeeded");
    assert.equal(done.resultType, "success");
    assert.equal(job.lines[job.lines.length - 1].kind, "done", "done must be the last event");
    const types = job.lines.filter((l) => l.kind === "line").map((l) => l.line.type);
    assert.deepEqual(types, [
      "session.created",
      "session.titleUpdated",
      "turn.started",
      "session.updated",
      "model.streaming",
      "model.streaming",
      "model.streaming",
      "turn.completed",
    ]);
    assert.ok(job.sessionId, "job adopts the protocol sessionId");
    assert.equal(mgr.agentHosts.hosts.size, 1, "one host per cwd");
  } finally {
    await disposeManager(mgr);
  }
});

test("agent engine: NATIVE cancel ends the turn and the host+session survive", async () => {
  writeFileSync(scenarioFile, "hold");
  const mgr = newManager();
  try {
    const { job } = mgr.start({ text: "long task", sessionId: null, cwd: ROOT, mode: "build", model: null });
    await waitFor(() => job.lines.some((l) => l.line?.type === "turn.started"), 15_000, "turn.started");
    const host = job.agent.host;
    const hostPid = host.client.proc.pid;
    const sessionId = job.sessionId;

    assert.equal(mgr.cancel(job.id), true);
    assert.equal(job.status, "stopping");
    const done = await waitFor(() => job.lines.find((l) => l.kind === "done"), 10_000, "done after cancel");
    assert.equal(done.status, "cancelled");
    assert.equal(done.resultType, "cancelled");
    assert.equal(done.killSignal, null, "no process kill involved");
    const cancelledLine = job.lines.find((l) => l.line?.type === "turn.completed");
    assert.equal(cancelledLine.line.payload.resultType, "cancelled");

    // THE property the prompt engine cannot have: same host process, same
    // session, next message just works
    assert.equal(host.client.exited, false, "host survives cancel");
    writeFileSync(scenarioFile, "plain");
    const { job: job2 } = mgr.start({ text: "follow-up", sessionId, cwd: ROOT, mode: "build", model: null });
    const done2 = await waitFor(() => job2.lines.find((l) => l.kind === "done"), 15_000, "follow-up done");
    assert.equal(done2.status, "succeeded");
    assert.equal(job2.sessionId, sessionId, "follow-up resumes the same session");
    assert.equal(mgr.agentHosts.hosts.get(ROOT)?.client.proc.pid, hostPid, "still the same host process");
  } finally {
    await disposeManager(mgr);
  }
});

test("agent engine: turn failure surfaces as a failed job with the CLI's error", async () => {
  writeFileSync(scenarioFile, "fail");
  const mgr = newManager();
  try {
    const { job } = mgr.start({ text: "boom", sessionId: null, cwd: ROOT, mode: "build", model: null });
    const done = await waitFor(() => job.lines.find((l) => l.kind === "done"), 15_000, "done");
    assert.equal(done.status, "failed");
    assert.match(done.error, /fake model failure/);
  } finally {
    await disposeManager(mgr);
  }
});

test("agent engine: host crash fails active jobs and the next job respawns", async () => {
  writeFileSync(scenarioFile, "crash");
  const mgr = newManager();
  try {
    const { job } = mgr.start({ text: "crashy", sessionId: null, cwd: ROOT, mode: "build", model: null });
    const done = await waitFor(() => job.lines.find((l) => l.kind === "done"), 15_000, "done after crash");
    assert.equal(done.status, "failed");
    assert.match(done.error, /agent-server exited/);

    // registry clears the dead entry; the next start spawns a fresh host
    writeFileSync(scenarioFile, "plain");
    const { job: job2 } = mgr.start({ text: "after crash", sessionId: null, cwd: ROOT, mode: "build", model: null });
    const done2 = await waitFor(() => job2.lines.find((l) => l.kind === "done"), 15_000, "post-crash done");
    assert.equal(done2.status, "succeeded");
  } finally {
    await disposeManager(mgr);
  }
});

test("agent engine: resume path uses session/resume and model selection rides on send", async () => {
  writeFileSync(scenarioFile, "plain");
  const logFile = join(home, "frames.log");
  const mgr = new JobManager();
  // point this manager's hosts at a frame log via env inheritance: the fake
  // reads FAKE_LOG from its environment, which the host passes through
  process.env.FAKE_LOG = logFile;
  try {
    const { job } = mgr.start({ text: "first", sessionId: null, cwd: ROOT, mode: "build", model: "mockprov/m1" });
    const done = await waitFor(() => job.lines.find((l) => l.kind === "done"), 15_000, "first done");
    assert.equal(done.status, "succeeded");

    const { job: job2 } = mgr.start({ text: "second", sessionId: job.sessionId, cwd: ROOT, mode: "build", model: "mockprov/m1", reasoningLevel: "high" });
    await waitFor(() => job2.lines.find((l) => l.kind === "done"), 15_000, "second done");

    const frames = readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const methods = frames.map((f) => f.method);
    assert.ok(methods.includes("session/resume"), "follow-up goes through session/resume");
    const send = frames.filter((f) => f.method === "session/send").pop();
    // an explicit user choice rides on the model selection (agent engine)
    assert.deepEqual(send.params.modelSelection, { providerId: "mockprov", modelId: "m1", options: { reasoningLevel: "high" } });
    // the workflow tool cluster is fail-closed: the host must opt in on BOTH
    // create and resume, or the model never sees the workflow tools
    const create = frames.find((f) => f.method === "session/create");
    assert.equal(create.params.dynamicWorkflowEnabled, true, "session/create carries dynamicWorkflowEnabled");
    const resume = frames.filter((f) => f.method === "session/resume").pop();
    assert.equal(resume.params.dynamicWorkflowEnabled, true, "session/resume carries dynamicWorkflowEnabled");
  } finally {
    delete process.env.FAKE_LOG;
    await disposeManager(mgr);
  }
});

test("agent engine: compact goes through strict resume + session/compact, busy sessions 409", async () => {
  writeFileSync(scenarioFile, "plain");
  const mgr = newManager();
  try {
    const { job } = mgr.start({ text: "first", sessionId: null, cwd: ROOT, mode: "build", model: null });
    await waitFor(() => job.lines.find((l) => l.kind === "done"), 15_000, "first done");
    const sessionId = job.sessionId;

    // compact after the turn: strict resume + the protocol call
    const r = await mgr.compactSession({ sessionId, cwd: ROOT, instructions: "keep decisions" });
    assert.equal(r.engine, "agent");
    assert.equal(r.result.compact.state, "accepted", "protocol compact is async fire-and-forget");

    // unknown session id must NOT silently create a fresh session
    await assert.rejects(
      () => mgr.compactSession({ sessionId: "sess_unknown_000000000000000000000000", cwd: ROOT }),
      /unknown session/,
    );
    assert.equal(mgr.agentHosts.hosts.get(ROOT).sessions.has("sess_unknown_000000000000000000000000"), false,
      "no phantom session created by a failed compact");

    // busy session is rejected before any protocol call
    writeFileSync(scenarioFile, "hold");
    const { job: held } = mgr.start({ text: "hold", sessionId, cwd: ROOT, mode: "build", model: null });
    await waitFor(() => held.lines.some((l) => l.line?.type === "turn.started"), 15_000, "held turn started");
    await assert.rejects(
      () => mgr.compactSession({ sessionId, cwd: ROOT }),
      (e) => e.status === 409 && e.code === "SESSION_BUSY",
    );
    mgr.cancel(held.id);
    await waitFor(() => held.lines.find((l) => l.kind === "done"), 10_000, "held settled");
  } finally {
    await disposeManager(mgr);
  }
});

test("agent engine: fork goes through strict resume + session/fork with message target, busy and CLI-side guards", async () => {
  writeFileSync(scenarioFile, "plain");
  const logFile = join(home, "fork-frames.log");
  process.env.FAKE_LOG = logFile;
  const mgr = newManager();
  try {
    const { job } = mgr.start({ text: "first", sessionId: null, cwd: ROOT, mode: "build", model: null });
    await waitFor(() => job.lines.find((l) => l.kind === "done"), 15_000, "first done");
    const sessionId = job.sessionId;

    // fork at a message boundary: strict resume + the protocol call, and the
    // message target rides on the frame verbatim
    const r = await mgr.forkSession({ sessionId, cwd: ROOT, messageId: "msg_boundary_1" });
    assert.equal(r.engine, "agent");
    assert.ok(r.result.forkedSessionId, "fork reports the child session id");
    assert.equal(r.result.parentSessionId, sessionId);
    const forkFrame = readFileSync(logFile, "utf8").split("\n").filter(Boolean)
      .map((l) => JSON.parse(l)).filter((f) => f.method === "session/fork").pop();
    assert.deepEqual(forkFrame.params, { sessionId, target: { kind: "message", messageId: "msg_boundary_1" } });

    // the CLI's own active-turn guard maps to the same busy verdict even when
    // OUR job table never saw the run — a raw session/send (hold scenario)
    // through the host's client leaves the turn active only inside the fake
    writeFileSync(scenarioFile, "hold");
    const host = mgr.agentHosts.hosts.get(ROOT);
    await host.client.request("session/send", { sessionId, content: "held elsewhere" });
    await assert.rejects(
      () => mgr.forkSession({ sessionId, cwd: ROOT }),
      (e) => e.status === 409 && e.code === "SESSION_BUSY" && /cannot fork/i.test(e.message),
    );
    await host.client.request("session/stop", { sessionId });
    writeFileSync(scenarioFile, "plain");

    // unknown session id must NOT silently create a fresh session
    await assert.rejects(
      () => mgr.forkSession({ sessionId: "sess_unknown_000000000000000000000000", cwd: ROOT }),
      /unknown session/,
    );
    assert.equal(mgr.agentHosts.hosts.get(ROOT).sessions.has("sess_unknown_000000000000000000000000"), false,
      "no phantom session created by a failed fork");

    // the forked session is resumable through the same host (follow-up chat)
    const { job: follow } = mgr.start({ text: "in the fork", sessionId: r.result.forkedSessionId, cwd: ROOT, mode: "build", model: null });
    const done = await waitFor(() => follow.lines.find((l) => l.kind === "done"), 15_000, "fork follow-up done");
    assert.equal(done.status, "succeeded");
  } finally {
    delete process.env.FAKE_LOG;
    await disposeManager(mgr);
  }
});

test("agent engine: workflow artifact read faces (runs, artifacts, data, chunked content)", async () => {
  writeFileSync(scenarioFile, "plain");
  const mgr = newManager();
  try {
    const { job } = mgr.start({ text: "first", sessionId: null, cwd: ROOT, mode: "build", model: null });
    await waitFor(() => job.lines.find((l) => l.kind === "done"), 15_000, "first done");
    const sessionId = job.sessionId;

    // runs list from the journal read face
    const runs = await mgr.workflowRuns({ sessionId, cwd: ROOT });
    assert.equal(runs.engine, "agent");
    assert.equal(runs.runs.length, 1);
    assert.equal(runs.runs[0].status, "completed");
    const runId = runs.runs[0].runId;

    // artifacts: primary markdown (2 versions) + table with spec
    const arts = await mgr.workflowRunArtifacts({ sessionId, cwd: ROOT, runId });
    assert.equal(arts.artifacts.length, 2);
    const md = arts.artifacts.find((a) => a.id === "summary");
    const table = arts.artifacts.find((a) => a.id === "latency");
    assert.equal(md.primary, true);
    assert.equal(md.versions.length, 2);
    assert.deepEqual(table.spec.columns.map((c) => c.field), ["step", "ms"]);

    // board report items (key-dedup happens client-side; raw items here)
    const data = await mgr.workflowArtifactData({ sessionId, cwd: ROOT, runId, artifactId: "latency" });
    assert.equal(data.items.length, 3);
    assert.deepEqual(data.items[0].item, { step: "fetch", ms: 120 });

    // content bytes assembled across chunks (force 2 chunks with tiny limits
    // via direct host call at 16-byte chunks)
    const host = mgr.agentHosts.hosts.get(ROOT);
    const full = await host.readWorkflowArtifact(sessionId, runId, "summary", 2);
    assert.equal(full.data.toString("utf8"), `# Fixture deliverable\n\nversion 2 for ${sessionId}`);
    assert.equal(full.mediaType, "text/markdown");
    // and the manager-level wrapper returns the same
    const viaMgr = await mgr.readWorkflowArtifact({ sessionId, cwd: ROOT, runId, artifactId: "summary", version: 2 });
    assert.equal(viaMgr.data.length, full.data.length);

    // reads never create phantom sessions
    await assert.rejects(
      () => mgr.workflowRuns({ sessionId: "sess_unknown_000000000000000000000000", cwd: ROOT }),
      /unknown session/,
    );

    // a missing artifact version maps the CLI's journal fault to 404, not 500
    await assert.rejects(
      () => mgr.readWorkflowArtifact({ sessionId, cwd: ROOT, runId, artifactId: "nope", version: 1 }),
      (e) => e.status === 404 && e.code === "ARTIFACT_NOT_FOUND" && /fault\.workflowRunArtifactRead\.notFound/.test(e.message),
    );

    // prompt-engine managers refuse with 501 (no agent hosts)
    const promptMgr = new JobManager();
    // JobManager reads the engine at construction; simulate by deleting hosts
    promptMgr.agentHosts = null;
    await assert.rejects(
      () => promptMgr.workflowRuns({ sessionId, cwd: ROOT }),
      (e) => e.status === 501 && e.code === "ENGINE_UNSUPPORTED",
    );
  } finally {
    await disposeManager(mgr);
  }
});

test("agent engine: workflow run confirmations are auto-allowed, foreign kinds still denied", async () => {
  writeFileSync(scenarioFile, "plain");
  const logFile = join(home, "perm-frames.log");
  process.env.FAKE_LOG = logFile;
  const mgr = newManager();
  try {
    // "wf-confirm" escalates the run-confirmation trio + one foreign tool;
    // the trio is auto-allowed by host policy, the Bash call is HELD for the
    // web UI — the turn only proceeds once it is answered through the
    // resolve path (here: deny)
    const { job } = mgr.start({ text: "wf-confirm please", sessionId: null, cwd: ROOT, mode: "build", model: null });
    const reqLine = await waitFor(
      () => job.lines.find((l) => l.kind === "line" && l.line?.type === "permission.request" && l.line?.payload?.toolName === "Bash"),
      15_000,
      "held Bash permission line",
    );
    assert.equal(reqLine.line.payload.riskLevel, "high");
    assert.ok(reqLine.line.payload.options.length >= 3, "wire options surface to the UI");
    assert.equal(reqLine.line.payload.preview.command, "npm test --quiet", "preview extracts the command");

    const resolved = await mgr.resolvePermission({ sessionId: job.sessionId, requestId: reqLine.line.payload.requestId, optionId: "rejectOnce" });
    assert.equal(resolved.decision, "deny");

    await waitFor(() => job.lines.find((l) => l.kind === "done"), 15_000, "done");
    const answers = readFileSync(logFile, "utf8").split("\n").filter(Boolean)
      .map((l) => JSON.parse(l)).filter((f) => f.method === "__permAnswer");
    const byTool = Object.fromEntries(answers.map((a) => [a.params.toolName, a.params.decision]));
    assert.equal(answers.length, 4, "all four permission probes answered");
    assert.equal(byTool.CreateWorkflow, "allow", "CreateWorkflow run confirmation is allowed");
    assert.equal(byTool.AmendWorkflow, "allow", "AmendWorkflow run confirmation is allowed");
    assert.equal(byTool.ResumeWorkflowRun, "allow", "ResumeWorkflowRun run confirmation is allowed");
    assert.equal(byTool.Bash, "deny", "non-workflow tools resolve through the UI");
    // the deny the UI chose propagates into the turn result
    const completed = job.lines.find((l) => l.kind === "line" && l.line?.type === "turn.completed");
    assert.match(String(completed?.line?.payload?.response || ""), /perm:deny/);
  } finally {
    delete process.env.FAKE_LOG;
    await disposeManager(mgr);
  }
});

// Level-race regressions (observed live 2026-09-30): a fresh chat with a
// selected multi-level model failed its FIRST message — "Reasoning level is
// required" — because availability only arrives via session/read (streamed
// events never carry model.available) and the create-time read can race
// provider startup. The bridge now re-reads proactively before the first
// send, and the failure self-heal re-reads instead of passively polling a
// cache nothing else populates.
test("agent engine: first send re-reads availability and carries the default reasoning level (no failed turn)", async () => {
  writeFileSync(scenarioFile, "levels-late");
  const logFile = join(home, "levels-late.log");
  process.env.FAKE_LOG = logFile;
  const mgr = newManager();
  try {
    const { job } = mgr.start({ text: "hello", sessionId: null, cwd: ROOT, mode: "build", model: "mockprov/m1" });
    const done = await waitFor(() => job.lines.find((l) => l.kind === "done"), 15_000, "done");
    assert.equal(done.status, "succeeded");
    assert.ok(!job.lines.some((l) => l.kind === "line" && l.line?.type === "turn.failed"), "no failed turn at all");
    const frames = readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const sends = frames.filter((f) => f.method === "session/send");
    assert.equal(sends.length, 1, "exactly one send — the level was attached up front");
    assert.deepEqual(sends[0].params.modelSelection, { providerId: "mockprov", modelId: "m1", options: { reasoningLevel: "high" } });
    assert.ok(frames.filter((f) => f.method === "session/read").length >= 2, "availability was re-read after the empty create-time read");
  } finally {
    delete process.env.FAKE_LOG;
    await disposeManager(mgr);
  }
});

test("agent engine: level-race rejection self-heals by re-reading availability and resending with the level", async () => {
  writeFileSync(scenarioFile, "levels-slower");
  const logFile = join(home, "levels-slower.log");
  process.env.FAKE_LOG = logFile;
  const mgr = newManager();
  try {
    const { job } = mgr.start({ text: "hello", sessionId: null, cwd: ROOT, mode: "build", model: "mockprov/m1" });
    const done = await waitFor(() => job.lines.find((l) => l.kind === "done"), 15_000, "done");
    assert.equal(done.status, "succeeded");
    const failures = job.lines.filter((l) => l.kind === "line" && l.line?.type === "turn.failed");
    assert.equal(failures.length, 1, "exactly one registry rejection");
    assert.match(String(failures[0].line?.payload?.error?.message || ""), /reasoning level is required/i);
    const frames = readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const sends = frames.filter((f) => f.method === "session/send");
    assert.equal(sends.length, 2, "rejected send + healed resend");
    assert.ok(!sends[0].params.modelSelection?.options?.reasoningLevel, "first send carried no level");
    assert.equal(sends[1].params.modelSelection?.options?.reasoningLevel, "high", "resend carries the re-read default");
  } finally {
    delete process.env.FAKE_LOG;
    await disposeManager(mgr);
  }
});

// ---- ZWUI-089: a stop that lands while the job is still STARTING --------
// session/stop can only abort a turn that exists. Startup (session create or
// resume, the availability re-read, the send itself) used to run on
// regardless and start the turn anyway — tools and all — behind a job
// already reported cancelled. Each case cancels inside one startup window
// and asserts the prompt never runs.
test("ZWUI-089: cancel while session/create is still pending never sends the prompt", async () => {
  writeFileSync(scenarioFile, "slow-start");
  const logFile = join(home, "zwui-089-create.log");
  process.env.FAKE_LOG = logFile;
  const mgr = newManager();
  try {
    const { job } = mgr.start({ text: "never run me", sessionId: null, cwd: ROOT, mode: "build", model: null });
    await waitFor(() => sent(logFile, "session/create"), 10_000, "session/create on the wire");
    assert.equal(job.sessionId, null, "no session yet — the create is still pending");

    assert.equal(mgr.cancel(job.id), true);
    const done = await waitFor(() => job.lines.find((l) => l.kind === "done"), 10_000, "done after cancel");
    assert.equal(done.status, "cancelled");
    assert.equal(sent(logFile, "session/send"), 0, "the prompt was never sent");
    assert.ok(!done.lateSettlement, "settled by the interrupted startup itself, not by the bounded fallback");
    assert.equal(done.error, null, "a stop is not a failure");
    assert.equal(done.sessionId, null, "a session nothing was sent to is not reported");
    assert.deepEqual(
      job.lines.filter((l) => l.kind === "line"),
      [],
      "no turn event was ever recorded",
    );
    assert.equal(sent(logFile, "session/close"), 1, "the session created for the aborted turn is closed again");

    // the host is untouched: the next message runs normally
    writeFileSync(scenarioFile, "plain");
    const { job: next } = mgr.start({ text: "after the cancelled start", sessionId: null, cwd: ROOT, mode: "build", model: null });
    const done2 = await waitFor(() => next.lines.find((l) => l.kind === "done"), 15_000, "next done");
    assert.equal(done2.status, "succeeded");
  } finally {
    delete process.env.FAKE_LOG;
    await disposeManager(mgr);
  }
});

test("ZWUI-089: cancel while a session is still resuming leaves it untouched and usable", async () => {
  writeFileSync(scenarioFile, "plain");
  const logFile = join(home, "zwui-089-resume.log");
  process.env.FAKE_LOG = logFile;
  const mgr = newManager();
  try {
    const { job: first } = mgr.start({ text: "first", sessionId: null, cwd: ROOT, mode: "build", model: null });
    await waitFor(() => first.lines.find((l) => l.kind === "done"), 15_000, "first done");
    const sessionId = first.sessionId;

    writeFileSync(scenarioFile, "slow-start");
    const sendsBefore = sent(logFile, "session/send");
    const { job } = mgr.start({ text: "never run me", sessionId, cwd: ROOT, mode: "build", model: null });
    await waitFor(() => sent(logFile, "session/resume"), 10_000, "session/resume on the wire");

    assert.equal(mgr.cancel(job.id), true);
    const done = await waitFor(() => job.lines.find((l) => l.kind === "done"), 10_000, "done after cancel");
    assert.equal(done.status, "cancelled");
    assert.equal(sent(logFile, "session/send"), sendsBefore, "the prompt was never sent");
    assert.ok(!done.lateSettlement, "settled by the interrupted startup itself, not by the bounded fallback");
    assert.equal(done.sessionId, sessionId, "the existing session stays the job's");
    assert.equal(sent(logFile, "session/close"), 0, "an existing session is never closed by an aborted turn");

    writeFileSync(scenarioFile, "plain");
    const { job: next } = mgr.start({ text: "after the cancelled resume", sessionId, cwd: ROOT, mode: "build", model: null });
    const done2 = await waitFor(() => next.lines.find((l) => l.kind === "done"), 15_000, "next done");
    assert.equal(done2.status, "succeeded");
    assert.equal(next.sessionId, sessionId, "still the same session");
  } finally {
    delete process.env.FAKE_LOG;
    await disposeManager(mgr);
  }
});

test("ZWUI-089: cancel while session/send is in flight still stops the turn it starts", async () => {
  writeFileSync(scenarioFile, "slow-send");
  const logFile = join(home, "zwui-089-send.log");
  process.env.FAKE_LOG = logFile;
  const mgr = newManager();
  try {
    const { job } = mgr.start({ text: "stop me mid-send", sessionId: null, cwd: ROOT, mode: "build", model: null });
    await waitFor(() => sent(logFile, "session/send"), 10_000, "session/send on the wire");

    assert.equal(mgr.cancel(job.id), true);
    const done = await waitFor(() => job.lines.find((l) => l.kind === "done"), 10_000, "done after cancel");
    assert.equal(done.status, "cancelled");
    assert.equal(
      job.lines.find((l) => l.line?.type === "turn.completed")?.line.payload.resultType,
      "cancelled",
      "the turn the late send started was stopped",
    );
    assert.ok(!done.lateSettlement, "the turn's own terminal event settled the job — not the bounded fallback");
    assert.equal(sent(logFile, "session/stop"), 2, "the stop issued before the turn existed is repeated once the send is accepted");

    // nothing keeps running behind the cancelled job: a live turn refuses
    // compaction on the CLI side
    const r = await mgr.compactSession({ sessionId: job.sessionId, cwd: ROOT });
    assert.equal(r.result.compact.state, "accepted", "the session is idle");
  } finally {
    delete process.env.FAKE_LOG;
    await disposeManager(mgr);
  }
});

test("ZWUI-089: cancel during the reasoning-level resend window never resends", async () => {
  writeFileSync(scenarioFile, "levels-slow-retry");
  const logFile = join(home, "zwui-089-retry.log");
  process.env.FAKE_LOG = logFile;
  const mgr = newManager();
  try {
    const { job } = mgr.start({ text: "hello", sessionId: null, cwd: ROOT, mode: "build", model: "mockprov/m1" });
    await waitFor(() => job.lines.some((l) => l.line?.type === "turn.failed"), 15_000, "the registry rejection");
    assert.equal(sent(logFile, "session/send"), 1, "the rejected send");

    // the self-heal is now waiting on the read that supplies the level
    assert.equal(mgr.cancel(job.id), true);
    const done = await waitFor(() => job.lines.find((l) => l.kind === "done"), 10_000, "done after cancel");
    assert.equal(done.status, "cancelled");
    assert.equal(done.error, null, "a stop is not a failure");
    // the level arrives after the delay — it must not trigger a resend
    await sleep(FAKE_DELAY_MS + 400);
    assert.equal(sent(logFile, "session/send"), 1, "no resend after the stop");
    // the rejected send never began a turn, and nothing started after the stop
    assert.equal(job.lines.filter((l) => l.line?.type === "turn.started").length, 0, "no turn ever started");
  } finally {
    delete process.env.FAKE_LOG;
    await disposeManager(mgr);
  }
});

test("agent engine: held permissions round-trip an allow from the UI, malformed resolves are distinguishable", async () => {
  writeFileSync(scenarioFile, "plain");
  const mgr = newManager();
  try {
    const { job } = mgr.start({ text: "perm-hold please", sessionId: null, cwd: ROOT, mode: "build", model: null });
    const reqLine = await waitFor(
      () => job.lines.find((l) => l.kind === "line" && l.line?.type === "permission.request"),
      15_000,
      "held permission line",
    );
    const requestId = reqLine.line.payload.requestId;

    // unknown option → 400, unknown request → 404 (route layer maps them apart)
    await assert.rejects(
      () => mgr.resolvePermission({ sessionId: job.sessionId, requestId, optionId: "no-such-option" }),
      (e) => e.status === 400 && e.code === "BAD_PERMISSION_OPTION",
    );
    await assert.rejects(
      () => mgr.resolvePermission({ sessionId: job.sessionId, requestId: "perm_000000", optionId: "allowOnce" }),
      (e) => e.status === 404 && e.code === "PERMISSION_NOT_FOUND",
    );

    const resolved = await mgr.resolvePermission({ sessionId: job.sessionId, requestId, optionId: "allowOnce" });
    assert.equal(resolved.decision, "allow");

    await waitFor(() => job.lines.find((l) => l.kind === "done"), 15_000, "done");
    const completed = job.lines.find((l) => l.kind === "line" && l.line?.type === "turn.completed");
    assert.match(String(completed?.line?.payload?.response || ""), /perm:allow/);
    const resolvedLine = job.lines.find((l) => l.kind === "line" && l.line?.type === "permission.resolved");
    assert.equal(resolvedLine.line.payload.decision, "allow");
    assert.equal(resolvedLine.line.payload.via, "user");
    assert.equal(resolvedLine.line.payload.optionId, "allowOnce");
    // a settled request cannot be answered twice
    await assert.rejects(
      () => mgr.resolvePermission({ sessionId: job.sessionId, requestId, optionId: "allowOnce" }),
      (e) => e.status === 404 && e.code === "PERMISSION_NOT_FOUND",
    );
  } finally {
    await disposeManager(mgr);
  }
});

// Held AskUserQuestion (interaction/requestUserInput): the bridge holds the
// RPC, the web UI answers through the resolve route, and accept carries the
// answers back into the turn (the CLI feeds them to the tool call).
test("agent engine: held user input round-trips answers, malformed resolves are distinguishable", async () => {
  writeFileSync(scenarioFile, "plain");
  const logFile = join(home, "input-frames.log");
  process.env.FAKE_LOG = logFile;
  const mgr = newManager();
  try {
    const { job } = mgr.start({ text: "input-hold please", sessionId: null, cwd: ROOT, mode: "build", model: null });
    const reqLine = await waitFor(
      () => job.lines.find((l) => l.kind === "line" && l.line?.type === "userinput.request"),
      15_000,
      "held user input line",
    );
    const p = reqLine.line.payload;
    assert.equal(p.questions.length, 2);
    assert.equal(p.questions[1].multiSelect, true);
    assert.equal(p.questions[0].options[0].label, "us-east");
    const requestId = p.requestId;

    // bad action → 400; unknown request → 404; accept without answers → 400
    await assert.rejects(
      () => mgr.resolveUserInput({ sessionId: job.sessionId, requestId, action: "nonsense" }),
      (e) => e.status === 400 && e.code === "BAD_REQUEST",
    );
    await assert.rejects(
      () => mgr.resolveUserInput({ sessionId: job.sessionId, requestId: "perm_000000", action: "accept" }),
      (e) => e.status === 404 && e.code === "USER_INPUT_NOT_FOUND",
    );
    await assert.rejects(
      () => mgr.resolveUserInput({ sessionId: job.sessionId, requestId, action: "accept", answers: {} }),
      (e) => e.status === 400 && e.code === "BAD_USER_INPUT",
    );

    const resolved = await mgr.resolveUserInput({
      sessionId: job.sessionId,
      requestId,
      action: "accept",
      answers: {
        "Which region should the probe target?": "eu-west",
        "Which reports should run?": "summary, latency",
      },
    });
    assert.equal(resolved.action, "accept");

    await waitFor(() => job.lines.find((l) => l.kind === "done"), 15_000, "done");
    const completed = job.lines.find((l) => l.kind === "line" && l.line?.type === "turn.completed");
    assert.match(String(completed?.line?.payload?.response || ""), /input:accept/);
    assert.match(String(completed?.line?.payload?.response || ""), /eu-west/);
    // the wire answer the CLI received (logged by the fake) carries the
    // answers in content — the shape the broker's modify path consumes
    const answer = readFileSync(logFile, "utf8").split("\n").filter(Boolean)
      .map((l) => JSON.parse(l)).find((f) => f.method === "__inputAnswer");
    assert.equal(answer.params.action, "accept");
    assert.deepEqual(answer.params.content.answers, {
      "Which region should the probe target?": "eu-west",
      "Which reports should run?": "summary, latency",
    });
    // a settled request cannot be answered twice
    await assert.rejects(
      () => mgr.resolveUserInput({ sessionId: job.sessionId, requestId, action: "cancel" }),
      (e) => e.status === 404 && e.code === "USER_INPUT_NOT_FOUND",
    );
  } finally {
    delete process.env.FAKE_LOG;
    await disposeManager(mgr);
  }
});

test("agent engine: user input declines cleanly, kill switch and watchdog cancel", async () => {
  writeFileSync(scenarioFile, "plain");
  process.env.ZCODE_AGENT_PERM_TIMEOUT_MS = "500";
  const mgr = newManager();
  try {
    // decline: the turn ends with the decline action, no answers
    const { job } = mgr.start({ text: "input-hold please", sessionId: null, cwd: ROOT, mode: "build", model: null });
    const reqLine = await waitFor(
      () => job.lines.find((l) => l.kind === "line" && l.line?.type === "userinput.request"),
      15_000,
      "held user input line",
    );
    const declined = await mgr.resolveUserInput({ sessionId: job.sessionId, requestId: reqLine.line.payload.requestId, action: "decline" });
    assert.equal(declined.action, "decline");
    await waitFor(() => job.lines.find((l) => l.kind === "done"), 15_000, "done after decline");
    const completed = job.lines.find((l) => l.kind === "line" && l.line?.type === "turn.completed");
    assert.match(String(completed?.line?.payload?.response || ""), /input:decline:\{\}/);

    // watchdog: nobody answers → cancel via timeout, turn still completes
    const { job: job2 } = mgr.start({ text: "input-hold again", sessionId: null, cwd: ROOT, mode: "build", model: null });
    const swept = await waitFor(
      () => job2.lines.find((l) => l.kind === "line" && l.line?.type === "userinput.resolved"),
      15_000,
      "watchdog resolution",
    );
    assert.equal(swept.line.payload.action, "cancel");
    assert.equal(swept.line.payload.via, "timeout");
    await waitFor(() => job2.lines.find((l) => l.kind === "done"), 15_000, "done after watchdog");
    const completed2 = job2.lines.find((l) => l.kind === "line" && l.line?.type === "turn.completed");
    assert.match(String(completed2?.line?.payload?.response || ""), /input:cancel/);
  } finally {
    delete process.env.ZCODE_AGENT_PERM_TIMEOUT_MS;
    await disposeManager(mgr);
  }
});

test("agent engine: ZCODE_AGENT_PERM_UI=0 restores the deny-only bridge", async () => {
  writeFileSync(scenarioFile, "plain");
  process.env.ZCODE_AGENT_PERM_UI = "0";
  const mgr = newManager();
  try {
    const { job } = mgr.start({ text: "perm-hold please", sessionId: null, cwd: ROOT, mode: "build", model: null });
    await waitFor(() => job.lines.find((l) => l.kind === "done"), 15_000, "done");
    assert.ok(!job.lines.some((l) => l.kind === "line" && l.line?.type === "permission.request"), "no permission line under the kill switch");
    const completed = job.lines.find((l) => l.kind === "line" && l.line?.type === "turn.completed");
    assert.match(String(completed?.line?.payload?.response || ""), /perm:deny/);
  } finally {
    delete process.env.ZCODE_AGENT_PERM_UI;
    await disposeManager(mgr);
  }
});

test("agent engine: watchdog denies a permission nobody answers, turn recovers", async () => {
  writeFileSync(scenarioFile, "plain");
  process.env.ZCODE_AGENT_PERM_TIMEOUT_MS = "500";
  const mgr = newManager();
  try {
    const { job } = mgr.start({ text: "perm-hold please", sessionId: null, cwd: ROOT, mode: "build", model: null });
    await waitFor(() => job.lines.find((l) => l.kind === "line" && l.line?.type === "permission.resolved"), 15_000, "watchdog resolution");
    const resolvedLine = job.lines.find((l) => l.kind === "line" && l.line?.type === "permission.resolved");
    assert.equal(resolvedLine.line.payload.decision, "deny");
    assert.equal(resolvedLine.line.payload.via, "timeout");
    await waitFor(() => job.lines.find((l) => l.kind === "done"), 15_000, "done after watchdog");
    const completed = job.lines.find((l) => l.kind === "line" && l.line?.type === "turn.completed");
    assert.match(String(completed?.line?.payload?.response || ""), /perm:deny/);
  } finally {
    delete process.env.ZCODE_AGENT_PERM_TIMEOUT_MS;
    await disposeManager(mgr);
  }
});

test("agent engine: stopping a turn sweeps its held permissions", async () => {
  writeFileSync(scenarioFile, "hold"); // turn runs until session/stop
  const mgr = newManager();
  try {
    const { job } = mgr.start({ text: "perm-hold please", sessionId: null, cwd: ROOT, mode: "build", model: null });
    await waitFor(
      () => job.lines.find((l) => l.kind === "line" && l.line?.type === "permission.request"),
      15_000,
      "held permission line",
    );
    await mgr.cancel(job.id);
    const resolvedLine = await waitFor(
      () => job.lines.find((l) => l.kind === "line" && l.line?.type === "permission.resolved"),
      15_000,
      "swept permission resolution",
    );
    assert.equal(resolvedLine.line.payload.via, "turn ended");
    assert.equal(resolvedLine.line.payload.decision, "deny");
  } finally {
    await disposeManager(mgr);
  }
});
