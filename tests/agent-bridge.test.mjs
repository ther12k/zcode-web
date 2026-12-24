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

const { JobManager, config, retryTargetDirectory } = await import("../server/zcode.js");
const { translateLegacyProviders, resolveBuiltinProviderPath, AgentHost, isSessionNotFoundError, actualModeFrom } = await import("../server/agent-host.mjs");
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

test("actualModeFrom prefers real-CLI settings over lagging projection", () => {
  // probed real CLI: fresh yolo create reports settings yolo, projection build
  assert.equal(actualModeFrom({
    settings: { permission: { mode: "yolo" }, mode: { current: "yolo" } },
    projection: { mode: "build", sessionId: "unknown" },
    session: { mode: "build" },
  }), "yolo");
  assert.equal(actualModeFrom({ settings: { mode: { current: "edit" } }, projection: { mode: "build" } }), "edit");
  assert.equal(actualModeFrom({ projection: { mode: "plan" }, session: { mode: "build" } }), "plan");
  assert.equal(actualModeFrom({ settings: { permission: { mode: "guarded" } }, session: { mode: "build" } }), "build");
  assert.equal(actualModeFrom({}), null);
  assert.equal(actualModeFrom(null), null);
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

// Dot PR68 R2 P3: the agent-engine wire shape for Sol — the endpoint-filled
// "max" default and an explicit "high" must both ride on modelSelection
// options, asserted from the fake agent-server frames (not the job record).
test("agent engine: sol modelSelection carries max default and explicit high", async () => {
  writeFileSync(scenarioFile, "plain");
  const logFile = join(home, "sol-selection.log");
  process.env.FAKE_LOG = logFile;
  const mgr = newManager();
  try {
    const { job } = mgr.start({ text: "sol max", sessionId: null, cwd: ROOT, mode: "build", model: "prov/gpt-6.2-sol", reasoningLevel: "max" });
    const done = await waitFor(() => job.lines.find((l) => l.kind === "done"), 15_000, "sol max done");
    assert.equal(done.status, "succeeded");
    const { job: job2 } = mgr.start({ text: "sol high", sessionId: job.sessionId, cwd: ROOT, mode: "build", model: "prov/gpt-6.2-sol", reasoningLevel: "high" });
    await waitFor(() => job2.lines.find((l) => l.kind === "done"), 15_000, "sol high done");
    const frames = readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const sends = frames.filter((f) => f.method === "session/send");
    assert.equal(sends.length, 2);
    assert.deepEqual(sends[0].params.modelSelection, { providerId: "prov", modelId: "gpt-6.2-sol", options: { reasoningLevel: "max" } });
    assert.deepEqual(sends[1].params.modelSelection, { providerId: "prov", modelId: "gpt-6.2-sol", options: { reasoningLevel: "high" } }, "explicit high wins on the agent wire");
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

test("agent engine: queued switch to Full access confirms mode before sending and auto-allows once", async () => {
  writeFileSync(scenarioFile, "plain");
  const logFile = join(home, "permission-mode.log");
  process.env.FAKE_LOG = logFile;
  const mgr = newManager();
  try {
    const { job: blocking } = mgr.start({ text: "perm-hold build", sessionId: null, cwd: ROOT, mode: "build" });
    const req = await waitFor(() => blocking.lines.find((l) => l.line?.type === "permission.request"), 5000, "Build holds");
    const sessionId = blocking.sessionId;
    const { job, queued } = mgr.start({ text: "perm-hold queued", sessionId, cwd: ROOT, mode: "build" });
    assert.equal(queued, true);
    assert.equal(mgr.editQueued(job.id, { mode: "yolo" })[0].permissionMode, "full-access");
    await mgr.resolvePermission({ sessionId, requestId: req.line.payload.requestId, optionId: "rejectOnce" });
    const done = await waitFor(() => job.lines.find((l) => l.kind === "done"), 5000, "Full access completes without UI");
    assert.equal(done.status, "succeeded");
    assert.equal(job.lines.find((l) => l.line?.type === "turn.completed")?.line.payload.response, "perm:allow");
    assert.ok(!job.lines.some((l) => l.line?.type === "permission.request"));
    const frames = readFileSync(logFile, "utf8").trim().split("\n").map(JSON.parse);
    const switchIndex = frames.findIndex((f) => f.method === "session/setMode" && f.params.mode === "yolo");
    const sendIndex = frames.findIndex((f) => f.method === "session/send" && f.params.content === "perm-hold queued");
    assert.ok(switchIndex >= 0 && switchIndex < sendIndex, "dispatch applies edited mode before sending");
    assert.equal(frames[switchIndex].params.sessionId, sessionId);
    assert.deepEqual(frames.find((f) => f.method === "__permAnswer" && f.params.decision === "allow")?.params,
      { toolName: "Bash", decision: "allow", reason: "approved once" });

    const { job: ask } = mgr.start({ text: "perm-hold back to build", sessionId, cwd: ROOT, mode: "build" });
    const askReq = await waitFor(() => ask.lines.find((l) => l.line?.type === "permission.request"), 5000, "Build holds again");
    await mgr.resolvePermission({ sessionId, requestId: askReq.line.payload.requestId, optionId: "rejectOnce" });
    await waitFor(() => ask.lines.some((l) => l.kind === "done"), 5000, "Build completes after answer");
  } finally {
    delete process.env.FAKE_LOG;
    await disposeManager(mgr);
  }
});

test("permission policy: Full access does not approve for unconfirmed or mismatched sessions", async () => {
  const host = Object.create(AgentHost.prototype);
  host.sessions = new Map([
    ["sess_full", { mode: "yolo" }], ["sess_unknown", { mode: null }],
    ...["plan", "build", "edit"].map((mode) => [`sess_${mode}`, { mode }]),
  ]);
  host.pendingPermissions = new Map();
  host.listeners = new Set();
  const request = { requestId: "req_bash", toolName: "Bash" };
  for (const sid of [undefined, "sess_other", "sess_unknown", "sess_plan", "sess_build", "sess_edit", ["sess_full"]]) {
    const held = host.handlePermissionRequest({ ...request, sessionId: sid });
    assert.ok(held instanceof Promise, `request for ${sid} must stay held`);
    host.sweepAllPermissions("test");
    assert.equal((await held).decision, "deny");
  }
  assert.equal(host.handlePermissionRequest({ toolName: "Bash", sessionId: "sess_full" }).decision, "deny", "no request ID");
  const always = { optionId: "allowAlways", kind: "allow_always", response: { decision: "allow", permissionUpdates: [{}] } };
  assert.deepEqual(host.handlePermissionRequest({ ...request, sessionId: "sess_full", options: [always] }), { decision: "allow" });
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

test("agent engine: ZCODE_AGENT_PERM_UI=0 denies ordinary requests even in Full access", async () => {
  writeFileSync(scenarioFile, "plain");
  process.env.ZCODE_AGENT_PERM_UI = "0";
  const mgr = newManager();
  try {
    const { job } = mgr.start({ text: "perm-hold please", sessionId: null, cwd: ROOT, mode: "yolo", model: null });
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

// Dot round1 P2: user-input resolution is bound to the exact
// sessionId+requestId pair — a mismatched answer settles NOTHING.
test("user input: mismatched sessionId is rejected and settles nothing (two stub sessions)", async () => {
  const host = Object.create(AgentHost.prototype);
  host.listeners = new Set();
  host.pendingUserInputs = new Map();
  host.pendingPermissions = new Map();
  const settled = [];
  for (const [requestId, sessionId] of [["req_a", "sess_A"], ["req_b", "sess_B"]]) {
    host.pendingUserInputs.set(requestId, {
      sessionId, timer: null, createdAt: Date.now(),
      resolve: (r) => settled.push([requestId, r.action]),
    });
  }
  const mgr = newManager();
  mgr.agentHosts = { hosts: new Map([["stub", host]]) };
  // answer addressed to sess_B but naming sess_A's request → 409, no settle
  await assert.rejects(
    () => mgr.resolveUserInput({ sessionId: "sess_B", requestId: "req_a", action: "accept", answers: { Q: "x" } }),
    (e) => e.status === 409 && e.code === "USER_INPUT_SESSION_MISMATCH",
  );
  assert.equal(host.pendingUserInputs.size, 2, "both questions still pending after mismatch");
  assert.deepEqual(settled, []);
  // the correctly-addressed answer still works afterwards
  const ok = await mgr.resolveUserInput({ sessionId: "sess_A", requestId: "req_a", action: "accept", answers: { Q: "x" } });
  assert.equal(ok.action, "accept");
  assert.deepEqual(settled, [["req_a", "accept"]]);
  assert.equal(host.pendingUserInputs.has("req_b"), true, "the other session's question is untouched");
});

// Dot round1 P2: session-not-found is a STRUCTURED verdict only; message
// text ("not found" / "expired") never reroutes into a fresh session, and
// even a structured missing session needs explicit confirmation.
test("ensureSession: structured session-not-found only, explicit confirm required", async () => {
  assert.equal(isSessionNotFoundError({ code: "SESSION_NOT_FOUND", message: "gone" }), true);
  assert.equal(isSessionNotFoundError({ code: -32000, message: "file not found; token expired" }), false);
  assert.equal(isSessionNotFoundError({ message: "unknown session" }), false);

  const mkHost = (resumeError) => {
    const host = Object.create(AgentHost.prototype);
    host.cwd = ROOT; host.sessions = new Map(); host.modelLevels = new Map();
    host.listeners = new Set(); host.log = () => {};
    host.calls = [];
    host.client = { request: async (method) => {
      host.calls.push(method);
      if (method === "session/resume") throw resumeError;
      if (method === "session/create") return { sessionId: "sess_new" };
      return {};
    } };
    return host;
  };

  // unrelated failure whose MESSAGE says not-found/expired → RESUME_FAILED,
  // and session/create is never attempted
  const unrelated = mkHost(Object.assign(new Error("config file not found; auth token expired"), { code: -32000 }));
  await assert.rejects(
    () => unrelated.ensureSession({ resumeId: "sess_old", mode: "plan" }),
    (e) => e.code === "RESUME_FAILED",
  );
  assert.equal(unrelated.calls.includes("session/create"), false);

  // structured missing session WITHOUT explicit confirmation → held
  const missing = mkHost(Object.assign(new Error("gone"), { code: "SESSION_NOT_FOUND" }));
  await assert.rejects(
    () => missing.ensureSession({ resumeId: "sess_old", mode: "plan" }),
    (e) => e.code === "SESSION_NOT_FOUND_CONFIRM_REQUIRED",
  );
  assert.equal(missing.calls.includes("session/create"), false);

  // structured missing + explicit confirmation → fresh session, honestly
  const confirmed = mkHost(Object.assign(new Error("gone"), { code: "SESSION_NOT_FOUND" }));
  const r = await confirmed.ensureSession({ resumeId: "sess_old", mode: "plan", confirmNewSession: true });
  assert.equal(r.sessionId, "sess_new");
  assert.equal(r.resumed, false);
});

// Dot round2 P2: held answers bind to the exact session+request pair on
// BOTH paths — direct permission answers and the desktop-recovery
// user-input path reject a mismatch with no state change.
test("held answers: permission mismatch and recovered user-input mismatch settle nothing", async () => {
  const mkHost = () => {
    const host = Object.create(AgentHost.prototype);
    host.listeners = new Set();
    host.pendingUserInputs = new Map();
    host.pendingPermissions = new Map();
    return host;
  };

  // direct permission path
  const host = mkHost();
  const settled = [];
  host.pendingPermissions.set("perm_a", {
    sessionId: "sess_A", timer: null, createdAt: Date.now(),
    params: { options: [{ optionId: "allowOnce", response: { decision: "allow" } }] },
    resolve: (r) => settled.push(r.decision),
  });
  const mgr = newManager();
  mgr.agentHosts = { hosts: new Map([["stub", host]]) };
  await assert.rejects(
    () => mgr.resolvePermission({ sessionId: "sess_B", requestId: "perm_a", optionId: "allowOnce" }),
    (e) => e.status === 409 && e.code === "PERMISSION_SESSION_MISMATCH",
  );
  assert.equal(host.pendingPermissions.size, 1, "permission still pending after mismatch");
  assert.deepEqual(settled, []);
  const ok = await mgr.resolvePermission({ sessionId: "sess_A", requestId: "perm_a", optionId: "allowOnce" });
  assert.equal(ok.decision, "allow");
  assert.deepEqual(settled, ["allow"]);

  // recovered user-input path: the question only appears on the host
  // acquired for recovery, addressed to a DIFFERENT session
  const recovered = mkHost();
  const settled2 = [];
  recovered.pendingUserInputs.set("req_x", {
    sessionId: "sess_OTHER", timer: null, createdAt: Date.now(),
    resolve: (r) => settled2.push(r.action),
  });
  recovered.ensureSession = async () => ({ sessionId: "sess_B", resumed: true });
  const mgr2 = newManager();
  mgr2.agentHosts = { hosts: new Map(), acquire: async () => recovered };
  await assert.rejects(
    () => mgr2.resolveUserInput({ sessionId: "sess_B", requestId: "req_x", action: "accept", answers: { Q: "x" }, cwd: ROOT }),
    (e) => e.status === 409 && e.code === "USER_INPUT_SESSION_MISMATCH",
  );
  assert.equal(recovered.pendingUserInputs.size, 1, "recovered question still pending after mismatch");
  assert.deepEqual(settled2, []);

  // structured verdicts: numeric wire code qualifies, message text never
  assert.equal(isSessionNotFoundError({ code: -32001, message: "unknown session sess_x" }), true);
  assert.equal(isSessionNotFoundError({ code: -32000, message: "dependency not found; session expired" }), false);
  assert.equal(isSessionNotFoundError({ data: { code: "session_not_found" }, message: "x" }), true);
});

// Dot round3 P2: a consented follow-up replaces the missing session while
// a second send is already queued under the OLD id. The queued send must
// settle visibly (never forwarded without its own consent, never left
// queued); with its own consent it dispatches and creates its OWN chat.
test("replacement: queued old-owner send settles visibly; consented one dispatches own", async () => {
  const mkStubMgr = () => {
    const host = {
      listeners: new Set(), sessions: new Map(),
      pendingPermissions: new Map(), pendingUserInputs: new Map(),
      sent: [], ensureResolvers: [], ensureCalls: [],
      ensureSession(opts) {
        host.ensureCalls.push(opts);
        return new Promise((res) => host.ensureResolvers.push(res));
      },
      async send(sessionId, text) { host.sent.push([sessionId, text]); },
      levelFor: () => null,
      refreshLevels: async () => null,
      stop: async () => {},
      sweepInteractions: () => {},
      setMode: async () => {},
    };
    const mgr = newManager();
    mgr.agentHosts = { hosts: new Map(), acquire: async () => host, shutdownAll: async () => {} };
    return { mgr, host };
  };
  const completeTurn = (host, sessionId) => {
    for (const fn of [...host.listeners]) {
      fn({ method: "session/event", params: { sessionId, type: "turn.completed", payload: {} } });
    }
  };

  // unconsented queued send: settled failed, not forwarded, queue empty
  {
    const { mgr, host } = mkStubMgr();
    const { job: j1 } = mgr.start({ text: "first consented", sessionId: "sess_old_missing", cwd: ROOT, mode: "plan", confirmNewSession: true });
    await waitFor(() => host.ensureCalls.length === 1, 5000, "ensure in flight");
    const { job: j2, queued } = mgr.start({ text: "second queued", sessionId: "sess_old_missing", cwd: ROOT, mode: "plan" });
    assert.equal(queued, true);
    assert.equal(mgr.queueForSession("sess_old_missing").length, 1);
    host.ensureResolvers[0]({ sessionId: "sess_new", resumed: false });
    await waitFor(() => j2.status === "failed", 5000, "queued send settled");
    assert.match(j2.error, /not forwarded/);
    assert.equal(j2.lines.at(-1)?.code, "SESSION_REPLACED", "visible terminal done event");
    assert.equal(mgr.queueForSession("sess_old_missing").length, 0, "old-owner queue drained");
    assert.deepEqual(host.sent, [["sess_new", "first consented"]], "second send never forwarded");
    // Dot round4 P2: the unsent prompt survives as a visible failed card
    // for viewers of the OLD session (refresh/late-join included), and the
    // realtime job.done carries text/error/replacement for live viewers
    const cards = mgr.failedForSession("sess_old_missing");
    assert.equal(cards.length, 1, "failed prompt card preserved");
    assert.equal(cards[0].jobId, j2.id);
    assert.equal(cards[0].text, "second queued");
    assert.equal(cards[0].code, "SESSION_REPLACED");
    assert.equal(cards[0].replacementSessionId, "sess_new");
    assert.match(cards[0].error, /not forwarded/);
    const doneEv = mgr.realtime.buffer.find((e) => e.type === "job.done" && e.jobId === j2.id);
    assert.equal(doneEv?.code, "SESSION_REPLACED");
    assert.equal(doneEv?.text, "second queued", "live viewer gets the prompt text");
    assert.equal(doneEv?.replacementSessionId, "sess_new");
    assert.match(doneEv?.error || "", /not forwarded/);
    const queueEv = mgr.realtime.buffer.filter((e) => e.type === "queue.changed" && e.sessionId === "sess_old_missing").at(-1);
    assert.equal(queueEv?.failedQueue?.length, 1, "queue snapshot carries the failed card");
    // explicit user decision clears the card for every viewer
    assert.equal(mgr.dismissFailedQueued(j2.id), true);
    assert.equal(mgr.failedForSession("sess_old_missing").length, 0);
    assert.equal(mgr.dismissFailedQueued(j2.id), false, "second dismiss is a no-op");
    completeTurn(host, "sess_new");
    await waitFor(() => j1.status === "succeeded", 5000, "first job completes");
    assert.equal(mgr.queueForSession("sess_old_missing").length, 0);
    assert.equal(j2.status, "failed");
  }

  // consented queued send: stays queued, then dispatches under its OWN
  // authorization and creates its own replacement chat
  {
    const { mgr, host } = mkStubMgr();
    const { job: j1 } = mgr.start({ text: "first consented", sessionId: "sess_old_missing", cwd: ROOT, mode: "plan", confirmNewSession: true });
    await waitFor(() => host.ensureCalls.length === 1, 5000, "ensure in flight");
    const { job: j2, queued } = mgr.start({ text: "second consented", sessionId: "sess_old_missing", cwd: ROOT, mode: "plan", confirmNewSession: true });
    assert.equal(queued, true);
    host.ensureResolvers[0]({ sessionId: "sess_new1", resumed: false });
    await waitFor(() => host.sent.length === 1, 5000, "first sent");
    assert.equal(j2.status, "queued", "own-consent entry survives replacement");
    assert.equal(mgr.queueForSession("sess_old_missing").length, 1);
    completeTurn(host, "sess_new1");
    await waitFor(() => host.ensureCalls.length === 2, 5000, "queued dispatched on completion");
    assert.equal(host.ensureCalls[1].confirmNewSession, true);
    host.ensureResolvers[1]({ sessionId: "sess_new2", resumed: false });
    await waitFor(() => host.sent.length === 2, 5000, "second sent to its own chat");
    assert.deepEqual(host.sent[1], ["sess_new2", "second consented"]);
    completeTurn(host, "sess_new2");
    await waitFor(() => j2.status === "succeeded", 5000, "second completes");
    assert.equal(mgr.queueForSession("sess_old_missing").length, 0);
  }
});

// Dot round3 P2: replacement consent is bound to the idempotency
// fingerprint — same key + changed consent conflicts on BOTH lookup paths;
// an authorized retry under a NEW key starts a fresh job.
test("idempotency: changed confirmNewSession conflicts, new-key retry starts", async () => {
  const host = {
    listeners: new Set(), sessions: new Map(),
    pendingPermissions: new Map(), pendingUserInputs: new Map(),
    ensureSession: async ({ resumeId }) => ({ sessionId: resumeId, resumed: true }),
    send: async () => {},
    levelFor: () => null, refreshLevels: async () => null,
    stop: async () => {}, sweepInteractions: () => {}, setMode: async () => {},
  };
  const mgr = newManager();
  mgr.agentHosts = { hosts: new Map(), acquire: async () => host, shutdownAll: async () => {} };
  const payload = { text: "held send", sessionId: "sess_held", cwd: ROOT, mode: "plan" };
  const { job: j1 } = mgr.start({ ...payload, requestId: "consent-key-1", confirmNewSession: false });
  await sleep(50);
  // lookup path (index.js) and start path both reject changed consent
  assert.throws(
    () => mgr.findByIdempotencyKey("consent-key-1", { ...payload, confirmNewSession: true }),
    (e) => e.status === 409 && e.code === "IDEMPOTENCY_CONFLICT",
  );
  assert.throws(
    () => mgr.start({ ...payload, requestId: "consent-key-1", confirmNewSession: true }),
    (e) => e.status === 409 && e.code === "IDEMPOTENCY_CONFLICT",
  );
  // identical payload (consent omitted == false) still replays
  assert.equal(mgr.findByIdempotencyKey("consent-key-1", payload).id, j1.id);
  for (const fn of [...host.listeners]) {
    fn({ method: "session/event", params: { sessionId: "sess_held", type: "turn.completed", payload: {} } });
  }
  await waitFor(() => j1.status === "succeeded", 5000, "first completes");
  // authorized retry under a new key starts a different job
  const { job: j2, replayed } = mgr.start({ ...payload, requestId: "consent-key-2", confirmNewSession: true });
  assert.equal(replayed, false);
  assert.notEqual(j2.id, j1.id);
  await sleep(50);
  for (const fn of [...host.listeners]) {
    fn({ method: "session/event", params: { sessionId: "sess_held", type: "turn.completed", payload: {} } });
  }
  await waitFor(() => j2.status === "succeeded", 5000, "retry completes");
});

// Dot round4 P2: resumed-session mode reconcile uses the ACTUAL runtime
// mode. A Plan follow-up on an existing Build session must apply setMode
// BEFORE the turn; a rejected transition fails before send (never sends
// with the prior mode's behavior). Fake host = real AgentHost over a stub
// protocol client, so ensureSession/setMode/send are the production paths.
test("mode reconcile: Plan applied before turn on Build session; rejected setMode sends nothing", async () => {
  const mkHost = ({ setModeError = null, reportedMode = "build" } = {}) => {
    const host = Object.create(AgentHost.prototype);
    host.cwd = ROOT; host.sessions = new Map(); host.modelLevels = new Map();
    host.listeners = new Set(); host.log = () => {};
    host.pendingPermissions = new Map(); host.pendingUserInputs = new Map();
    host.frames = [];
    host.client = { request: async (method, params) => {
      host.frames.push([method, params]);
      if (method === "session/resume") {
        return { sessionId: params.sessionId, projection: { mode: reportedMode, model: { available: [] } } };
      }
      if (method === "session/read") {
        return { sessionId: params.sessionId, projection: { mode: reportedMode, model: { available: [] } } };
      }
      if (method === "session/setMode" && setModeError) throw setModeError;
      return {};
    } };
    return host;
  };

  // Plan follow-up on a Build session: setMode(plan) precedes session/send
  {
    const host = mkHost();
    const mgr = newManager();
    mgr.agentHosts = { hosts: new Map(), acquire: async () => host, shutdownAll: async () => {} };
    const { job } = mgr.start({ text: "plan please", sessionId: "sess_build", cwd: ROOT, mode: "plan" });
    await waitFor(() => host.frames.some(([m]) => m === "session/send"), 5000, "send after setMode");
    const methods = host.frames.map(([m]) => m);
    assert.ok(methods.indexOf("session/setMode") !== -1, "setMode was applied");
    assert.ok(methods.indexOf("session/setMode") < methods.indexOf("session/send"), "setMode before the turn");
    assert.equal(host.frames.find(([m]) => m === "session/setMode")[1].mode, "plan");
    assert.equal(host.sessions.get("sess_build")?.mode, "plan", "cache holds confirmed mode");
    for (const fn of [...host.listeners]) {
      fn({ method: "session/event", params: { sessionId: "sess_build", type: "turn.completed", payload: {} } });
    }
    await waitFor(() => job.status === "succeeded", 5000, "plan turn completes");
  }

  // rejected transition: job fails visibly, session/send never happens
  {
    const host = mkHost({ setModeError: new Error("mode locked") });
    const mgr = newManager();
    mgr.agentHosts = { hosts: new Map(), acquire: async () => host, shutdownAll: async () => {} };
    const { job } = mgr.start({ text: "plan please", sessionId: "sess_build", cwd: ROOT, mode: "plan" });
    await waitFor(() => job.status === "failed", 5000, "job fails before send");
    assert.match(job.error, /Could not switch session to plan mode/);
    assert.match(job.error, /NOT sent/);
    assert.equal(host.frames.some(([m]) => m === "session/send"), false, "no send on rejected transition");
    assert.equal(host.sessions.get("sess_build")?.mode, null, "cache invalidated after rejection");
  }

  // unknown actual mode (wire reports none, no prior cache): still applies
  {
    const host = mkHost({ reportedMode: undefined });
    const mgr = newManager();
    mgr.agentHosts = { hosts: new Map(), acquire: async () => host, shutdownAll: async () => {} };
    const { job } = mgr.start({ text: "plan please", sessionId: "sess_unknown_mode", cwd: ROOT, mode: "plan" });
    await waitFor(() => host.frames.some(([m]) => m === "session/send"), 5000, "send after confirming mode");
    assert.ok(host.frames.some(([m, p]) => m === "session/setMode" && p.mode === "plan"),
      "unknown mode forces explicit setMode");
    for (const fn of [...host.listeners]) {
      fn({ method: "session/event", params: { sessionId: "sess_unknown_mode", type: "turn.completed", payload: {} } });
    }
    await waitFor(() => job.status === "succeeded", 5000, "turn completes");
  }
});

// Dot round5 P2 (exception beyond cap): stale cached mode must not skip
// setMode when resume/read report no mode; failed-card retry is
// idempotent per failed job, preserves attachments, and the card is
// retained when the accepted retry terminally fails.
test("round5: cache-filled unknown mode forces setMode; retry idempotent + card retained on failure", async () => {
  // cache says plan, wire reports NOTHING, request is plan: a stale-cache
  // implementation would skip setMode — production must confirm fresh.
  const host = Object.create(AgentHost.prototype);
  host.cwd = ROOT; host.sessions = new Map([["sess_stale", { mode: "plan" }]]);
  host.modelLevels = new Map(); host.listeners = new Set(); host.log = () => {};
  host.pendingPermissions = new Map(); host.pendingUserInputs = new Map(); host.frames = [];
  host.client = { request: async (method, params) => {
    host.frames.push([method, params]);
    if (method === "session/resume" || method === "session/read") return { sessionId: params.sessionId, projection: { model: { available: [] } } };
    return {};
  } };
  const mgr = newManager();
  mgr.agentHosts = { hosts: new Map(), acquire: async () => host, shutdownAll: async () => {} };
  const { job } = mgr.start({ text: "plan again", sessionId: "sess_stale", cwd: ROOT, mode: "plan" });
  await waitFor(() => host.frames.some(([m]) => m === "session/send"), 5000, "send");
  assert.ok(host.frames.some(([m, p]) => m === "session/setMode" && p.mode === "plan"),
    "unknown actual mode forces fresh setMode despite plan cache");
  for (const fn of [...host.listeners]) fn({ method: "session/event", params: { sessionId: "sess_stale", type: "turn.completed", payload: {} } });
  await waitFor(() => job.status === "succeeded", 5000, "turn completes");

  // failed card with attachments, via real replacement settle
  const stub = {
    listeners: new Set(), sessions: new Map(), pendingPermissions: new Map(), pendingUserInputs: new Map(),
    sent: [], ensureResolvers: [], ensureCalls: [],
    ensureSession(opts) { stub.ensureCalls.push(opts); return new Promise((res) => stub.ensureResolvers.push(res)); },
    async send(sid, text) { stub.sent.push([sid, text]); },
    levelFor: () => null, refreshLevels: async () => null, stop: async () => {},
    sweepInteractions: () => {}, setMode: async () => {},
  };
  const mgr2 = newManager();
  mgr2.agentHosts = { hosts: new Map(), acquire: async () => stub, shutdownAll: async () => {} };
  const att = [join(home, "uploads", "probe.png")];
  const { job: j1 } = mgr2.start({ text: "first", sessionId: "sess_old_r5", cwd: ROOT, mode: "plan", confirmNewSession: true });
  await waitFor(() => stub.ensureCalls.length === 1, 5000, "ensure");
  const { job: j2, queued } = mgr2.start({ text: "with file", sessionId: "sess_old_r5", cwd: ROOT, mode: "plan", attachments: att });
  assert.equal(queued, true);
  stub.ensureResolvers[0]({ sessionId: "sess_new_r5", resumed: false });
  await waitFor(() => j2.status === "failed", 5000, "settled");
  const cards = mgr2.failedForSession("sess_old_r5");
  assert.deepEqual(cards[0].attachments, att, "card preserves authorized attachment refs");
  for (const fn of [...stub.listeners]) fn({ method: "session/event", params: { sessionId: "sess_new_r5", type: "turn.completed", payload: {} } });
  await waitFor(() => j1.status === "succeeded", 5000, "first completes");

  // retry twice (two viewers): SAME job, attachments carried, card kept
  // (attachments route to prompt engine; cancel it to force terminal fail path via timeout-free settle)
  const r1 = mgr2.retryFailedQueued(j2.id, { cwd: ROOT });
  const r2 = mgr2.retryFailedQueued(j2.id, { cwd: ROOT });
  assert.equal(r2.job.id, r1.job.id, "second viewer replays same retry job");
  assert.equal(r2.replayed, true);
  assert.deepEqual(r1.job.attachments, att, "retry job carries attachments");
  assert.equal(mgr2.failedForSession("sess_old_r5").length, 1, "card retained while retry in flight");
  assert.equal(mgr2.failedForSession("sess_old_r5")[0].retryJobId, r1.job.id);
  // accepted-then-failed: terminal failure retains/recovery card
  r1.job.error = "boom after accept"; r1.job.setStatus("failed");
  const kept = mgr2.failedForSession("sess_old_r5");
  assert.equal(kept.length, 1, "card retained after retry terminal failure");
  assert.equal(kept[0].retryJobId, null);
  assert.equal(kept[0].retryStatus, "failed");
  assert.match(kept[0].retryError, /boom/);
  // retry again = new attempt/job; success clears card
  const r3 = mgr2.retryFailedQueued(j2.id, { cwd: ROOT });
  assert.notEqual(r3.job.id, r1.job.id, "post-failure retry is a new attempt");
  r3.job.setStatus("succeeded");
  assert.equal(mgr2.failedForSession("sess_old_r5").length, 0, "succeeded retry clears card");
});

// Dot round6 P2: pre-accept retry rejection recorded on card, retained,
// no retry job identity; retry cwd binding is server-side (index.js).
test("round6: noteFailedCardRejection surfaces error, card retained, no job", async () => {
  const mgr = newManager();
  mgr.failedQueued.set("sess_old_r6", [{ jobId: "job-r6", sessionId: "sess_old_r6", replacementSessionId: "sess_new_r6", text: "x", attachments: ["/gone.png"], cwd: ROOT, retryJobId: null, retryStatus: null, retryError: null, retryAttempt: 0 }]);
  const kept = mgr.noteFailedCardRejection("job-r6", "rejected", "attachment no longer available — reattach the file(s) and resend");
  assert.equal(kept.retryStatus, "rejected");
  assert.match(kept.retryError, /reattach/);
  assert.equal(kept.retryJobId, null, "no job started pre-accept");
  assert.equal(mgr.failedForSession("sess_old_r6").length, 1, "card retained");
  assert.equal(mgr.noteFailedCardRejection("nope", "rejected", "x"), null);
});

// Dot round7 P2s: (1) retry target fail-closed — missing row / store
// error / no directory reject, never card.cwd fallback, no job;
// (2) second viewer's rejection preserves active retryJobId, replay
// resolves first, exactly one dispatch.
test("round7: retry target fail-closed + active retry preserved on rejection", async () => {
  const card = { jobId: "job-r7", sessionId: "sess_old_r7", replacementSessionId: "sess_new_r7", text: "x", attachments: [], cwd: ROOT, retryJobId: null, retryStatus: null, retryError: null, retryAttempt: 0 };
  for (const store of [{ get: () => null }, { get: () => { throw new Error("db boom"); } }, { get: () => ({}) }]) {
    assert.throws(() => retryTargetDirectory(card, store, [ROOT]), (e) => e.code === "TARGET_CONTEXT_UNAVAILABLE" && e.status === 409);
  }
  assert.throws(() => retryTargetDirectory({ ...card, replacementSessionId: null }, { get: () => ({ directory: ROOT }) }, [ROOT]), /unavailable/);
  const { realpathSync } = await import("node:fs");
  assert.equal(retryTargetDirectory(card, { get: () => ({ directory: ROOT }) }, [ROOT]), realpathSync(ROOT));

  const mgr = newManager();
  const activeJob = { id: "retry-active-r7", sessionId: "sess_new_r7", status: "running" };
  mgr.jobs.set(activeJob.id, activeJob);
  mgr.failedQueued.set("sess_old_r7", [{ ...card, retryJobId: activeJob.id, retryStatus: "running", retryAttempt: 1 }]);
  const before = mgr.jobs.size;
  const kept = mgr.noteFailedCardRejection("job-r7", "rejected", "attachment no longer available");
  assert.equal(kept.retryJobId, activeJob.id, "active attempt not cleared by second viewer");
  assert.equal(kept.retryStatus, "running", "active status preserved");
  const replay = mgr.activeRetryFor("job-r7");
  assert.equal(replay.job.id, activeJob.id, "replay resolves active attempt first");
  const again = mgr.retryFailedQueued("job-r7", { cwd: ROOT });
  assert.equal(again.job.id, activeJob.id, "valid click while running replays same job");
  assert.equal(again.replayed, true);
  assert.equal(mgr.jobs.size, before, "exactly one dispatch — no duplicate job");
  assert.equal(mgr.failedForSession("sess_old_r7")[0].retryJobId, activeJob.id, "original attempt remains linked");
});

// Dot round8 P2: stored replacement directory must validate as-is —
// non-blank, absolute, existing, canonical inside allowed roots, no
// remapping of an outside path into the workspace. Rejection retains
// the card and starts no job (handler records the rejection; the
// HTTP handler negative is in tests/server.test.mjs).
test("round8: stored retry directory outside roots / blank / missing rejects, card retained, no job", async () => {
  const { realpathSync, symlinkSync, unlinkSync } = await import("node:fs");
  const card = { jobId: "job-r8", sessionId: "sess_old_r8", replacementSessionId: "sess_new_r8", text: "x", attachments: [], cwd: ROOT, retryJobId: null, retryStatus: null, retryError: null, retryAttempt: 0 };
  const roots = [join(ROOT, "server")]; // allowed root is a subdir; ROOT itself is outside it
  for (const directory of ["/etc", ROOT, "   ", "", "relative/path", join(ROOT, "server", "does-not-exist-r8"), join(ROOT, "server", "zcode.js")]) {
    assert.throws(
      () => retryTargetDirectory(card, { get: () => ({ directory }) }, roots),
      (e) => e.code === "TARGET_CONTEXT_UNAVAILABLE" && e.status === 409,
      `stored directory ${JSON.stringify(directory)} must reject`,
    );
  }
  // symlink inside roots pointing outside must reject (canonical check)
  const link = join(ROOT, "server", ".r8-escape-link");
  try { symlinkSync("/etc", link); } catch { /* exists from prior run */ }
  try {
    assert.throws(() => retryTargetDirectory(card, { get: () => ({ directory: link }) }, roots), /unavailable/);
  } finally { try { unlinkSync(link); } catch { /* already gone */ } }
  // valid stored directory returns its canonical path
  assert.equal(
    retryTargetDirectory(card, { get: () => ({ directory: join(ROOT, "server") }) }, roots),
    realpathSync(join(ROOT, "server")),
  );
  // handler sequence: rejection recorded, card retained, no job created
  const mgr = newManager();
  mgr.failedQueued.set("sess_old_r8", [{ ...card }]);
  const before = mgr.jobs.size;
  let kept;
  try {
    retryTargetDirectory(card, { get: () => ({ directory: "/etc" }) }, roots);
    assert.fail("outside-roots stored directory must throw");
  } catch (e) {
    kept = mgr.noteFailedCardRejection("job-r8", "rejected", e.message);
  }
  assert.equal(kept.retryStatus, "rejected");
  assert.equal(kept.retryJobId, null, "no job started pre-dispatch");
  assert.equal(mgr.jobs.size, before, "no job created");
  assert.equal(mgr.failedForSession("sess_old_r8").length, 1, "card retained");
});

// Astra PR68 P2: AgentHost registry resolution preserves pre-PR fallback
// (registry default, else FIRST level) for non-Sol; exact Sol -> max.
test("agent host: absorbModelLevels fallback equivalence + exact sol max", () => {
  const host = Object.create(AgentHost.prototype);
  host.modelLevels = new Map();
  const lv = (...values) => values.map((value) => ({ value }));
  host.absorbModelLevels("s1", [
    { ref: { providerId: "prov", modelId: "custom" }, reasoning: { levels: lv("low", "high") } },
    { ref: { providerId: "prov", modelId: "custom2" }, reasoning: { levels: lv("low", "high"), defaultLevel: "high" } },
    { ref: { providerId: "prov", modelId: "gpt-6.2-sol" }, reasoning: { levels: lv("low", "high", "max"), defaultLevel: "high" } },
    { ref: { providerId: "prov", modelId: "gpt-6.2-solar" }, reasoning: { levels: lv("low", "high", "max") } },
  ]);
  assert.equal(host.levelFor("s1", "prov/custom"), "low", "non-sol no registry default keeps first level");
  assert.equal(host.levelFor("s1", "prov/custom2"), "high", "registry default retained");
  assert.equal(host.levelFor("s1", "prov/gpt-6.2-sol"), "max", "exact sol overridden to max");
  assert.equal(host.levelFor("s1", "prov/gpt-6.2-solar"), "low", "substring collision unchanged");
});
