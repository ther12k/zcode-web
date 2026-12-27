// ZWUI-023: backend + security regression tests against the real server
// (server/index.js) with the fake CLI. No network, no model, no real DB
// writes — the server runs on a synthetic workspace.

import { spawn, execFileSync } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, symlinkSync, unlinkSync, readFileSync, cpSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// base port is env-overridable: a stale server in another container sharing
// this network namespace can hold 3472 (PORT+1) and hang the second instance
const PORT = Number(process.env.E2E_PORT_BASE ?? 3471);
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = "test-token-123";
const SERVER_ROOT = new URL("..", import.meta.url).pathname;

let server;
let ws;
let home; // isolated ZCODE_HOME under test

function startServer(extraEnv = {}) {
  ws = mkdtempSync(join(tmpdir(), "zc-test-"));
  mkdirSync(join(ws, "proj"), { recursive: true });
  // isolated ZCODE_HOME => the sessions DB genuinely does not exist, which is
  // what ZWUI-018's DB_MISSING case asserts
  home = mkdtempSync(join(tmpdir(), "zc-home-"));
  const fakeHome = home;
  // per-boot identity: /api/health echoes it, so readiness can PROVE our
  // build answered (a stale foreign server holding the port with the same
  // credential must not satisfy the check)
  const nonce = randomUUID();
  server = spawn(process.execPath, [join(SERVER_ROOT, "server", "index.js")], {
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: "127.0.0.1",
      ZCODE_WEB_TOKEN: TOKEN,
      ZCODE_INSTANCE_ID: nonce,
      ZCODE_CLI_ENTRY: join(SERVER_ROOT, "scripts", "fake-cli.mjs"),
      ZCODE_WORKSPACE_ROOT: ws,
      ZCODE_HOME: fakeHome,
      ZCODE_JOB_TIMEOUT_MS: "15000",
      ZCODE_ENABLE_FILES: "1",
      ZCODE_ENABLE_GIT: "1",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stderr.on("data", (c) => process.stderr.write(c));
  return waitForVerifiedServer(server, BASE, nonce);
}

// ONE readiness implementation (startServer and bootServer share it). The
// deadline and child-exit listener are INDEPENDENT of the polling loop, and
// firing them ABORTS the in-flight health request — a listener that accepts
// but never responds cannot park the helper inside await fetch() past the
// deadline. The nonce proves OUR build answered, not whichever stale
// listener holds the port.
function waitForVerifiedServer(proc, base, nonce, timeoutMs = 10_000, label = "startServer") {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ac = new AbortController();
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearInterval(t);
      clearTimeout(deadline);
      proc.off("exit", onExit);
      ac.abort();
      fn(arg);
    };
    const onExit = (code) => finish(reject, new Error(`${label}: server exited during startup (code ${code})`));
    proc.once("exit", onExit);
    const deadline = setTimeout(() => finish(reject, new Error(`${label}: no verified server at ${base} within ${timeoutMs}ms`)), timeoutMs);
    const t = setInterval(async () => {
      try {
        const r = await fetch(`${base}/api/health`, { headers: { authorization: `Bearer ${TOKEN}` }, signal: ac.signal });
        if (!r.ok) return;
        const body = await r.json().catch(() => null);
        if (body?.instance !== nonce) return; // foreign listener — wait for ours or fail
        finish(resolve);
      } catch { /* aborted or not ready yet */ }
    }, 100);
  });
}

const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

async function chat(body, headers = {}) {
  return fetch(`${BASE}/api/chat`, {
    method: "POST",
    headers: { ...auth, ...headers },
    body: JSON.stringify({ cwd: join(ws, "proj"), mode: "plan", ...body }),
  });
}

async function collectSse(jobId, { lastEventId, ms = 4000, ticket } = {}) {
  let url = `${BASE}/api/events/${jobId}`;
  const q = [];
  if (lastEventId) q.push(`lastEventId=${lastEventId}`);
  if (ticket) q.push(`ticket=${ticket}`);
  if (q.length) url += `?${q.join("&")}`;
  const r = await fetch(url, {
    headers: lastEventId ? { authorization: `Bearer ${TOKEN}`, "last-event-id": String(lastEventId) } : { authorization: `Bearer ${TOKEN}` },
  });
  const reader = r.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  const ids = [];
  let buf = "";
  const deadline = Date.now() + ms;
  let currentId = null;
  while (Date.now() < deadline) {
    const { value, done } = await Promise.race([
      reader.read(),
      new Promise((res) => setTimeout(() => res({ done: true }), deadline - Date.now())),
    ]);
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.startsWith("id: ")) currentId = Number(line.slice(4));
      if (line.startsWith("data: ")) {
        const ev = JSON.parse(line.slice(6));
        if (ev.id) ids.push(ev.id);
        events.push(ev);
        if (ev.kind === "done") return { events, ids, res: r };
      }
    }
  }
  return { events, ids, res: r };
}

// Ticket-specific SSE reader: NO bearer header (that is the point of the
// ticket flow), bounded by a deadline, always aborts the socket so the
// server's keep-alive stream cannot leak into the next test.
async function collectTicketSse(jobId, { ticket, ms = 3000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    let url = `${BASE}/api/events/${jobId}`;
    if (ticket) url += `?ticket=${encodeURIComponent(ticket)}`;
    const r = await fetch(url, { signal: ctrl.signal, headers: {} });
    const events = [];
    if (r.status !== 200) return { status: r.status, events };
    const reader = r.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const deadline = Date.now() + ms;
    for (;;) {
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise((res) => setTimeout(() => res({ done: true }), Math.max(0, deadline - Date.now()))),
      ]);
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line.startsWith("data: ")) {
          const ev = JSON.parse(line.slice(6));
          events.push(ev);
          if (ev.kind === "done") {
            clearTimeout(timer);
            ctrl.abort();
            return { status: r.status, events };
          }
        }
      }
    }
    return { status: r.status, events };
  } catch {
    return { status: 0, events: [] };
  } finally {
    clearTimeout(timer);
    try { ctrl.abort(); } catch {}
  }
}

before(async () => {
  await startServer();
});

after(() => {
  server?.kill();
});

describe("auth", () => {
  it("401s without a bearer token", async () => {
    const r = await fetch(`${BASE}/api/config`);
    assert.equal(r.status, 401);
  });
  it("rejects a wrong token", async () => {
    const r = await fetch(`${BASE}/api/config`, { headers: { authorization: "Bearer nope" } });
    assert.equal(r.status, 401);
  });
  it("SSE rejects the legacy ?token= mechanism", async () => {
    const r = await fetch(`${BASE}/api/events/00000000-0000-0000-0000-000000000000?token=${TOKEN}`);
    assert.equal(r.status, 401);
  });
});

describe("reasoning levels (derived from builtin rules + legacy variants)", () => {
  it("layers modelMatch rules, exact provider overrides, and personal variants onto /api/models", async () => {
    // dedicated instance: the builtin fixture makes derivation deterministic
    // (the shared instance may see a real desktop install on this machine)
    if (server && server.exitCode === null) {
      server.kill();
      await new Promise((r) => server.once("exit", r));
    }
    await startServer({ ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: join(SERVER_ROOT, "tests", "fixtures", "zcode-builtin-reasoning.json") });
    mkdirSync(join(home, "cli"), { recursive: true });
    writeFileSync(join(home, "cli", "config.json"), JSON.stringify({
      provider: {
        prov: {
          name: "Prov",
          kind: "openai-compatible",
          options: { apiKey: "k", baseURL: "https://example.invalid/v1" },
          models: {
            "plain-1": {},
            "deep-think-1": {},
            "exact-override": {},
            "custom-levels": { reasoning: { enabled: true, variants: ["alpha", "beta"] } },
            "gpt-6.2-sol": { reasoning: { enabled: true, variants: ["low", "medium", "high", "max"] } },
          },
        },
      },
    }));
    const r = await fetch(`${BASE}/api/models`, { headers: auth });
    const j = await r.json();
    const by = Object.fromEntries(j.models.map((m) => [m.model, m]));
    assert.deepEqual(by["plain-1"].reasoningLevels, ["disabled", "enabled"], "catch-all rule applies");
    assert.deepEqual(by["deep-think-1"].reasoningLevels, ["low", "high", "max"], "later specific rule overrides the catch-all");
    assert.deepEqual(by["exact-override"].reasoningLevels, ["only"], "exact provider/model rule wins over patterns");
    assert.deepEqual(by["custom-levels"].reasoningLevels, ["alpha", "beta"], "personal variants override builtin");
    assert.equal(by["custom-levels"].defaultReasoningLevel, "alpha");
    assert.equal(by["gpt-6.2-sol"].defaultReasoningLevel, "max", "sol defaults to max (Rizky 2026-12-21)");
    assert.equal(by["deep-think-1"].defaultReasoningLevel, "high", "other models keep high default");
    // registry semantics: model ids match case-INSENSITIVELY
    writeFileSync(join(home, "cli", "config.json"), JSON.stringify({
      provider: { prov: { name: "Prov", kind: "openai-compatible", options: { apiKey: "k", baseURL: "https://example.invalid/v1" }, models: { "plain-1": {}, "Deep-Think-UP": {} } } },
    }));
    const upper = await (await fetch(`${BASE}/api/models`, { headers: auth })).json();
    const upperModel = upper.models.find((m) => m.model === "Deep-Think-UP");
    assert.deepEqual(upperModel.reasoningLevels, ["low", "high", "max"], "uppercase model id matches lowercase rules");
  });

  it("accepts a valid reasoningLevel on /api/chat and rejects unknown ones with the level list", async () => {
    const bad = await fetch(`${BASE}/api/chat`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ text: "hi", cwd: ws, mode: "plan", model: "prov/plain-1", reasoningLevel: "ultra" }),
    });
    assert.equal(bad.status, 400);
    const err = await bad.json();
    assert.match(err.error, /not one of/);
    assert.deepEqual(err.levels, ["disabled", "enabled"]);

    // valid level is accepted (the fake CLI just echoes; the job starts)
    const ok = await fetch(`${BASE}/api/chat`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ text: "hello reasoning", cwd: ws, mode: "plan", model: "prov/plain-1", reasoningLevel: "enabled" }),
    });
    assert.equal(ok.status, 202);
  });

  // Dot R1 P2 (PR68): omitted reasoningLevel for gpt-6.2-sol must be
  // filled with "max" at the send endpoint so both launch paths carry it
  // (AgentHost no-attachment + CLI prompt with attachment); an explicit
  // "high" always wins. Dot R2 P2: a max-only variant list must not be
  // cleared by the single-level rule. Dot R2 P3: assert the fake prompt
  // invocation model itself (ZCODE_MODEL=model$level), not only the job
  // record; the agent-engine modelSelection is asserted in
  // agent-bridge.test.mjs.
  it("fills sol max default on send when omitted, invocation carries $max, explicit high wins", async () => {
    const writeSolConfig = (variants) => {
      mkdirSync(join(home, "cli"), { recursive: true });
      writeFileSync(join(home, "cli", "config.json"), JSON.stringify({
        provider: {
          prov: {
            name: "Prov", kind: "openai-compatible",
            options: { apiKey: "k", baseURL: "https://example.invalid/v1" },
            models: { "gpt-6.2-sol": { reasoning: { enabled: true, variants } } },
          },
        },
      }));
    };
    writeSolConfig(["low", "medium", "high", "max"]);
    const sendProbe = async (extra) => {
      const r = await fetch(`${BASE}/api/chat`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ text: "sol default probe", cwd: ws, mode: "plan", model: "prov/gpt-6.2-sol", ...extra }),
      });
      assert.equal(r.status, 202);
      const { jobId } = await r.json();
      const { events } = await collectSse(jobId, { ms: 10_000 });
      const invocationModel = events
        .map((e) => e.line?.payload?.invocationModel)
        .find((v) => v !== undefined);
      const j = await (await fetch(`${BASE}/api/jobs/${jobId}`, { headers: auth })).json();
      return { level: j.reasoningLevel, invocationModel };
    };
    assert.deepEqual(await sendProbe({}), { level: "max", invocationModel: "prov/gpt-6.2-sol$max" }, "omitted, no attachment");
    const up = await fetch(`${BASE}/api/upload`, {
      method: "POST", headers: auth,
      body: JSON.stringify({ name: "sol.txt", data: Buffer.from("sol").toString("base64") }),
    });
    const { path } = await up.json();
    assert.deepEqual(await sendProbe({ attachments: [path] }), { level: "max", invocationModel: "prov/gpt-6.2-sol$max" }, "omitted, with attachment (CLI prompt path)");
    assert.deepEqual(await sendProbe({ reasoningLevel: "high" }), { level: "high", invocationModel: "prov/gpt-6.2-sol$high" }, "explicit high wins over the default");
    // Dot R2 P2: max-only Sol — single-level clear must not drop $max
    writeSolConfig(["max"]);
    assert.deepEqual(await sendProbe({ attachments: [path] }), { level: "max", invocationModel: "prov/gpt-6.2-sol$max" }, "omitted, max-only variants, with attachment");
    assert.deepEqual(await sendProbe({}), { level: "max", invocationModel: "prov/gpt-6.2-sol$max" }, "omitted, max-only variants, no attachment");
  });

});

describe("permission mode API", () => {
  it("rejects conflicting or unsupported modes and defaults omission to plan", async () => {
    for (const fields of [
      { mode: "bogus-mode" },
      { mode: "build", permissionMode: "full-access" },
      { mode: undefined, permissionMode: "bogus-mode" },
      { mode: undefined, permissionMode: null },
    ]) {
      const bad = await chat({ text: "hi", ...fields });
      assert.equal(bad.status, 400);
      const err = await bad.json();
      assert.equal(err.code, "BAD_MODE");
      assert.ok(err.modes.includes("plan"));
      assert.ok(err.permissionModes.includes("full-access"));
    }

    const absent = await fetch(`${BASE}/api/chat`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "hello no mode", cwd: join(ws, "proj") }),
    });
    assert.equal(absent.status, 202);
    const body = await absent.json();
    assert.equal(body.mode, "plan", "omitted mode must start in plan, not build");
    assert.equal(body.permissionMode, "plan");
    // drain this job so later suites are not starved by maxJobs=3
    const deadline = Date.now() + 10_000;
    for (;;) {
      const j = await (await fetch(`${BASE}/api/jobs/${body.jobId}`, { headers: auth })).json();
      if (["succeeded", "failed", "cancelled", "timeout"].includes(j.status)) break;
      if (Date.now() > deadline) throw new Error("mode-default job did not settle");
      await new Promise((r) => setTimeout(r, 100));
    }
  });

  it("accepts Full access and replays equivalent aliases using canonical identity", async () => {
    const payload = { text: "permission probe", mode: undefined };
    const headers = { "x-request-id": "perm-alias-replay" };
    const r = await chat({ ...payload, permissionMode: "full-access" }, headers);
    assert.equal(r.status, 202);
    const accepted = await r.json();
    assert.equal(accepted.mode, "yolo");
    assert.equal(accepted.permissionMode, "full-access");
    const job = await (await fetch(`${BASE}/api/jobs/${accepted.jobId}`, { headers: auth })).json();
    assert.equal(job.mode, "yolo");
    assert.equal(job.permissionMode, "full-access");
    for (const fields of [{ permissionMode: "allow-all" }, { permissionMode: "yolo" }, { mode: "yolo", permissionMode: "full-access" }]) {
      const replay = await chat({ ...payload, ...fields }, headers);
      assert.equal(replay.status, 200);
      const body = await replay.json();
      assert.equal(body.jobId, accepted.jobId);
      assert.equal(body.replayed, true);
      assert.equal(body.mode, "yolo");
      assert.equal(body.permissionMode, "full-access");
    }
    const conflict = await chat({ ...payload, permissionMode: "ask" }, headers);
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).code, "IDEMPOTENCY_CONFLICT");
    const { events } = await collectSse(accepted.jobId);
    assert.equal(events.at(-1)?.status, "succeeded");
    const detail = await (await fetch(`${BASE}/api/sessions/${events.at(-1).sessionId}`, { headers: auth })).json();
    assert.equal(detail.session.permissionMode, "full-access", "web-only session reads back the last job's mode");
  });
});

describe("session permission readback", () => {
  it("prefers persisted permission, falling back for malformed JSON and old schema", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { SessionStore } = await import("../server/sessions.js");
    const home2 = mkdtempSync(join(tmpdir(), "zc-permission-"));
    const ws2 = mkdtempSync(join(tmpdir(), "zc-permission-ws-"));
    const dbPath = join(home2, "cli", "db", "db.sqlite");
    mkdirSync(join(home2, "cli", "db"), { recursive: true });
    const db = new DatabaseSync(dbPath);
    let proc;
    try {
      db.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER);
        CREATE TABLE model_usage (session_id TEXT, provider_id TEXT, model_id TEXT, variant TEXT, mode TEXT, started_at INTEGER);
        CREATE TABLE session_target (session_id TEXT PRIMARY KEY, objective TEXT, status TEXT, tokens_used INTEGER, time_used_seconds INTEGER, time_created INTEGER, time_updated INTEGER);
      `);
      db.prepare("INSERT INTO session VALUES (?, ?, ?, 1, 2)").run("sess_perm", "Permission probe", ws2);
      db.exec("INSERT INTO model_usage VALUES ('sess_perm', 'fake', 'model', NULL, 'build', 2)");
      const store = new SessionStore(dbPath);
      const boot = await bootServer(PORT + 9, { homeDir: home2, wsDir: ws2 });
      proc = boot.proc;
      const detail = async () => {
        const r = await fetch(`${boot.base}/api/sessions/sess_perm`, { headers: auth });
        const { session, error } = await r.json();
        assert.equal(r.status, 200, error);
        return [session.mode, session.permissionMode];
      };
      assert.equal(store.get("sess_perm").mode, null, "column absent");
      assert.deepEqual(await detail(), ["build", "build"]);
      db.exec("ALTER TABLE session ADD COLUMN permission TEXT");
      const writePermission = db.prepare("UPDATE session SET permission = ? WHERE id = 'sess_perm'");
      writePermission.run('{"mode":"yolo"}');
      assert.equal(store.get("sess_perm").mode, "yolo");
      assert.deepEqual(await detail(), ["yolo", "full-access"]);
      writePermission.run('{not valid json');
      assert.equal(store.get("sess_perm").mode, null);
      assert.deepEqual(await detail(), ["build", "build"]);
      db.exec("DELETE FROM model_usage");
      assert.deepEqual(await detail(), [null, null]);
    } finally {
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        const exited = new Promise((resolve) => proc.once("exit", resolve));
        proc.kill();
        await exited;
      }
      db.close();
      rmSync(home2, { recursive: true, force: true });
      rmSync(ws2, { recursive: true, force: true });
    }
  });
});

describe("model catalog", () => {
  it("returns configured display names and default markers without exposing provider secrets", async () => {
    mkdirSync(join(home, "cli"), { recursive: true });
    writeFileSync(join(home, "cli", "config.json"), JSON.stringify({
      provider: {
        zai: {
          name: "Z.AI",
          options: { apiKey: "secret-key", baseURL: "https://example.invalid" },
          models: {
            "glm-5.3": { name: "GLM 5.3" },
            "glm-5.3-flash": {},
          },
        },
        openai: {
          name: "OpenAI",
          options: { apiKey: "another-secret" },
          models: { "gpt-5.2": { name: "GPT 5.2" } },
        },
      },
      model: { main: "zai/glm-5.3" },
    }));
    const r = await fetch(`${BASE}/api/models`, { headers: auth });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.deepEqual(j.models.map((m) => ({ ref: m.ref, providerName: m.providerName, displayName: m.displayName, isDefault: m.isDefault })), [
      { ref: "zai/glm-5.3", providerName: "Z.AI", displayName: "GLM 5.3", isDefault: true },
      { ref: "zai/glm-5.3-flash", providerName: "Z.AI", displayName: "glm-5.3-flash", isDefault: false },
      { ref: "openai/gpt-5.2", providerName: "OpenAI", displayName: "GPT 5.2", isDefault: false },
    ]);
    assert.equal(JSON.stringify(j).includes("secret-key"), false, "model catalog must not expose provider secrets");
    assert.equal(JSON.stringify(j).includes("another-secret"), false, "model catalog must not expose provider secrets");
    assert.equal(j.models[0].apiKey, undefined);
    assert.equal(j.models[0].baseURL, undefined);
  });
});

describe("paste-attachment previews (desktop parity)", () => {
  it("serves text pasted into the CLI under zcodeHome/tmp/paste-attachments", async () => {
    const dir = join(home, "tmp", "paste-attachments", "2026-01-01");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "pasted-text-x.txt"), "pasted payload");
    const r = await fetch(`${BASE}/api/files/${encodeURIComponent(join(dir, "pasted-text-x.txt"))}`, { headers: auth });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.content, "pasted payload");
  });
  it("still rejects host paths outside workspace roots", async () => {
    const outside = join(tmpdir(), "zc-outside-secret.txt");
    writeFileSync(outside, "secret");
    const r = await fetch(`${BASE}/api/files/${encodeURIComponent(outside)}`, { headers: auth });
    assert.equal(r.status, 403);
  });
  it("still rejects binary paste files", async () => {
    const dir = join(home, "tmp", "paste-attachments", "2026-01-02");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "pasted-image-x.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d]));
    const r = await fetch(`${BASE}/api/files/${encodeURIComponent(join(dir, "pasted-image-x.png"))}`, { headers: auth });
    assert.equal(r.status, 415);
  });
});

describe("ZWUI-048: file API routes (exact list route before the read catch-all)", () => {
  it("GET /api/files/list returns a directory listing, not a read of a file named 'list'", async () => {
    const r = await fetch(`${BASE}/api/files/list?dir=${encodeURIComponent(join(ws, "proj"))}`, { headers: auth });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.dir, join(ws, "proj"));
    assert.ok(Array.isArray(j.entries), "the exact /api/files/list route must win over /api/files/:path");
  });

  it("capability discovery requires the bearer token (401 without it, never a fake 'disabled')", async () => {
    const r = await fetch(`${BASE}/api/files/capability`);
    assert.equal(r.status, 401);
    const ok = await fetch(`${BASE}/api/files/capability`, { headers: auth });
    assert.equal(ok.status, 200);
    const j = await ok.json();
    assert.equal(j.enabled, true);
  });
});

describe("git capability discovery (no 403 polling when disabled)", () => {
  it("reports enabled and requires the bearer token", async () => {
    const noAuth = await fetch(`${BASE}/api/git/capability`);
    assert.equal(noAuth.status, 401);
    const r = await fetch(`${BASE}/api/git/capability`, { headers: auth });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { enabled: true });
  });
});

describe("ZWUI-106: /api/git/status real numstat (staged + unstaged)", () => {
  it("reports exact tracked insertions/deletions from a real repo", async () => {
    const repo = join(ws, "gitproj");
    mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\n");
    git("add", "a.txt");
    git("commit", "-qm", "init");
    // staged: +2 -1 ; then unstaged on top: +1 -0 ; untracked: no numstat
    writeFileSync(join(repo, "a.txt"), "one\nTWO\nthree\nfour\n");
    git("add", "a.txt");
    writeFileSync(join(repo, "a.txt"), "one\nTWO\nthree\nfour\nfive\n");
    writeFileSync(join(repo, "new.txt"), "untracked\n");
    const r = await fetch(`${BASE}/api/git/status?cwd=${encodeURIComponent(repo)}`, { headers: auth });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.deepEqual(j.stats, { insertions: 3, deletions: 1 });
    assert.ok(j.entries.some((e) => e.path === "a.txt"), "tracked change listed");
    assert.ok(j.entries.some((e) => e.path === "new.txt"), "untracked listed as file only");
  });
});

describe("Changes diff", () => {
  function initRepo() {
    const repo = mkdtempSync(join(ws, "diffproj-"));
    const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
    git("init", "-q"); git("config", "user.email", "t@t"); git("config", "user.name", "t");
    const write = (path, contents) => writeFileSync(join(repo, path), contents);
    const commit = () => { git("add", "."); git("commit", "-qm", "init"); };
    return { repo, git, write, commit };
  }

  async function request(route, cwd, path, kind) {
    const params = new URLSearchParams({ cwd });
    if (path !== undefined) params.set("path", path);
    if (kind !== undefined) params.set("kind", kind);
    const r = await fetch(`${BASE}/api/git/${route}?${params}`, { headers: auth });
    return { status: r.status, j: await r.json() };
  }
  const diff = (cwd, path, kind) => request("diff", cwd, path, kind);
  async function patch(cwd, path, kind) {
    const r = await diff(cwd, path, kind);
    assert.equal(r.status, 200, JSON.stringify(r.j));
    return r.j.diff;
  }

  it("serves staged-only edits, tracked deletions, and untracked files; rejects traversal", async () => {
    const { repo, git, write, commit } = initRepo();
    mkdirSync(join(repo, "gone"));
    write("gone/file.txt", "deleted\n");
    write("a.txt", "one\n");
    commit();
    rmSync(join(repo, "gone"), { recursive: true });
    write("a.txt", "one\nstaged-line\n"); git("add", "a.txt");
    write("new.txt", "fresh\nlines\n");
    write("café.png", Buffer.from([0, 1, 2]));
    assert.match(await patch(repo, "a.txt"), /^\+staged-line$/m);
    assert.match(await patch(repo, "gone/file.txt"), /^-deleted$/m);
    assert.match(await patch(repo, "new.txt"), /^\+fresh\n\+lines$/m);
    assert.match(await patch(repo, "café.png"), /^Binary files .* differ$/m);
    assert.equal((await diff(repo, "../outside.txt")).status, 400);
  });

  it("round-trips porcelain paths and shows a rename plus only its edit", async () => {
    const { repo, git, write, commit } = initRepo();
    const from = "café -> old name.txt", to = "résumé -> new name.txt";
    const original = "same line\n".repeat(8);
    write(from, original);
    commit();
    git("mv", "--", from, to);
    mkdirSync(join(repo, "new dir"));
    const untracked = 'new dir/日本語 "file".txt';
    write(untracked, "fresh\n");
    const status = await request("status", repo);
    assert.equal(status.status, 200);
    assert.deepEqual(status.j.entries, [
      { status: "R ", path: to, origPath: from },
      { status: "??", path: untracked },
    ]);
    assert.match(await patch(repo, status.j.entries[1].path), /^\+fresh$/m);
    const pure = await patch(repo, status.j.entries[0].path);
    assert.match(pure, /^similarity index 100%\nrename from .*\nrename to /m);
    assert.doesNotMatch(pure, /^@@/m);
    write(to, original + "one small edit\n");
    const edited = await patch(repo, to);
    assert.match(edited, /^rename from .*\nrename to /m);
    assert.deepEqual(edited.match(/^\+(?!\+\+ ).*$/gm), ["+one small edit"]);
    assert.doesNotMatch(edited, /^new file mode /m);
  });

  it("treats paths literally and keeps a subdirectory request scoped", async () => {
    const { repo, git, write, commit } = initRepo();
    const sub = join(repo, "sub");
    mkdirSync(sub);
    write("a.txt", "before\n");
    write("sub/[ab].txt", "brackets\n");
    write("sub/a.txt", "before\n");
    commit();
    write("a.txt", "outside\n");
    write("sub/a.txt", "other\n");
    write("sub/[ab].txt", "literal\n");
    git("--literal-pathspecs", "add", "sub/[ab].txt");
    const p = await patch(sub, "[ab].txt");
    assert.match(p, /^\+literal$/m);
    assert.doesNotMatch(p, /outside|other/);
    assert.doesNotMatch(await patch(sub), /outside/);
    for (const invalid of ["", ".", "./", "../a.txt"]) assert.equal((await diff(sub, invalid)).status, 400);
    for (const magic of [":(top)a.txt", ":(glob)**/*.txt"]) assert.equal((await diff(sub, magic)).status, 404);
    const status = await request("status", sub);
    assert.deepEqual(status.j.entries, [{ status: "M ", path: "[ab].txt" }, { status: " M", path: "a.txt" }]);
  });

  it("round-trips subdirectory status paths to copyable repo-relative patches", async () => {
    const { repo, git, write, commit } = initRepo();
    const sub = join(repo, "sub");
    mkdirSync(sub);
    write("a.txt", "before\n");
    write("sub/a.txt", "before\n");
    commit();
    write("sub/a.txt", "after\n");
    write("sub/new.txt", "fresh\n");
    const { status, j } = await request("status", sub);
    assert.equal(status, 200, JSON.stringify(j));
    assert.deepEqual(j.entries, [{ status: " M", path: "a.txt" }, { status: "??", path: "new.txt" }]);
    const tracked = await patch(sub, j.entries[0].path, "tracked");
    const untracked = await patch(sub, j.entries[1].path, "untracked");
    assert.match(tracked, /^diff --git a\/sub\/a\.txt b\/sub\/a\.txt$/m);
    assert.match(untracked, /^diff --git a\/sub\/new\.txt b\/sub\/new\.txt$/m);
    assert.equal(await patch(sub), tracked);
    assert.equal((await diff(sub, "new.txt", "tracked")).status, 404);
    const apply = (cwd, input, ...args) => execFileSync("git", ["apply", "--cached", ...args, "-"], { cwd, input });
    apply(repo, tracked + untracked, "--check");
    apply(sub, tracked + untracked);
    assert.equal(git("show", ":a.txt").toString(), "before\n");
    assert.equal(git("show", ":sub/a.txt").toString(), "after\n");
    assert.equal(git("show", ":sub/new.txt").toString(), "fresh\n");
  });

  it("shows deletion of the original when a staged rename destination is deleted", async () => {
    const { repo, git, write, commit } = initRepo();
    const sub = join(repo, "sub");
    mkdirSync(sub);
    write("sub/old name.txt", "original\n");
    commit();
    git("mv", "sub/old name.txt", "sub/new name.txt");
    unlinkSync(join(sub, "new name.txt"));
    const { status, j } = await request("status", sub);
    assert.equal(status, 200, JSON.stringify(j));
    assert.deepEqual(j.entries, [{ status: "RD", path: "new name.txt", origPath: "old name.txt" }]);
    const p = await patch(sub, j.entries[0].path, "tracked");
    assert.match(p, /^diff --git a\/sub\/old name\.txt b\/sub\/old name\.txt$/m);
    assert.match(p, /^deleted file mode /m);
    assert.match(p, /^-original$/m);
    assert.doesNotMatch(p, /zcode-no-net-diff/);
    // Reset the index to the patch's base, then verify the actual net patch.
    git("reset", "-q", "HEAD");
    execFileSync("git", ["apply", "--cached", "--check", "-"], { cwd: sub, input: p });
  });

  it("distinguishes the staged deletion and retained untracked file after rm --cached", async () => {
    const { repo, git, write, commit } = initRepo();
    write("a.txt", "original\n");
    write("tracked.txt", "unchanged\n");
    write(".gitignore", "ignored.txt\n");
    commit();
    git("rm", "--cached", "a.txt");
    write("a.txt", "retained contents\n");
    write("ignored.txt", "ignored contents\n");
    const { status, j } = await request("status", repo);
    assert.equal(status, 200);
    assert.deepEqual(j.entries, [{ status: "D ", path: "a.txt" }, { status: "??", path: "a.txt" }]);
    const deletion = await patch(repo, j.entries[0].path, "tracked");
    assert.match(deletion, /^deleted file mode /m);
    assert.match(deletion, /^-original$/m);
    assert.equal(await patch(repo, "a.txt"), deletion);
    const addition = await patch(repo, j.entries[1].path, "untracked");
    assert.match(addition, /^new file mode /m);
    assert.match(addition, /^\+retained contents$/m);
    for (const file of ["tracked.txt", "ignored.txt"]) assert.equal((await diff(repo, file, "untracked")).status, 404);
    assert.equal((await diff(repo, "a.txt", "bogus")).status, 400);
    assert.equal((await diff(repo, undefined, "untracked")).status, 400);
  });

  it("rejects symlinked directory escapes but diffs final symlinks, including to directories", async () => {
    const { repo } = initRepo();
    const outside = mkdtempSync(join(tmpdir(), "zc-diff-outside-"));
    try {
      writeFileSync(join(outside, "null"), "outside-secret\n");
      const alias = `${repo}-alias`;
      symlinkSync(repo, alias, "dir");
      symlinkSync(outside, join(repo, "escape"), "dir");
      symlinkSync(join(outside, "null"), join(repo, "file-link"));
      const escaped = await diff(alias, "escape/null");
      assert.equal(escaped.status, 400);
      assert.doesNotMatch(JSON.stringify(escaped.j), /outside-secret/);
      for (const [link, target] of [["escape", outside], ["file-link", join(outside, "null")]]) {
        const p = await patch(alias, link);
        assert.match(p, /^new file mode 120000$/m);
        assert.ok(p.includes(`\n+${target}\n`));
        assert.doesNotMatch(p, /outside-secret/);
      }
    } finally { rmSync(outside, { recursive: true }); }
  });

  it("rejects NUL in path or cwd without taking down the server", async () => {
    const { repo, write } = initRepo();
    write("ok", "still alive\n");
    assert.equal((await diff(repo, "bad\0path")).status, 400);
    assert.equal((await diff(`${repo}\0`, "ok")).status, 400);
    assert.equal((await request("status", `${repo}\0`)).status, 400);
    assert.match(await patch(repo, "ok"), /^\+still alive$/m);
  });

  it("rejects non-repos, ignored files, .git metadata, and broken HEAD", async () => {
    const dir = mkdtempSync(join(ws, "diff-not-a-repo-"));
    writeFileSync(join(dir, "file"), "private contents\n");
    const { repo, git, write } = initRepo();
    write(".gitignore", "ignored\n");
    write("ignored", "private contents\n");
    write("untracked", "private contents\n");
    const ref = git("symbolic-ref", "HEAD").toString().trim();
    write(`.git/${ref}`, "1".repeat(40) + "\n"); // ref exists but its object does not
    for (const [cwd, path, code] of [[dir, "file", 422], [repo, "untracked", 422], [repo, ".git/config", 400]]) {
      const r = await diff(cwd, path);
      assert.equal(r.status, code, JSON.stringify(r.j));
      assert.doesNotMatch(JSON.stringify(r.j), /private contents/);
    }
    unlinkSync(join(repo, ".git", ref));
    assert.equal((await diff(repo, "ignored")).status, 404);
  });

  it("rejects oversized diffs and handles '-' as a filename", async () => {
    const { repo, git, write } = initRepo();
    write("large", "x".repeat(4 * 1024 * 1024 + 1));
    write("-", "not stdin\n");
    assert.equal((await diff(repo, "large")).status, 413);
    git("add", "large");
    assert.equal((await diff(repo, "large")).status, 413);
    const dash = await patch(repo, "-");
    assert.match(dash, /^diff --git a\/- b\/-$/m);
    assert.match(dash, /^\+not stdin$/m);
  });

  it("explains staged and unstaged edits that cancel out against HEAD", async () => {
    const { repo, git, write, commit } = initRepo();
    write("cancel.txt", "original\n");
    commit();
    write("cancel.txt", "staged\n");
    git("add", "cancel.txt");
    write("cancel.txt", "original\n");
    assert.equal(await patch(repo, "cancel.txt"), 'zcode-no-net-diff "cancel.txt"\n');
  });

  it("shows a single net patch from the empty tree on an unborn branch", async () => {
    const { repo, git, write } = initRepo();
    write("gone", "staged then deleted\n");
    write("kept", "still staged\n");
    git("add", ".");
    unlinkSync(join(repo, "gone"));
    assert.equal(await patch(repo, "gone"), "");
    const net = await patch(repo);
    assert.equal(net, await patch(repo, "kept"));
    assert.match(net, /^\+still staged$/m);
    assert.doesNotMatch(net, /gone|staged then deleted/);
  });
});

describe("T04 safe content path", () => {
  it("serves the SPA shell on deep links", async () => {
    const r = await fetch(`${BASE}/w/demo`);
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.ok(html.includes('<div id="root">'));
  });
  it("blocks path traversal on uploaded media", async () => {
    const r = await fetch(`${BASE}/api/uploads/..%2F..%2Fserver%2Findex.js`, { headers: auth });
    assert.equal(r.status, 404);
  });
  it("rejects malformed base64 uploads", async () => {
    const r = await fetch(`${BASE}/api/upload`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "x.png", data: "!!!not-base64###" }),
    });
    assert.equal(r.status, 400);
  });
  it("rejects attachment paths outside the uploads dir", async () => {
    const r = await chat({ text: "x", attachments: ["/etc/passwd"] });
    assert.equal(r.status, 400);
    const j = await r.json();
    assert.match(j.error, /uploaded via \/api\/upload/);
  });
});

describe("ZWUI-007 job status + idempotent submission", () => {
  it("same X-Request-Id returns the same job (replayed:true)", async () => {
    const r1 = await chat({ text: "idem" }, { "x-request-id": "req-1" });
    assert.equal(r1.status, 202);
    const j1 = await r1.json();
    const r2 = await chat({ text: "idem" }, { "x-request-id": "req-1" });
    assert.equal(r2.status, 200);
    const j2 = await r2.json();
    assert.equal(j1.jobId, j2.jobId);
    assert.equal(j2.replayed, true);
  });

  it("GET /api/jobs/:id exposes the immutable status machine", async () => {
    const r = await chat({ text: "status" });
    const { jobId } = await r.json();
    const s = await fetch(`${BASE}/api/jobs/${jobId}`, { headers: auth });
    const j = await s.json();
    assert.equal(j.jobId, jobId);
    assert.ok(["queued", "running", "succeeded", "failed", "cancelled", "timeout"].includes(j.status));
    assert.equal(typeof j.createdAt, "number");
    // terminal snapshot is stable across polls
    await new Promise((res) => setTimeout(res, 1500));
    const s2 = await fetch(`${BASE}/api/jobs/${jobId}`, { headers: auth });
    const j2 = await s2.json();
    assert.equal(j2.status, "succeeded");
  });
});

describe("ZWUI-008 SSE v2", () => {
  it("streams the fake CLI run to completion with numbered events", async () => {
    const r = await chat({ text: "hello stream" });
    const { jobId } = await r.json();
    const { events, ids } = await collectSse(jobId);
    assert.ok(ids.length >= 5, "expected several numbered events");
    assert.deepEqual(ids, ids.slice().sort((a, b) => a - b).filter((v, i, a) => a.indexOf(v) === i));
    const done = events.find((e) => e.kind === "done");
    assert.ok(done, "stream ends with done");
    assert.equal(done.exitCode, 0);
    const line = events.find((e) => e.kind === "line" && e.line?.type === "turn.completed");
    assert.match(line.line.payload.response, /echo:hello stream/);
  });

  it("replays from Last-Event-ID without duplicating events", async () => {
    const r = await chat({ text: "replay me" });
    const { jobId } = await r.json();
    await collectSse(jobId, { ms: 3000 });
    const { events, ids } = await collectSse(jobId, { lastEventId: 2, ms: 3000 });
    assert.ok(ids.every((id) => id > 2), "replay starts after the cursor");
    assert.ok(events.some((e) => e.kind === "done"), "done re-delivered on terminal stream");
  });

  it("issues job-scoped tickets; tickets authenticate SSE without bearer", async () => {
    const r = await chat({ text: "ticket" });
    const { jobId } = await r.json();
    const tr = await fetch(`${BASE}/api/sse-ticket`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ jobId }),
    });
    const { ticket } = await tr.json();
    // collectTicketSse sends NO bearer — the ticket is the only credential
    const noAuth = await collectTicketSse(jobId, { ticket, ms: 6000 });
    assert.equal(noAuth.status, 200);
    assert.ok(noAuth.events.some((e) => e.kind === "done"), "ticket-authenticated stream reaches done");
    assert.ok(!noAuth.events.some((e) => e.kind === "ticket-expired"), "a fresh ticket must not be flagged expired");
    // ZWUI-061: a stale/foreign ticket gets the distinguishable rotation
    // marker (200 SSE), while a missing ticket is a bare 401
    const wrong = await collectTicketSse(jobId, { ticket: "deadbeef", ms: 3000 });
    assert.equal(wrong.status, 200);
    assert.equal(wrong.events[0]?.kind, "ticket-expired", "foreign ticket must get the ticket-expired marker");
    const none = await fetch(`${BASE}/api/events/${jobId}`);
    assert.equal(none.status, 401);
    await none.text();
  });

  it("ZWUI-061: tickets are single-use — a replayed ticket gets ticket-expired, not events", async () => {
    const r = await chat({ text: "single use ticket" });
    const { jobId } = await r.json();
    const tr = await fetch(`${BASE}/api/sse-ticket`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ jobId }),
    });
    const { ticket } = await tr.json();
    const first = await collectTicketSse(jobId, { ticket, ms: 6000 });
    assert.ok(first.events.some((e) => e.kind === "done"), "first ticket use streams the run");
    assert.ok(!first.events.some((e) => e.kind === "ticket-expired"), "first use must not be flagged expired");
    const replay = await collectTicketSse(jobId, { ticket, ms: 3000 });
    assert.equal(replay.status, 200);
    assert.ok(replay.events.some((e) => e.kind === "ticket-expired"), "replayed ticket must get the rotation marker");
    assert.ok(!replay.events.some((e) => e.kind === "line"), "a replayed ticket must not stream events");
  });
});

describe("ZWUI-018 history error surfacing", () => {
  it("503 DB_MISSING when the database does not exist", async () => {
    const r = await fetch(`${BASE}/api/sessions?cwd=${encodeURIComponent(join(ws, "proj"))}`, { headers: auth });
    assert.equal(r.status, 503);
    const j = await r.json();
    assert.equal(j.code, "DB_MISSING");
  });
});

describe("FAKE_MODE=fail run", () => {
  it("streams turn.failed and the job terminates failed", async () => {
    // a second server with the failing fake CLI (isolated port + home)
    const PORT2 = PORT + 1;
    const ws2 = mkdtempSync(join(tmpdir(), "zc-fail-"));
    const failing = spawn(process.execPath, [join(SERVER_ROOT, "server", "index.js")], {
      env: {
        ...process.env,
        PORT: String(PORT2),
        HOST: "127.0.0.1",
        ZCODE_WEB_TOKEN: TOKEN,
        ZCODE_CLI_ENTRY: join(SERVER_ROOT, "scripts", "fake-cli.mjs"),
        FAKE_MODE: "fail",
        ZCODE_WORKSPACE_ROOT: ws2,
        ZCODE_HOME: mkdtempSync(join(tmpdir(), "zc-home-")),
      },
      stdio: "ignore",
    });
    try {
      const base2 = `http://127.0.0.1:${PORT2}`;
      await new Promise((resolve, reject) => {
        const t = setInterval(async () => {
          try {
            const r = await fetch(`${base2}/api/health`, { headers: { authorization: `Bearer ${TOKEN}` } });
            if (r.ok) { clearInterval(t); resolve(); }
          } catch {}
        }, 100);
        setTimeout(() => reject(new Error("server2 boot timeout")), 8000);
      });
      const r = await fetch(`${base2}/api/chat`, {
        method: "POST",
        headers: { ...auth },
        body: JSON.stringify({ text: "doomed", cwd: ws2, mode: "plan" }),
      });
      const { jobId } = await r.json();
      const events = [];
      const res = await fetch(`${base2}/api/events/${jobId}`, { headers: { authorization: `Bearer ${TOKEN}` } });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const { value, done } = await Promise.race([
          reader.read(),
          new Promise((res2) => setTimeout(() => res2({ done: true }), deadline - Date.now())),
        ]);
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line.startsWith("data: ")) {
            const ev = JSON.parse(line.slice(6));
            events.push(ev);
            if (ev.kind === "done") {
              assert.notEqual(ev.exitCode, 0);
              assert.ok(events.some((e) => e.kind === "line" && e.line?.type === "turn.failed"));
              failing.kill();
              return;
            }
          }
        }
      }
      assert.fail("did not reach done");
    } finally {
      failing.kill();
    }
  });
});

// ZWUI-018 regression: the transcript part-window must keep the NEWEST parts
// (hourly-automation sessions exceed 2000 parts; the old ascending LIMIT
// silently hid the latest turns — the ones the desktop shows), and reasoning
// parts must never bleed into the rendered answer.
describe("SessionStore.transcript newest-parts window", async () => {
  const { SessionStore } = await import("../server/sessions.js");
  const { DatabaseSync } = await import("node:sqlite");

  it("returns the newest turns of a session past 2000 parts and excludes reasoning", () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-store-"));
    const dbPath = join(dir, "db.sqlite");
    const db = new DatabaseSync(dbPath, { timeout: 10000 });
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER);
    `);
    db.prepare("INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
      .run("sess_t", "t", "/tmp", 1, 2);
    const insMsg = db.prepare("INSERT INTO message (id, session_id, data, sequence) VALUES (?,?,?,?)");
    const insPart = db.prepare("INSERT INTO part (id, message_id, session_id, data, sequence) VALUES (?,?,?,?,?)");
    db.exec("BEGIN");
    const N = 800; // 800 messages × 3 parts = 2400 parts > the old 2000 cutoff
    for (let i = 0; i < N; i++) {
      const mid = `msg_${i}`;
      insMsg.run(mid, "sess_t", JSON.stringify({ role: "assistant" }), i);
      insPart.run(`p_${i}_a`, mid, "sess_t", JSON.stringify({ type: "step-start" }), 0);
      insPart.run(`p_${i}_t`, mid, "sess_t", JSON.stringify({ type: "text", text: `turn-${i} body` }), 1);
      insPart.run(`p_${i}_r`, mid, "sess_t", JSON.stringify({ type: "reasoning", text: `secret-reasoning-${i}` }), 2);
    }
    // the newest message carries the gate table exactly like the desktop shows
    const last = `msg_${N}`;
    insMsg.run(last, "sess_t", JSON.stringify({ role: "assistant" }), N);
    insPart.run(`p_${N}_t`, last, "sess_t", JSON.stringify({
      type: "text",
      text: "| Gate | Status |\n| --- | --- |\n| Full verify gate | Green in CI |",
    }), 0);
    insPart.run(`p_${N}_r`, last, "sess_t", JSON.stringify({ type: "reasoning", text: "secret-reasoning-final" }), 1);
    db.exec("COMMIT");
    db.close();

    const store = new SessionStore(dbPath);
    const page = store.transcript("sess_t", { limit: 5, offset: 0 });
    const newest = page.turns[page.turns.length - 1];
    assert.ok(newest.text.includes("| Gate | Status |"), "newest turn (past the old 2000-part cutoff) must be present");
    assert.ok(newest.text.includes("Full verify gate"), "table body preserved verbatim");
    assert.ok(!page.turns.some((t) => t.text.includes("secret-reasoning")), "reasoning parts must not bleed into answers");
    assert.ok(page.total >= N, `expected >= ${N} turns, got ${page.total}`);
    // pagination from newest still works
    const older = store.transcript("sess_t", { limit: 5, offset: 5 });
    assert.notEqual(older.turns[older.turns.length - 1].text, newest.text);
  });
});

// ZWUI-058: CLI-internal messages must never surface as chat turns —
// synthetic runtime reminders (model-only context replay), hidden-transcript
// messages, and compaction summary markers. The visible "context compacted"
// separator still renders from the compaction timeline part.
describe("SessionStore.transcript hides CLI-internal messages", async () => {
  const { SessionStore } = await import("../server/sessions.js");
  const { DatabaseSync } = await import("node:sqlite");

  it("skips synthetic, model-only, hidden, and compaction-summary messages", () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-store-"));
    const dbPath = join(dir, "db.sqlite");
    const db = new DatabaseSync(dbPath, { timeout: 10000 });
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER);
    `);
    db.prepare("INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
      .run("sess_int", "t", "/tmp", 1, 2);
    const insMsg = db.prepare("INSERT INTO message (id, session_id, data, sequence) VALUES (?,?,?,?)");
    const insPart = db.prepare("INSERT INTO part (id, message_id, session_id, data, sequence) VALUES (?,?,?,?,?)");
    const rows = [
      { seq: 0, msg: { role: "user" }, part: { type: "text", text: "what is the port" } },
      // assistant answer (visible)
      { seq: 1, msg: { role: "assistant", time: { completed: 99 } }, part: { type: "text", text: "port 3000" } },
      // synthetic model-only reminder replaying context (ZWUI-058 leak)
      { seq: 2, msg: { role: "user", synthetic: true, visibility: "model-only",
          semantics: { transcriptVisibility: "hidden" } },
        part: { type: "text", text: "Called the Read tool with input SECRET-INTERNAL" } },
      // compaction summary marker (mid-turn auto-compaction)
      { seq: 3, msg: { role: "user", summary: { title: "Compact summary", body: "Summary: internal" } },
        part: { type: "text", text: "Summary: internal" } },
      // a follow-up that must still render after the hidden rows
      { seq: 4, msg: { role: "user" }, part: { type: "text", text: "thanks" } },
    ];
    rows.forEach((r, i) => {
      const mid = `m${i}`;
      insMsg.run(mid, "sess_int", JSON.stringify(r.msg), r.seq);
      insPart.run(`p${i}`, mid, "sess_int", JSON.stringify(r.part), 0);
    });
    db.close();

    const store = new SessionStore(dbPath);
    const page = store.transcript("sess_int", { limit: 50 });
    const texts = page.turns.map((t) => t.text).join("\n");
    assert.ok(!texts.includes("SECRET-INTERNAL"), "synthetic model-only reminder must be hidden");
    assert.ok(!texts.includes("Summary: internal"), "compaction summary marker must be hidden");
    assert.ok(texts.includes("what is the port"), "real user turn kept");
    assert.ok(texts.includes("port 3000"), "real answer kept");
    assert.ok(texts.includes("thanks"), "follow-up after hidden rows kept");
    assert.equal(page.turns.length, 3);
  });
});

// Desktop parity: timeline separators (model switches, compactions, forks,
// goal verification) interleave with the transcript instead of vanishing.
describe("SessionStore.transcript timeline separators", async () => {
  const { SessionStore } = await import("../server/sessions.js");
  const { DatabaseSync } = await import("node:sqlite");

  it("emits model_change, compaction (deduped), fork and verification entries", () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-store-"));
    const dbPath = join(dir, "db.sqlite");
    const db = new DatabaseSync(dbPath, { timeout: 10000 });
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER);
    `);
    db.prepare("INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
      .run("sess_tl", "tl", "/tmp", 1, 2);
    const insMsg = db.prepare("INSERT INTO message (id, session_id, data, sequence) VALUES (?,?,?,?)");
    const insPart = db.prepare("INSERT INTO part (id, message_id, session_id, data, sequence) VALUES (?,?,?,?,?)");
    // a user turn, then an assistant turn carrying separators + an answer
    insMsg.run("m0", "sess_tl", JSON.stringify({ role: "user" }), 0);
    insPart.run("m0_p", "m0", "sess_tl", JSON.stringify({ type: "text", text: "hello" }), 0);
    insMsg.run("m1", "sess_tl", JSON.stringify({ role: "assistant" }), 1);
    insPart.run("m1_mc", "m1", "sess_tl", JSON.stringify({
      type: "timeline", timelineType: "model_change",
      fromModel: { providerID: "builtin:zai", modelID: "GLM-5.3" },
      toModel: { providerID: "p1", modelID: "gemini-3.8" },
    }), 0);
    // compaction is stored twice: timeline part + compaction part, same operationId
    insPart.run("m1_c1", "m1", "sess_tl", JSON.stringify({
      type: "timeline", timelineType: "context_compaction", operationId: "cmp_1",
      preCompactTokenCount: 196364, postCompactTokenCount: 311908, truePostCompactTokenCount: 5174,
    }), 1);
    insPart.run("m1_c2", "m1", "sess_tl", JSON.stringify({
      type: "compaction", operationId: "cmp_1", trigger: "manual", auto: false,
      preCompactTokenCount: 196364, postCompactTokenCount: 311908, truePostCompactTokenCount: 5174,
    }), 2);
    insPart.run("m1_t", "m1", "sess_tl", JSON.stringify({ type: "text", text: "answer body" }), 3);
    // separator-only assistant turn (fork) and a failed verification
    insMsg.run("m2", "sess_tl", JSON.stringify({ role: "assistant" }), 2);
    insPart.run("m2_f", "m2", "sess_tl", JSON.stringify({
      type: "timeline", timelineType: "session_fork", parentSessionId: "sess_parent_abcd1234-0000",
    }), 0);
    insMsg.run("m3", "sess_tl", JSON.stringify({ role: "assistant" }), 3);
    insPart.run("m3_g", "m3", "sess_tl", JSON.stringify({
      type: "timeline", timelineType: "goal_verification", verification: { passed: false },
    }), 0);
    db.close();

    const store = new SessionStore(dbPath);
    const page = store.transcript("sess_tl", { limit: 50 });
    const kinds = page.turns.flatMap((t) => (t.timeline || []).map((e) => e.kind + ":" + e.label));
    assert.ok(kinds.includes("model_change:Model changed"), "model_change entry present");
    const mc = page.turns.flatMap((t) => t.timeline || []).find((e) => e.kind === "model_change");
    assert.equal(mc.detail, "GLM-5.3 → gemini-3.8");
    const comps = page.turns.flatMap((t) => t.timeline || []).filter((e) => e.kind === "compaction");
    assert.equal(comps.length, 1, "timeline + compaction twins collapse to one entry");
    assert.equal(comps[0].detail, "196k → 5k tokens");
    assert.ok(kinds.includes("session_fork:Session forked"), "fork separator present");
    const forkTurn = page.turns.find((t) => (t.timeline || []).some((e) => e.kind === "session_fork"));
    assert.equal(forkTurn.text, "", "separator-only turns carry no text");
    assert.ok(kinds.includes("goal_verification:Goal verification"), "verification separator present");
    const gv = page.turns.flatMap((t) => t.timeline || []).find((e) => e.kind === "goal_verification");
    assert.equal(gv.detail, "not passed");
    // no internal bookkeeping leaks
    assert.ok(JSON.stringify(page.turns).includes('"op"') === false, "operationId bookkeeping must not leak");
    // separator-only turns count toward the page (they render as dividers)
    assert.ok(page.turns.some((t) => !t.text && (t.timeline || []).length > 0 && !(t.tools || []).length));
  });
});

// Turn footers read the same rows the desktop's "Worked for Xs" footers do:
// turn_usage durations, error kept as data (not inline text), and runActive
// from the newest assistant message lacking time.completed.
describe("SessionStore turn durations + runActive", async () => {
  const { SessionStore } = await import("../server/sessions.js");
  const { DatabaseSync } = await import("node:sqlite");

  function makeDb(dbPath) {
    const db = new DatabaseSync(dbPath, { timeout: 10000 });
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER);
      CREATE TABLE turn_usage (session_id TEXT, turn_id TEXT, user_message_id TEXT, status TEXT, started_at INTEGER, completed_at INTEGER, duration_ms INTEGER);
    `);
    return db;
  }

  it("attaches turn_usage duration to the last assistant turn and keeps errors as data", () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-store-"));
    const dbPath = join(dir, "db.sqlite");
    const db = makeDb(dbPath);
    db.prepare("INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
      .run("sess_du", "du", "/tmp", 1, 2);
    const insMsg = db.prepare("INSERT INTO message (id, session_id, data, sequence) VALUES (?,?,?,?)");
    const insPart = db.prepare("INSERT INTO part (id, message_id, session_id, data, sequence) VALUES (?,?,?,?,?)");
    insMsg.run("mu", "sess_du", JSON.stringify({ role: "user", time: { created: 1000 } }), 0);
    insPart.run("mu_p", "mu", "sess_du", JSON.stringify({ type: "text", text: "do it" }), 0);
    // two assistant messages in the exchange (multi-step): duration lands on the LAST
    insMsg.run("ma1", "sess_du", JSON.stringify({ role: "assistant", time: { created: 2000, completed: 3000 } }), 1);
    insPart.run("ma1_p", "ma1", "sess_du", JSON.stringify({ type: "step-start" }), 0);
    insPart.run("ma1_t", "ma1", "sess_du", JSON.stringify({ type: "tool", tool: "Bash", state: { status: "completed", input: { command: "ls" } } }), 1);
    insPart.run("ma1_f", "ma1", "sess_du", JSON.stringify({ type: "step-finish", tokens: { total: 1200 } }), 2);
    insMsg.run("ma2", "sess_du", JSON.stringify({ role: "assistant", time: { created: 4000, completed: 5500 } }), 2);
    insPart.run("ma2_t", "ma2", "sess_du", JSON.stringify({ type: "text", text: "done, here you go" }), 0);
    insPart.run("ma2_f", "ma2", "sess_du", JSON.stringify({ type: "step-finish", tokens: { total: 300 } }), 1);
    // a failed exchange: message carries msg.error, NO "⚠" text
    insMsg.run("mu2", "sess_du", JSON.stringify({ role: "user", time: { created: 6000 } }), 3);
    insPart.run("mu2_p", "mu2", "sess_du", JSON.stringify({ type: "text", text: "again" }), 0);
    insMsg.run("ma3", "sess_du", JSON.stringify({ role: "assistant", time: { created: 7000, completed: 12391 }, error: { data: { message: "[1308][Usage limit reached]" } } }), 4);
    insPart.run("ma3_f", "ma3", "sess_du", JSON.stringify({ type: "step-finish", tokens: { total: 44 } }), 0);
    db.prepare("INSERT INTO turn_usage (session_id, turn_id, user_message_id, status, started_at, completed_at, duration_ms) VALUES (?,?,?,?,?,?,?)")
      .run("sess_du", "t1", "mu", "completed", 1000, 5500, 4500);
    db.prepare("INSERT INTO turn_usage (session_id, turn_id, user_message_id, status, started_at, completed_at, duration_ms) VALUES (?,?,?,?,?,?,?)")
      .run("sess_du", "t2", "mu2", "error", 6000, 11391, 5391);
    db.close();

    const store = new SessionStore(dbPath);
    const page = store.transcript("sess_du", { limit: 50 });
    const lastAssistant = [...page.turns].reverse().find((t) => t.role === "assistant" && t.text.includes("here you go"));
    assert.equal(lastAssistant.durationMs, 4500, "turn_usage duration attaches to the exchange's last assistant turn");
    const firstAssistant = page.turns.find((t) => t.role === "assistant" && (t.tools || []).length);
    assert.ok(!firstAssistant.durationMs, "mid-exchange assistant turns carry no footer duration");
    // ZWUI-067: contextTokens is the LATEST step-finish total (each step
    // re-feeds the context) — the chip's "current context", not the sum
    assert.equal(page.contextTokens, 44, "latest step-finish total wins over the sum");
    assert.equal(page.tokensTotal, 1544, "tokensTotal remains the all-steps sum");
    // ZWUI-077: session-level worked time — the sum of completed turn_usage rows
    assert.equal(store.workedMs("sess_du"), 9891, "workedMs sums completed-turn durations");
    const failed = page.turns.find((t) => t.error);
    assert.ok(failed, "failed turn present");
    assert.equal(failed.text, "", "failed turn renders no inline text");
    assert.ok(failed.error.includes("Usage limit reached"), "raw error kept as data");
    assert.equal(failed.durationMs, 5391);
    // turns carry their message id — the web merges incremental updates by it
    assert.ok(page.turns.every((t) => typeof t.id === "string" && t.id.length > 0), "turn ids present");
    // byline timestamps: message time.created exposed as createdAt (epoch ms)
    assert.equal(lastAssistant.createdAt, 4000, "assistant turn exposes its message creation time");
    const userTurn = page.turns.find((t) => t.role === "user");
    assert.equal(userTurn.createdAt, 1000, "user turn exposes its message creation time");
    assert.ok(page.turns.every((t) => t.createdAt === null || typeof t.createdAt === "number"), "createdAt is number or null");
  });

  it("workedMs treats a store without turn_usage (older CLI) as zero, never an error", () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-store-"));
    const dbPath = join(dir, "db.sqlite");
    const db = new DatabaseSync(dbPath, { timeout: 10000 });
    db.exec("CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT)");
    db.close();
    const store = new SessionStore(dbPath);
    assert.equal(store.workedMs("sess_missing"), 0);
  });

  it("todos returns the checklist ordered by position and tolerates a missing table (ZWUI-078)", () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-store-"));
    const dbPath = join(dir, "db.sqlite");
    const db = new DatabaseSync(dbPath, { timeout: 10000 });
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);
      CREATE TABLE todo (session_id text not null, content text not null, status text not null, priority text not null, position integer not null, time_created integer not null, time_updated integer not null, primary key(session_id, position));
    `);
    const ins = db.prepare("INSERT INTO todo (session_id, content, status, priority, position, time_created, time_updated) VALUES (?,?,?,?,?,?,?)");
    ins.run("sess_todos", "first step", "completed", "high", 0, 1, 1);
    ins.run("sess_todos", "current step", "in_progress", "high", 1, 1, 2);
    ins.run("sess_todos", "later step", "pending", "medium", 2, 1, 1);
    db.close();
    const store = new SessionStore(dbPath);
    const todos = store.todos("sess_todos");
    assert.deepEqual(todos.map((t) => [t.content, t.status]), [
      ["first step", "completed"],
      ["current step", "in_progress"],
      ["later step", "pending"],
    ]);
    // a store without the todo table answers empty, never throws
    const bareDir = mkdtempSync(join(tmpdir(), "zc-store-"));
    const bare = new SessionStore(join(bareDir, "db.sqlite"));
    assert.deepEqual(bare.todos("sess_any"), []);
  });

  it("separator-only messages never take the turn footer", () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-store-"));
    const dbPath = join(dir, "db.sqlite");
    const db = makeDb(dbPath);
    db.prepare("INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
      .run("sess_sep", "sep", "/tmp", 1, 2);
    const insMsg = db.prepare("INSERT INTO message (id, session_id, data, sequence) VALUES (?,?,?,?)");
    const insPart = db.prepare("INSERT INTO part (id, message_id, session_id, data, sequence) VALUES (?,?,?,?,?)");
    insMsg.run("mu", "sess_sep", JSON.stringify({ role: "user", time: { created: 1000 } }), 0);
    insPart.run("mu_p", "mu", "sess_sep", JSON.stringify({ type: "text", text: "go" }), 0);
    insMsg.run("ma", "sess_sep", JSON.stringify({ role: "assistant", time: { created: 2000, completed: 6000 } }), 1);
    insPart.run("ma_t", "ma", "sess_sep", JSON.stringify({ type: "text", text: "done" }), 0);
    // a model-change separator lands as its OWN assistant message after the answer
    insMsg.run("mtl", "sess_sep", JSON.stringify({ role: "assistant", time: { created: 6100 } }), 2);
    insPart.run("mtl_p", "mtl", "sess_sep", JSON.stringify({
      type: "timeline", timelineType: "model_change",
      fromModel: { providerID: "p1", modelID: "a" }, toModel: { providerID: "p1", modelID: "b" },
    }), 0);
    db.prepare("INSERT INTO turn_usage (session_id, turn_id, user_message_id, status, started_at, completed_at, duration_ms) VALUES (?,?,?,?,?,?,?)")
      .run("sess_sep", "t1", "mu", "completed", 1000, 6000, 5000);
    db.close();

    const store = new SessionStore(dbPath);
    const page = store.transcript("sess_sep", { limit: 50 });
    const answer = page.turns.find((t) => t.text === "done");
    const separator = page.turns.find((t) => (t.timeline || []).length > 0 && !t.text);
    assert.ok(answer, "answer turn present");
    assert.ok(separator, "separator turn present");
    assert.equal(answer.durationMs, 5000, "footer stays on the substantive answer turn");
    assert.ok(!separator.durationMs, "separator-only turn must not steal the footer");
  });

  it("runActive is true only for a fresh uncompleted assistant tail message", () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-store-"));
    const dbPath = join(dir, "db.sqlite");
    const db = makeDb(dbPath);
    db.prepare("INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
      .run("sess_ra", "ra", "/tmp", 1, 2);
    const insMsg = db.prepare("INSERT INTO message (id, session_id, data, sequence) VALUES (?,?,?,?)");
    const now = Date.now();
    // completed exchange → idle
    insMsg.run("m1", "sess_ra", JSON.stringify({ role: "user" }), 0);
    insMsg.run("m2", "sess_ra", JSON.stringify({ role: "assistant", time: { created: now - 5000, completed: now - 1000 } }), 1);
    const store = new SessionStore(dbPath);
    assert.equal(store.runActive("sess_ra"), false);
    // mid-turn: newest message is an assistant reply without time.completed
    insMsg.run("m3", "sess_ra", JSON.stringify({ role: "user" }), 2);
    insMsg.run("m4", "sess_ra", JSON.stringify({ role: "assistant", time: { created: now - 3000 } }), 3);
    assert.equal(store.runActive("sess_ra"), true);
    // stale uncompleted message (crashed run) → not busy
    const db2 = new DatabaseSync(dbPath, { timeout: 10000 });
    db2.prepare("UPDATE message SET data = ? WHERE id = 'm4'")
      .run(JSON.stringify({ role: "assistant", time: { created: now - 12 * 3600_000 } }));
    db2.close();
    assert.equal(store.runActive("sess_ra"), false);
    // newest message is the user prompt (answer not started) → not busy
    const db3 = new DatabaseSync(dbPath, { timeout: 10000 });
    db3.prepare("DELETE FROM message WHERE id = 'm4'").run();
    db3.close();
    assert.equal(store.runActive("sess_ra"), false);
    db.close();
  });
});

// Slash-command palette backing: /api/commands lists the CLI's custom
// command registry for a workspace, and refuses cwds outside the roots.
describe("/api/commands", () => {
  it("lists custom commands from the (fake) CLI registry", async () => {
    const r = await fetch(`${BASE}/api/commands?cwd=${encodeURIComponent(ws)}`, { headers: auth });
    assert.equal(r.status, 200);
    const j = await r.json();
    const names = j.commands.map((c) => c.name);
    assert.ok(names.includes("fake-ship"), "project command listed");
    assert.ok(names.includes("fake-audit"), "user command listed");
    assert.ok(j.commands.every((c) => typeof c.description === "string"));
  });
  it("403s for a cwd outside the allowed roots", async () => {
    const r = await fetch(`${BASE}/api/commands?cwd=${encodeURIComponent("/etc")}`, { headers: auth });
    assert.equal(r.status, 403);
  });
});

// Search-dialog empty state: recent() merges across all allowed roots.
describe("SessionStore.recent across roots", async () => {
  const { SessionStore } = await import("../server/sessions.js");
  const { DatabaseSync } = await import("node:sqlite");

  it("returns latest sessions across roots, newest first, bounded", () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-store2-"));
    const dbPath = join(dir, "db.sqlite");
    const db = new DatabaseSync(dbPath, { timeout: 10000 });
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);
    `);
    const ins = db.prepare("INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)");
    ins.run("sess_a1", "root A newest", "/home/x/Workspace/a", 1, 500);
    ins.run("sess_a2", "root A older", "/home/x/Workspace/a", 1, 100);
    ins.run("sess_b1", "root B newest", "/home/x/.zcode/workspace/b", 1, 900);
    ins.run("sess_subagent_agent_1234", "subagent noise", "/home/x/Workspace/a", 1, 999);
    db.close();

    const store = new SessionStore(dbPath);
    const rows = store.recent(["/home/x/Workspace", "/home/x/.zcode/workspace"], 50);
    assert.equal(rows.length, 3, "subagent sessions excluded");
    assert.equal(rows[0].id, "sess_b1", "globally newest first");
    assert.equal(rows[1].id, "sess_a1");
    assert.equal(rows[2].id, "sess_a2");
    const capped = store.recent(["/home/x/Workspace", "/home/x/.zcode/workspace"], 1);
    assert.equal(capped.length, 1);
    assert.equal(capped[0].id, "sess_b1");
  });
});

describe("ZPAR-001 & ZPAR-002: Canonical session directory & auth bootstrap", async () => {
  const { DatabaseSync } = await import("node:sqlite");

  it("GET /api/bootstrap is accessible without credentials and reports authRequired", async () => {
    const r = await fetch(`${BASE}/api/bootstrap`);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.authRequired, true);
    assert.ok(typeof j.serverVersion === "string");
  });

  it("enforces canonical session directory and rejects mismatch with 409", async () => {
    const dbDir = join(home, "cli", "db");
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, "db.sqlite");
    const db = new DatabaseSync(dbPath, { timeout: 10000 });
    db.exec(`
      CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT, time_title_updated INTEGER,
        title_source TEXT NOT NULL DEFAULT 'first_input' CHECK(title_source IN ('default','first_input','generated','custom')));
      CREATE TABLE IF NOT EXISTS message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
      CREATE TABLE IF NOT EXISTS part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER);
      CREATE TABLE IF NOT EXISTS session_target (session_id TEXT PRIMARY KEY, objective TEXT, status TEXT, tokens_used INTEGER, time_used_seconds INTEGER, time_created INTEGER, time_updated INTEGER);
    `);
    const otherProj = join(ws, "other-proj");
    mkdirSync(otherProj, { recursive: true });
    db.prepare("INSERT OR REPLACE INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
      .run("sess_other", "other project session", otherProj, 1, 100);
    db.prepare("INSERT OR REPLACE INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
      .run("sess_outside_root", "outside session", "/etc/secret", 1, 100);
    db.close();

    // 1. Mismatched directory: session belongs to otherProj, but cwd is proj -> 409 SESSION_CONTEXT_MISMATCH
    const rMismatch = await chat({ text: "mismatch test", sessionId: "sess_other", cwd: join(ws, "proj") });
    assert.equal(rMismatch.status, 409);
    const jMismatch = await rMismatch.json();
    assert.equal(jMismatch.code, "SESSION_CONTEXT_MISMATCH");
    assert.equal(jMismatch.canonicalDirectory, otherProj);

    // 2. Session directory outside allowed roots -> 403
    const rOutside = await chat({ text: "outside test", sessionId: "sess_outside_root", cwd: join(ws, "proj") });
    assert.equal(rOutside.status, 403);
    const jOutside = await rOutside.json();
    assert.equal(jOutside.code, "SESSION_ROOT_FORBIDDEN");

    // 3. Detail route rejects session outside allowed roots with 403
    const rDetail = await fetch(`${BASE}/api/sessions/sess_outside_root`, { headers: auth });
    assert.equal(rDetail.status, 403);

    // 4. Rename route rejects session outside allowed roots with 403
    const rRename = await fetch(`${BASE}/api/sessions/sess_outside_root/rename`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ title: "renamed" }),
    });
    assert.equal(rRename.status, 403);

    // 4b. A successful rename must satisfy the store's title_source CHECK
    // (regression: writing 'user' violated the real schema's constraint and
    // 500'd every web rename; the CLI's term is 'custom')
    const rRenameOk = await fetch(`${BASE}/api/sessions/sess_other/rename`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ title: "renamed properly" }),
    });
    assert.equal(rRenameOk.status, 200);
    const dbCheck = new DatabaseSync(dbPath, { timeout: 10000 });
    const row = dbCheck.prepare("SELECT title, title_source FROM session WHERE id = 'sess_other'").get();
    dbCheck.close();
    assert.equal(row.title, "renamed properly");
    assert.equal(row.title_source, "custom");

    // 5. Matching directory succeeds
    const rMatch = await chat({ text: "matching test", sessionId: "sess_other", cwd: otherProj });
    assert.equal(rMatch.status, 202);
    const jMatch = await rMatch.json();

    // 6. Detail route reports activeJobId for in-flight jobs on this server (ZWUI-075)
    const rDetailLive = await fetch(`${BASE}/api/sessions/sess_other`, { headers: auth });
    assert.equal(rDetailLive.status, 200);
    const jDetailLive = await rDetailLive.json();
    assert.equal(jDetailLive.activeJobId, jMatch.jobId, "reports active job id for reload adoption");
  });
});

describe("ZPAR-005 & ZPAR-008: Concurrency, idempotency conflict, and job cancellation", () => {
  it("rejects idempotency conflict (same key, different payload) with 409 IDEMPOTENCY_CONFLICT", async () => {
    const reqId = "idem-conflict-test";
    const r1 = await chat({ text: "payload 1" }, { "x-request-id": reqId });
    assert.equal(r1.status, 202);
    const r2 = await chat({ text: "payload 2 DIFFERENT" }, { "x-request-id": reqId });
    assert.equal(r2.status, 409);
    const j2 = await r2.json();
    assert.equal(j2.code, "IDEMPOTENCY_CONFLICT");
  });

  it("ZWUI-101: send while busy queues server-side, visible + dispatched in order", async () => {
    const r1 = await chat({ text: "slowfirst run 1", sessionId: "sess_busy_test" });
    assert.equal(r1.status, 202);
    const j1 = await r1.json();
    assert.equal(j1.queued, false);
    const r2 = await chat({ text: "run 2 while busy", sessionId: "sess_busy_test", model: "zai/glm-5.3-flash", mode: undefined, permissionMode: "ask", reasoningLevel: "enabled", requestId: "queued-mode-probe" });
    const j2 = await r2.json();
    assert.equal(r2.status, 202, j2.error);
    assert.equal(j2.queued, true);
    assert.equal(j2.position, 1);
    assert.equal(j2.status, "queued");
    const rq = await fetch(`${BASE}/api/sessions/sess_busy_test/queue`, { headers: auth });
    const jq = await rq.json();
    assert.equal(jq.queue.length, 1);
    assert.equal(jq.queue[0].jobId, j2.jobId);
    assert.match(jq.queue[0].text, /run 2 while busy/);
    // ZWUI-101 enqueue contract: chosen model/mode/reasoning persist on the queued entry
    assert.equal(jq.queue[0].model, "zai/glm-5.3-flash");
    assert.equal(jq.queue[0].mode, "build");
    assert.equal(jq.queue[0].permissionMode, "build");
    assert.equal(jq.queue[0].reasoningLevel, "enabled");
    const edit = (body) => fetch(`${BASE}/api/jobs/${j2.jobId}/queued`, {
      method: "PATCH", headers: auth, body: JSON.stringify(body),
    });
    for (const fields of [{ mode: "plan", permissionMode: "allow-all" }, { permissionMode: "invalid" }]) {
      const badEdit = await edit({ text: "must not mutate", ...fields });
      assert.equal(badEdit.status, 400);
      assert.equal((await badEdit.json()).code, "BAD_MODE");
    }
    const emptyEdit = await edit({});
    assert.equal(emptyEdit.status, 400);
    await emptyEdit.json();
    const unchanged = await (await fetch(`${BASE}/api/sessions/sess_busy_test/queue`, { headers: auth })).json();
    assert.deepEqual(unchanged.queue, jq.queue, "invalid edits do not mutate mode or text");
    const editR = await edit({ permissionMode: "allow-all" });
    assert.equal(editR.status, 200);
    const { queue: edited } = await editR.json();
    assert.deepEqual(edited[0], { ...jq.queue[0], mode: "yolo", permissionMode: "full-access" });
    const queuedJob = await (await fetch(`${BASE}/api/jobs/${j2.jobId}`, { headers: auth })).json();
    assert.equal(queuedJob.status, "queued");
    assert.equal(queuedJob.mode, "yolo");
    assert.equal(queuedJob.permissionMode, "full-access");
    const replay = await chat({ text: "run 2 while busy", sessionId: "sess_busy_test", model: "zai/glm-5.3-flash", mode: "build", reasoningLevel: "enabled", requestId: "queued-mode-probe" });
    assert.equal(replay.status, 200, "PATCH does not rewrite original POST identity");
    assert.equal((await replay.json()).permissionMode, "full-access", "replay reports current queued mode");
    const rBad = await chat({ text: "x", sessionId: "sess_busy_test", model: "nope/not-a-model" });
    assert.equal(rBad.status, 400);
    assert.equal((await rBad.json()).code, "BAD_MODEL");
    await fetch(`${BASE}/api/jobs/${j1.jobId}/cancel`, { method: "POST", headers: auth });
    let st = "";
    for (let i = 0; i < 30; i++) {
      const s2 = await fetch(`${BASE}/api/jobs/${j2.jobId}`, { headers: auth });
      st = (await s2.json()).status;
      if (st !== "queued") break;
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.notEqual(st, "queued", "queued send dispatched after active ended");
    const rq2 = await fetch(`${BASE}/api/sessions/sess_busy_test/queue`, { headers: auth });
    assert.equal((await rq2.json()).queue.length, 0);
    await fetch(`${BASE}/api/jobs/${j2.jobId}/cancel`, { method: "POST", headers: auth });
  });

  it("ZWUI-104: realtime channel replays with resume cursor, no dup; queued edit + queueCount", async () => {
    const readRealtime = async (cursor, ms) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), ms);
      const events = [];
      try {
        const r = await fetch(`${BASE}/api/realtime?lastEventId=${cursor}`, {
          headers: { authorization: `Bearer ${TOKEN}` }, signal: ctrl.signal,
        });
        assert.equal(r.status, 200);
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf("\n\n")) !== -1) {
            const frame = buf.slice(0, nl); buf = buf.slice(nl + 2);
            const line = frame.split("\n").find((l) => l.startsWith("data:"));
            if (line) events.push(JSON.parse(line.slice(5)));
          }
        }
      } catch { /* abort closes the window */ } finally { clearTimeout(timer); }
      return events;
    };
    // unauthenticated realtime is refused
    const r401 = await fetch(`${BASE}/api/realtime`);
    assert.equal(r401.status, 401);
    await r401.text();

    // earlier tests may still hold job slots briefly — retry through 429
    const chatRetry = async (body) => {
      for (let i = 0; i < 50; i++) {
        const r = await chat(body);
        if (r.status !== 429) return r;
        await r.text();
        await new Promise((res) => setTimeout(res, 200));
      }
      throw new Error("chat stayed 429");
    };
    const r1 = await chatRetry({ text: "slowfirst realtime run", sessionId: "sess_realtime_test" });
    const j1 = await r1.json();
    const r2 = await chatRetry({ text: "realtime queued one", sessionId: "sess_realtime_test" });
    const j2 = await r2.json();
    assert.equal(j2.queued, true);

    // queue panel edit
    const rEdit = await fetch(`${BASE}/api/jobs/${j2.jobId}/queued`, {
      method: "PATCH", headers: auth, body: JSON.stringify({ text: "realtime queued EDITED" }),
    });
    assert.equal(rEdit.status, 200);
    assert.match((await rEdit.json()).queue[0].text, /EDITED/);
    // editing a non-queued job is a 404, not a silent rewrite
    const rEditBad = await fetch(`${BASE}/api/jobs/${j1.jobId}/queued`, {
      method: "PATCH", headers: auth, body: JSON.stringify({ text: "nope" }),
    });
    assert.equal(rEditBad.status, 404);
    await rEditBad.text();

    const first = (await readRealtime(0, 900)).filter((e) => typeof e.seq === "number");
    assert.ok(first.length > 0, "realtime events replayed");
    const seqs = first.map((e) => e.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "monotonic seq");
    assert.equal(new Set(seqs).size, seqs.length, "no duplicate seq");
    assert.ok(first.some((e) => e.type === "job.queued" && e.sessionId === "sess_realtime_test"));
    assert.ok(first.some((e) => e.type === "queue.changed" && e.sessionId === "sess_realtime_test"));
    const mid = seqs[Math.floor(seqs.length / 2)];
    const resumed = (await readRealtime(mid, 700)).filter((e) => typeof e.seq === "number");
    assert.ok(resumed.every((e) => e.seq > mid), "resume excludes already-seen events");

    // ticket path (EventSource cannot set headers): single-use
    const rTicket = await fetch(`${BASE}/api/realtime-ticket`, { method: "POST", headers: auth, body: "{}" });
    const { ticket } = await rTicket.json();
    assert.ok(ticket);
    const ctrl = new AbortController();
    const rSse = await fetch(`${BASE}/api/realtime?ticket=${ticket}`, { signal: ctrl.signal });
    assert.equal(rSse.status, 200);
    ctrl.abort();
    await rSse.text().catch(() => "");
    // replayed ticket gets the explicit ticket-expired marker
    const rReplay = await fetch(`${BASE}/api/realtime?ticket=${ticket}`);
    assert.match(await rReplay.text(), /ticket-expired/);

    await fetch(`${BASE}/api/jobs/${j2.jobId}/cancel`, { method: "POST", headers: auth });
    await fetch(`${BASE}/api/jobs/${j1.jobId}/cancel`, { method: "POST", headers: auth });
    // settle before the next test claims a job slot (maxJobs is small)
    for (let i = 0; i < 50; i++) {
      const st = await (await fetch(`${BASE}/api/jobs/${j1.jobId}`, { headers: auth })).json();
      if (["succeeded", "failed", "cancelled", "timeout"].includes(st.status)) break;
      await new Promise((res) => setTimeout(res, 100));
    }
  });

  it("job cancellation transitions to stopping then process close finalizes cancelled and done event", async () => {
    const r = await chat({ text: "slowfirst to be cancelled" });
    assert.equal(r.status, 202);
    const { jobId } = await r.json();

    const rCancel = await fetch(`${BASE}/api/jobs/${jobId}/cancel`, { method: "POST", headers: auth });
    assert.equal(rCancel.status, 200);
    const jCancel = await rCancel.json();
    assert.equal(jCancel.canceled, true);

    // Collect SSE or poll until terminal cancelled
    let status = "";
    for (let i = 0; i < 20; i++) {
      const s = await fetch(`${BASE}/api/jobs/${jobId}`, { headers: auth });
      const js = await s.json();
      status = js.status;
      if (status === "cancelled") break;
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.equal(status, "cancelled");

    // ZWUI-040: the SSE `done` event carries the AUTHORITATIVE status —
    // /api/jobs and the stream must agree (exitCode is null here; the legacy
    // derivation read that as "failed")
    const done = await collectDoneEvent(jobId);
    assert.equal(done.status, "cancelled");
    assert.equal(done.cancelRequested, true);
  });

  it("ZWUI-040: a graceful exit(0) AFTER cancellation still terminates cancelled (done carries status)", async () => {
    // In-process JobManager with a fixture CLI that traps SIGTERM and exits 0.
    // config is frozen at the module's first import — set the entry directly
    // instead of relying on process.env reaching a cached config object.
    const { JobManager, config } = await import("../server/zcode.js");
    config.cliEntry = join(SERVER_ROOT, "tests", "fixtures", "cli-graceful-cancel.mjs");
    const mgr = new JobManager();
    const { job } = mgr.start({ text: "graceful", cwd: ws, mode: "plan", requestId: "graceful-cancel-1" });
    assert.equal(job.status, "running");
    // let the fixture boot and register its SIGTERM handler — cancelling
    // during node's startup kills it by signal instead of the graceful path
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(mgr.cancel(job.id), true);
    await new Promise((res) => {
      const t = setInterval(() => {
        if (["succeeded", "failed", "cancelled", "timeout"].includes(job.status)) { clearInterval(t); res(); }
      }, 50);
    });
    assert.equal(job.status, "cancelled", "exit code 0 after cancel must not become succeeded");
    assert.equal(job.exitCode, 0);
    const done = job.lines.find((e) => e.kind === "done");
    assert.equal(done.status, "cancelled");
    assert.equal(done.cancelRequested, true);
    // the idempotency record survives: resubmitting the SAME request id
    // returns the same (terminal) job rather than starting a second run
    const again = mgr.start({ text: "graceful", cwd: ws, mode: "plan", requestId: "graceful-cancel-1" });
    assert.equal(again.replayed, true);
    assert.equal(again.job.id, job.id);
  });
});

// Replays a terminal job's event buffer and resolves with its `done` event.
async function collectDoneEvent(jobId) {
  const r = await fetch(`${BASE}/api/events/${jobId}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const text = await r.text();
  const events = text.split("\n\n").filter(Boolean).map((chunk) => {
    const dataLine = chunk.split("\n").find((l) => l.startsWith("data: "));
    return dataLine ? JSON.parse(dataLine.slice(6)) : null;
  }).filter(Boolean);
  const done = events.find((e) => e.kind === "done");
  assert.ok(done, "terminal stream must contain a done event");
  return done;
}

// ---- ZWUI-043/044: literal directory scope + non-blocking analytics ----
describe("directory scope + analytics integrity", async () => {
  const { SessionStore } = await import("../server/sessions.js");
  const { DatabaseSync } = await import("node:sqlite");
  const { computeAnalytics, sliceDaily } = await import("../server/analytics.js");

  // synthetic store with tricky directory names: '_' looks like a LIKE
  // wildcard, /ws/projXa/private is a sibling-prefix trap
  const dir = mkdtempSync(join(tmpdir(), "zc-scope-"));
  const dbPath = join(dir, "db.sqlite");
  const now = Date.now();
  {
    const db = new DatabaseSync(dbPath, { timeout: 10000 });
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER);
      CREATE TABLE turn_usage (user_message_id TEXT, session_id TEXT, status TEXT, duration_ms INTEGER);
    `);
    const insSess = db.prepare("INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)");
    const ROOTS = ["/ws/proj_a", "/ws/other"];
    const sessDirs = {
      "sess_in1": "/ws/proj_a",           // in root
      "sess_in2": "/ws/proj_a/sub/deep",  // in root (nested)
      "sib": "/ws/projXa/private",        // '_' wildcard trap — OUT
      "pct": "/ws/projAb",                // would not match, but proves prefix exactness
      "other1": "/ws/other",              // second root
      "outside": "/ws/elsewhere/deep",    // genuinely outside every declared root
    };
    let i = 0;
    for (const [id, directory] of Object.entries(sessDirs)) {
      insSess.run(id, `title ${id}`, directory, now - i, now - i);
      i++;
    }
    // a step-finish part + turn_usage row for token/duration aggregates
    const insPart = db.prepare("INSERT INTO part (id, message_id, session_id, data, sequence) VALUES (?,?,?,?,?)");
    insPart.run("p1", "m1", "sess_in1", JSON.stringify({ type: "step-finish", tokens: { total: 1500 } }), 0);
    insPart.run("p2", "m2", "other1", JSON.stringify({ type: "step-finish", tokens: { total: 250 } }), 0);
    db.prepare("INSERT INTO turn_usage (user_message_id, session_id, status, duration_ms) VALUES (?,?,?,?)")
      .run("mu1", "sess_in1", "ok", 4000);
    db.close();
  }

  it("ZWUI-044: scope predicates match roots literally (no LIKE wildcard or sibling leakage)", () => {
    const store = new SessionStore(dbPath);
    const underA = store.recentUnder("/ws/proj_a", 30);
    assert.deepEqual(underA.map((s) => s.id).sort(), ["sess_in1", "sess_in2"],
      "'_' in the root name must not widen the match to /ws/projXa/private");
    const across = store.recent(["/ws/proj_a", "/ws/other"], 50);
    assert.deepEqual(across.map((s) => s.id).sort(), ["other1", "sess_in1", "sess_in2"]);
    const hits = store.searchSessions("title", ["/ws/proj_a"], 20);
    assert.deepEqual(hits.map((s) => s.id).sort(), ["sess_in1", "sess_in2"]);
  });

  it("computeAnalytics scopes every aggregate and reports sessions/durations only inside roots", () => {
    const store = new SessionStore(dbPath);
    const snap = computeAnalytics((sql, params) => store.query(sql, params), ["/ws/proj_a"]);
    assert.equal(snap.sessions, 2);
    assert.equal(snap.tokens, 1500);
    assert.equal(snap.turns, 1);
    assert.equal(snap.agentTimeMs, 4000);
    assert.equal(snap.topSessions.length, 1);
    assert.equal(snap.topSessions[0].tokens, 1500);
  });

  it("sliceDaily fills the last N CALENDAR days with zeros (not the N most recent active days)", () => {
    const q = (sql) => { void sql; return []; };
    void q;
    const today = new Date().toISOString().slice(0, 10);
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 3600_000).toISOString().slice(0, 10);
    const daily = sliceDaily([{ day: today, sessions: 3 }, { day: tenDaysAgo, sessions: 9 }], 7);
    assert.equal(daily.length, 7);
    assert.equal(daily[6].day, today);
    assert.equal(daily[6].sessions, 3);
    // the 10-day-old activity falls OUTSIDE the 7-day window entirely
    assert.ok(!daily.some((d) => d.day === tenDaysAgo));
    assert.ok(daily.slice(0, 6).every((d) => d.sessions === 0), "inactive days are zero-filled");
  });

  // Cache semantics with the real worker on a real (synthetic) DB.
  const store = new SessionStore(dbPath);
  const ROOTS = ["/ws/proj_a", "/ws/other"];

  it("ZWUI-043: cold request returns pending without blocking, then the worker delivers", async () => {
    const t0 = Date.now();
    const first = store.requestAnalytics(ROOTS, 14);
    const coldMs = Date.now() - t0;
    assert.equal(first.data, null, "cold request must not block on the build");
    assert.ok(coldMs < 250, `cold request took ${coldMs}ms — aggregation leaked onto the event loop`);
    // the API event loop stays responsive WHILE the worker crunches: the
    // live test server answers health mid-build
    const h0 = Date.now();
    const hr = await fetch(`${BASE}/api/health`, { headers: auth });
    assert.equal(hr.status, 200);
    assert.ok(Date.now() - h0 < 500, "health check blocked during background aggregation");
    // the build completes on the worker and the same request path serves it
    let result = null;
    for (let i = 0; i < 300 && !result; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const r2 = store.requestAnalytics(ROOTS, 14);
      if (r2.data) result = r2;
    }
    assert.ok(result, "worker build never completed");
    assert.equal(result.data.sessions, 3); // sess_in1, sess_in2, other1
    assert.equal(result.data.tokens, 1750);
    assert.equal(result.stale, false);
    assert.ok(result.generatedAt > 0, "as-of time is reported");
    assert.equal(result.data.daily.length, 14);
  });

  it("ZWUI-043: cached snapshot serves fresh; past TTL serves stale and retriggers the build", async () => {
    const c = store.analyticsCache;
    assert.ok(c && c.value);
    const first = store.requestAnalytics(ROOTS, 7);
    assert.equal(first.stale, false);
    assert.equal(first.data.daily.length, 7, "days is a serve-time slice, not a rebuild key");
    // age the snapshot past its TTL
    c.builtAt = Date.now() - 11 * 60_000;
    const second = store.requestAnalytics(ROOTS, 14);
    assert.equal(second.stale, true, "expired snapshot must be flagged stale, not silently fresh");
    assert.equal(second.generatedAt, c.builtAt, "as-of time is the build time");
    // the rebuild was triggered (in-flight) and completes cleanly
    assert.ok(store.analyticsInflight.has(c.key));
    let rebuilt = false;
    for (let i = 0; i < 300 && !rebuilt; i++) {
      await new Promise((r) => setTimeout(r, 100));
      rebuilt = store.requestAnalytics(ROOTS, 14).stale === false;
    }
    assert.ok(rebuilt, "expired snapshot was not refreshed");
  });

  it("ZWUI-043: a failed build with existing data keeps serving it; recovery retries and clears the error", async () => {
    const c = store.analyticsCache;
    c.builtAt = Date.now() - 11 * 60_000; // expire
    // first expired request schedules a rebuild; fail it by killing the worker
    store.requestAnalytics(ROOTS, 14);
    const w = store.analyticsWorker;
    await w.terminate();
    w.emit("exit", 1);
    assert.equal(store.analyticsInflight.size, 0, "worker death must release the in-flight build");
    // the stale snapshot still serves (flagged), and a new request may retry
    const served = store.requestAnalytics(ROOTS, 14);
    assert.equal(served.data === null, false, "stale data must survive a failed rebuild");
    // recovery: a fresh worker rebuilds and the snapshot goes back to fresh
    let recovered = false;
    for (let i = 0; i < 300 && !recovered; i++) {
      await new Promise((r) => setTimeout(r, 100));
      recovered = store.requestAnalytics(ROOTS, 14).stale === false;
    }
    assert.ok(recovered, "store never recovered after worker death");
    assert.equal(store.requestAnalytics(ROOTS, 14).data.sessions, 3);
  });

  it("ZWUI-043: build failure with NO prior data answers pending+error, never fake empties", async () => {
    const broken = new SessionStore(join(dir, "does-not-exist.sqlite"));
    const r = broken.requestAnalytics(ROOTS, 14);
    assert.equal(r.data, null);
    let err = null;
    for (let i = 0; i < 100 && !err; i++) {
      await new Promise((res) => setTimeout(res, 100));
      err = broken.requestAnalytics(ROOTS, 14).error;
    }
    assert.ok(err, "the build failure must surface");
    assert.match(err, /not found/i);
  });
});

// ---- ZWUI-051: read-only GitHub issue routes (fixture GitHub API) ----
describe("ZWUI-051 GitHub issue reading", () => {
  const GH_PORT = 3475;
  const GH_BASE = `http://127.0.0.1:${GH_PORT}`;
  const PORT_GH = 3474;
  const BASE_GH = `http://127.0.0.1:${PORT_GH}`;
  const TOKEN_GH = "gh-test-token";
  let ghApi;
  let ghServer;
  let stats;

  const issue491 = {
    number: 491, title: "Improve session recovery", state: "open",
    body: "## Acceptance\n- [ ] reconnect keeps the transcript\n- [x] banner shows transport state",
    labels: [{ name: "ux", color: "1d76db" }, { name: "p1", color: "d93f0b" }],
    assignees: [{ login: "ther12k" }], milestone: { title: "v0.4", due_on: null },
    user: { login: "ther12k" }, created_at: "2026-09-01T10:00:00Z", updated_at: "2026-09-10T08:00:00Z",
    closed_at: null, comments: 3, html_url: `${GH_BASE.replace(GH_PORT, 4400)}/ther12k/zcode-web/issues/491`,
  };

  before(async () => {
    stats = { detail200: 0, detail304: 0 };
    ghApi = createHttpServer((req, res) => {
        const url = new URL(req.url, GH_BASE);
        const p = url.pathname;
        const json = (code, body, headers = {}) => {
          if (code === 304) {
            // a real 304 carries no body
            res.writeHead(304, headers);
            return res.end();
          }
          const buf = Buffer.from(JSON.stringify(body));
          res.writeHead(code, { "content-type": "application/json", ...headers });
          res.end(buf);
        };
        if (p === "/repos/ther12k/zcode-web/issues/491") {
          if (req.headers["if-none-match"] === '"W/491"') { stats.detail304 += 1; return json(304, undefined); }
          stats.detail200 += 1;
          return json(200, issue491, { etag: '"W/491"' });
        }
        if (p === "/repos/ther12k/zcode-web/issues/42") {
          return json(200, { ...issue491, number: 42, title: "Extract recovery helper", pull_request: { html_url: "x" } });
        }
        if (p === "/repos/ther12k/zcode-web/issues/500") return json(404, { message: "Not Found" });
        if (p === "/repos/ther12k/zcode-web/issues/491/comments") {
          const page = Number(url.searchParams.get("page")) || 1;
          const mk = (i) => ({ id: 1000 + i, user: { login: `user${i}` }, body: `comment ${i}`, created_at: "2026-09-11T09:00:00Z", updated_at: "2026-09-11T09:00:00Z", html_url: "c" });
          return json(200, page === 1 ? Array.from({ length: 20 }, (_, i) => mk(i)) : [mk(20)]);
        }
        return json(404, { message: "Not Found" });
    });
    await new Promise((res) => ghApi.listen(GH_PORT, "127.0.0.1", res));

    // app server instance with the fixture API base + repo allowlist
    const ws2 = mkdtempSync(join(tmpdir(), "zc-gh-"));
    mkdirSync(join(ws2, "proj"), { recursive: true });
    ghServer = spawn(process.execPath, [join(SERVER_ROOT, "server", "index.js")], {
      env: {
        ...process.env,
        PORT: String(PORT_GH), HOST: "127.0.0.1",
        ZCODE_WEB_TOKEN: TOKEN_GH,
        ZCODE_CLI_ENTRY: join(SERVER_ROOT, "scripts", "fake-cli.mjs"),
        ZCODE_WORKSPACE_ROOT: ws2,
        ZCODE_HOME: mkdtempSync(join(tmpdir(), "zc-gh-home-")),
        ZCODE_GITHUB_API_BASE: GH_BASE,
        ZCODE_GITHUB_REPOS: "ther12k/zcode-web",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    ghServer.stderr.on("data", (c) => process.stderr.write(c));
    await new Promise((resolve) => {
      const t = setInterval(async () => {
        try {
          const r = await fetch(`${BASE_GH}/api/health`, { headers: { authorization: `Bearer ${TOKEN_GH}` } });
          if (r.ok) { clearInterval(t); resolve(); }
        } catch {}
      }, 100);
    });
  });

  after(async () => {
    ghServer.kill("SIGTERM");
    await new Promise((res) => ghServer.once("exit", res));
    ghApi.closeAllConnections?.();
    await new Promise((res) => ghApi.close(res));
  });

  const ghAuth = { authorization: `Bearer ${TOKEN_GH}` };

  it("capability reports enabled state, token presence and the allowlist", async () => {
    const r = await fetch(`${BASE_GH}/api/github/capability`, { headers: ghAuth });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.enabled, true);
    assert.equal(j.tokenPresent, false);
    assert.deepEqual(j.allowlist, ["ther12k/zcode-web"]);
  });

  it("serves a normalized verified issue with labels, assignee, milestone and task list", async () => {
    const r = await fetch(`${BASE_GH}/api/github/issues/ther12k/zcode-web/491`, { headers: ghAuth });
    assert.equal(r.status, 200);
    const { issue, cached } = await r.json();
    assert.equal(cached, false);
    assert.equal(issue.number, 491);
    assert.equal(issue.title, "Improve session recovery");
    assert.equal(issue.state, "open");
    assert.equal(issue.isPR, false);
    assert.ok(issue.body.includes("[ ] reconnect"));
    assert.deepEqual(issue.labels.map((l) => l.name), ["ux", "p1"]);
    assert.deepEqual(issue.assignees, ["ther12k"]);
    assert.equal(issue.milestone.title, "v0.4");
  });

  it("identifies pull requests via the pull_request field (never labeled an issue)", async () => {
    const r = await fetch(`${BASE_GH}/api/github/issues/ther12k/zcode-web/42`, { headers: ghAuth });
    const { issue } = await r.json();
    assert.equal(issue.isPR, true);
  });

  it("paginates comments and reports hasMore", async () => {
    const p1 = await (await fetch(`${BASE_GH}/api/github/issues/ther12k/zcode-web/491/comments?page=1`, { headers: ghAuth })).json();
    assert.equal(p1.comments.length, 20);
    assert.equal(p1.hasMore, true);
    const p2 = await (await fetch(`${BASE_GH}/api/github/issues/ther12k/zcode-web/491/comments?page=2`, { headers: ghAuth })).json();
    assert.equal(p2.comments.length, 1);
    assert.equal(p2.hasMore, false);
  });

  it("revalidates with ETag conditional requests (304 serves the cache)", async () => {
    const r1 = await fetch(`${BASE_GH}/api/github/issues/ther12k/zcode-web/491`, { headers: ghAuth });
    await r1.json();
    const before200 = stats.detail200;
    const r2 = await fetch(`${BASE_GH}/api/github/issues/ther12k/zcode-web/491`, { headers: ghAuth });
    const j2 = await r2.json();
    assert.equal(j2.cached, true, "second read must come from the ETag cache");
    assert.equal(stats.detail200, before200, "the fixture served a 304, not a fresh 200");
  });

  it("refresh bypasses the conditional request", async () => {
    const before200 = stats.detail200;
    await fetch(`${BASE_GH}/api/github/issues/ther12k/zcode-web/491?refresh=1`, { headers: ghAuth });
    assert.equal(stats.detail200, before200 + 1);
  });

  it("maps missing/inaccessible issues to NOT_FOUND, not a fabricated card", async () => {
    const r = await fetch(`${BASE_GH}/api/github/issues/ther12k/zcode-web/500`, { headers: ghAuth });
    assert.equal(r.status, 404);
    const j = await r.json();
    assert.equal(j.code, "NOT_FOUND");
  });

  it("enforces the repository allowlist (scoped to exposed repositories)", async () => {
    const r = await fetch(`${BASE_GH}/api/github/issues/acme/other/1`, { headers: ghAuth });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).code, "REPO_FORBIDDEN");
  });

  it("rejects malformed identities before constructing any upstream request", async () => {
    for (const path of ["/ther12k/zcode-web/0", "/th%2F12k/zcode-web/5"]) {
      const r = await fetch(`${BASE_GH}/api/github/issues${path}`, { headers: ghAuth });
      assert.equal(r.status, 400, path);
      assert.equal((await r.json()).code, "BAD_IDENTITY", path);
    }
    {
      // URL normalization flattens dot segments before routing — nothing
      // upstream is ever constructed from them
      const r = await fetch(`${BASE_GH}/api/github/issues/ther12k/../etc/1`, { headers: ghAuth });
      assert.ok([400, 404].includes(r.status), "traversal flattened, never proxied");
    }
  });

  it("binds bare #N resolution: git status exposes the parsed origin remote", async () => {
    // init a real git repo with a github origin in the MAIN server's workspace
    const { execFileSync } = await import("node:child_process");
    const projDir = join(ws, "proj");
    execFileSync("git", ["init", "-q"], { cwd: projDir });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:ther12k/zcode-web.git"], { cwd: projDir });
    const r = await fetch(`${BASE}/api/git/status?cwd=${encodeURIComponent(projDir)}`, { headers: auth });
    const j = await r.json();
    assert.deepEqual(j.remote, { host: "github.com", owner: "ther12k", repo: "zcode-web" });
  });
});

// ---- ZWUI-072d: preview snapshots — content-hash identity, active-content
// stripping, immutable reuse. Runs on its own instance with preview enabled
// (the main deployment keeps it OFF). ----
describe("ZWUI-072d preview snapshots", () => {
  const PORT_PV = 3476;
  const BASE_PV = `http://127.0.0.1:${PORT_PV}`;
  const TOKEN_PV = "pv-test-token";
  let pvServer;
  let pvWs;

  before(async () => {
    pvWs = mkdtempSync(join(tmpdir(), "zc-pv-"));
    const proj = join(pvWs, "proj");
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(proj, "index.html"), "<h1>version one</h1><script>alert(1)</script><a href='javascript:alert(2)'>x</a><div onclick=\"go()\" onload=boot()>d</div><iframe srcdoc='<script>3</script>'></iframe>");
    pvServer = spawn(process.execPath, [join(SERVER_ROOT, "server", "index.js")], {
      env: {
        ...process.env,
        PORT: String(PORT_PV), HOST: "127.0.0.1",
        ZCODE_WEB_TOKEN: TOKEN_PV,
        ZCODE_CLI_ENTRY: join(SERVER_ROOT, "scripts", "fake-cli.mjs"),
        ZCODE_WORKSPACE_ROOT: pvWs,
        ZCODE_HOME: mkdtempSync(join(tmpdir(), "zc-pv-home-")),
        ZCODE_ENABLE_PREVIEW: "1",
        ZCODE_PREVIEW_ORIGIN: "http://127.0.0.1:9",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    pvServer.stderr.on("data", (c) => process.stderr.write(c));
    await new Promise((resolve) => {
      const t = setInterval(async () => {
        try {
          const r = await fetch(`${BASE_PV}/api/health`, { headers: { authorization: `Bearer ${TOKEN_PV}` } });
          if (r.ok) { clearInterval(t); resolve(); }
        } catch {}
      }, 100);
    });
  });

  after(async () => {
    pvServer.kill("SIGTERM");
    await new Promise((res) => pvServer.once("exit", res));
  });

  const pvAuth = { authorization: `Bearer ${TOKEN_PV}`, "content-type": "application/json" };

  it("strips active content from the snapshot", async () => {
    const b = await (await fetch(`${BASE_PV}/api/preview/build`, { method: "POST", headers: pvAuth, body: JSON.stringify({ cwd: join(pvWs, "proj") }) })).json();
    assert.match(b.snapshotId, /^[0-9a-f]{16}$/);
    const page = await fetch(`${BASE_PV}/api/preview/${b.snapshotId}/index.html`, { headers: { authorization: `Bearer ${TOKEN_PV}` } });
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("content-security-policy"), "sandbox", "sandbox CSP rides on snapshot assets");
    const html = await page.text();
    assert.ok(!/<script/i.test(html), "no script tags survive");
    assert.ok(!/onclick|onload/i.test(html), "no inline handlers survive (quoted, unquoted, single/double)");
    assert.ok(!/srcdoc/i.test(html), "srcdoc iframes are dropped");
    assert.ok(!/javascript:/i.test(html), "javascript: URLs are neutralized");
    assert.ok(html.includes("version one"), "the inert markup survives");
  });

  it("same-size content edits change the snapshot id; identical rebuilds reuse it", async () => {
    const proj = join(pvWs, "proj");
    const ORIGINAL = "<h1>version one</h1><script>alert(1)</script><a href='javascript:alert(2)'>x</a><div onclick=\"go()\" onload=boot()>d</div><iframe srcdoc='<script>3</script>'></iframe>";
    const build = () => fetch(`${BASE_PV}/api/preview/build`, { method: "POST", headers: pvAuth, body: JSON.stringify({ cwd: proj }) }).then((r) => r.json());
    writeFileSync(join(proj, "index.html"), ORIGINAL);
    const first = await build();
    // SAME byte length, different content — the old cwd:bytes:count id
    // collides here and serves stale output
    writeFileSync(join(proj, "index.html"), "<h1>version two</h1>");
    const second = await build();
    assert.notEqual(second.snapshotId, first.snapshotId, "content change must change the id");
    const two = await (await fetch(`${BASE_PV}/api/preview/${second.snapshotId}/index.html`, { headers: { authorization: `Bearer ${TOKEN_PV}` } })).text();
    assert.ok(two.includes("version two") && !two.includes("version one"), "the new id serves the new content");
    // the old snapshot is untouched (immutable history)
    const one = await (await fetch(`${BASE_PV}/api/preview/${first.snapshotId}/index.html`, { headers: { authorization: `Bearer ${TOKEN_PV}` } })).text();
    assert.ok(one.includes("version one"), "old snapshot keeps serving its own content");
    // rebuilding IDENTICAL content (byte-for-byte) reuses the snapshot
    writeFileSync(join(proj, "index.html"), ORIGINAL);
    const third = await build();
    assert.equal(third.snapshotId, first.snapshotId, "identical content maps to the original id");
  });
});

// ---- ZWUI-088: the UI surface on the wire is REPORTED, never substituted
// silently. The default mode with no web/dist used to fall back to the legacy
// page with no log line and no health field. Each case boots a RELOCATED copy
// of server/ + public/ so web/dist is exactly what the case says — the result
// does not depend on whether this checkout (or CI) has a built frontend. ----
describe("ZWUI-088 served-UI status (web/dist fallback)", () => {
  const uiAuth = { authorization: `Bearer ${TOKEN}` };
  const booted = [];

  // relocate the server under a fresh root and boot it; the child's complete
  // stdout + stderr is captured for the boot-log assertions
  async function bootRelocated(port, env = {}) {
    const root = mkdtempSync(join(tmpdir(), "zc-ui-"));
    cpSync(join(SERVER_ROOT, "server"), join(root, "server"), { recursive: true });
    cpSync(join(SERVER_ROOT, "public"), join(root, "public"), { recursive: true });
    mkdirSync(join(root, "home"), { recursive: true });
    const nonce = randomUUID();
    const proc = spawn(process.execPath, [join(root, "server", "index.js")], {
      env: {
        ...process.env,
        // the default is STATED, not inherited: a ZCODE_UI=legacy in the
        // parent environment would turn the "missing build" cases into
        // deliberate rollbacks (no warning) and test something else entirely
        ZCODE_UI: "modern",
        PORT: String(port),
        HOST: "127.0.0.1",
        ZCODE_WEB_TOKEN: TOKEN,
        ZCODE_INSTANCE_ID: nonce,
        ZCODE_CLI_ENTRY: join(SERVER_ROOT, "scripts", "fake-cli.mjs"),
        ZCODE_WORKSPACE_ROOT: root,
        ZCODE_HOME: join(root, "home"),
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    proc.stdout.on("data", (c) => { log += c; });
    proc.stderr.on("data", (c) => { log += c; });
    const base = `http://127.0.0.1:${port}`;
    booted.push({ proc, root });
    await waitForVerifiedServer(proc, base, nonce, 10_000, "bootRelocated");
    return { base, root, log: () => log };
  }

  // the boot summary ends with the `auth` line; judging the lines before it
  // only once it has arrived makes both the positive and the "no warning"
  // assertions meaningful
  async function bootLog(ui) {
    for (let i = 0; i < 80 && !ui.log().includes("auth      :"); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    return ui.log();
  }

  after(async () => {
    for (const { proc } of booted) {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGTERM");
        await new Promise((res) => proc.once("exit", res));
      }
    }
    for (const { root } of booted) rmSync(root, { recursive: true, force: true });
  });

  it("a missing web/dist is reported: boot warning, /api/health, and the legacy page on the wire", async () => {
    const ui = await bootRelocated(PORT + 11);
    // the wire: the root is answered by the LEGACY page, not the SPA shell
    const page = await fetch(`${ui.base}/`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes('<div id="app">'), "the rollback surface is what is served");
    assert.ok(!html.includes('<div id="root">'), "not the modern shell");
    // …and the legacy surface has no SPA fallback, so modern deep links (a
    // bookmark, a reload on /w/<project>/s/<session>) are a bare 404 for as
    // long as the fallback is in effect — recorded as a consequence of the
    // substitution, not as desired behavior
    assert.equal((await fetch(`${ui.base}/w/demo`)).status, 404);
    // the boot summary says so
    const log = await bootLog(ui);
    assert.match(log, /ui        : legacy/, "the boot summary names the served surface");
    assert.match(log, /WARNING   : [^\n]*web\/dist[^\n]*legacy/i, "…with a warning that names the cause");
    // and so does health — without turning `ok` into an outage
    const r = await fetch(`${ui.base}/api/health`, { headers: uiAuth });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, true, "a missing UI build is degraded, not down");
    assert.equal(j.ui.requested, "modern");
    assert.equal(j.ui.serving, "legacy");
    assert.equal(j.ui.buildPresent, false);
    assert.match(j.ui.warning, /web\/dist/, "the warning names what is missing");
    assert.match(j.ui.warning, /npm --prefix web run build/, "…and how to fix it");
    // the new field sits with the rest of health: behind the bearer token
    assert.equal((await fetch(`${ui.base}/api/health`)).status, 401);
  });

  it("a build that appears later is served on the next request, and health follows the wire", async () => {
    const ui = await bootRelocated(PORT + 12);
    const health = async () => (await fetch(`${ui.base}/api/health`, { headers: uiAuth })).json();
    assert.equal((await health()).ui.serving, "legacy", "starts on the reported fallback");

    const dist = join(ui.root, "web", "dist");
    mkdirSync(join(dist, "assets"), { recursive: true });
    writeFileSync(join(dist, "index.html"), '<!doctype html><html><body><div id="root"></div><script type="module" src="/assets/app-abc123.js"></script></body></html>');
    writeFileSync(join(dist, "assets", "app-abc123.js"), "export const built = true;\n");

    // no restart: the next deep link is the modern shell
    const shell = await (await fetch(`${ui.base}/w/demo`)).text();
    assert.ok(shell.includes('<div id="root">'), "the build is picked up without a restart");
    assert.equal((await health()).ui.serving, "modern", "health reports what the wire now serves");
    assert.equal((await health()).ui.buildPresent, true);
    assert.equal((await health()).ui.warning, null);
    // the modern static contract that the fallback used to hide from view
    const asset = await fetch(`${ui.base}/assets/app-abc123.js`);
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get("content-type"), "text/javascript; charset=utf-8");
    assert.equal(asset.headers.get("cache-control"), "public, max-age=31536000, immutable", "hashed assets are immutable");
    assert.equal((await fetch(`${ui.base}/assets/missing.js`)).status, 404, "an absent hashed asset is a real 404, never the SPA shell");

    // …and the reverse: a build that goes away returns to the REPORTED fallback
    rmSync(dist, { recursive: true, force: true });
    const back = await health();
    assert.equal(back.ui.serving, "legacy");
    assert.equal(back.ui.buildPresent, false);
    assert.match(back.ui.warning, /web\/dist/);
  });

  it("ZCODE_UI=legacy is an explicit rollback: the legacy page, and no warning", async () => {
    const ui = await bootRelocated(PORT + 13, { ZCODE_UI: "legacy" });
    const j = await (await fetch(`${ui.base}/api/health`, { headers: uiAuth })).json();
    assert.deepEqual(j.ui, { requested: "legacy", serving: "legacy", buildPresent: false, warning: null });
    const log = await bootLog(ui);
    assert.match(log, /ui        : legacy/, "still named in the boot summary");
    assert.doesNotMatch(log, /WARNING/, "a deliberate rollback is not a fault");
    assert.ok((await (await fetch(`${ui.base}/`)).text()).includes('<div id="app">'));
  });

  it("an unrecognized ZCODE_UI value is reported instead of silently serving the legacy page", async () => {
    const ui = await bootRelocated(PORT + 14, { ZCODE_UI: "modren" }); // the typo
    const j = await (await fetch(`${ui.base}/api/health`, { headers: uiAuth })).json();
    assert.equal(j.ui.requested, "modren", "the operator sees what was actually set");
    assert.equal(j.ui.serving, "legacy");
    assert.match(j.ui.warning, /ZCODE_UI/, "the warning points at the variable");
    assert.match(await bootLog(ui), /WARNING   : [^\n]*ZCODE_UI/);
  });
});

// ---- ZWUI-059: content search indexes real text and never throws on the
// SQLite bind path; a missing source DB is an empty index, not a crash ----
describe("ZWUI-059 ContentSearchIndex", async () => {
  const { ContentSearchIndex } = await import("../server/sessions.js");
  const { DatabaseSync } = await import("node:sqlite");

  function makeSourceDb(dbPath, dir) {
    const db = new DatabaseSync(dbPath, { timeout: 10000 });
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER);
    `);
    db.prepare("INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
      .run("sess_idx", "indexable session", dir, 1, 2);
    const insPart = db.prepare("INSERT INTO part (id, message_id, session_id, data, sequence) VALUES (?,?,?,?,?)");
    insPart.run("p1", "m1", "sess_idx", JSON.stringify({ type: "text", text: "the quick brown fox hides a secret-fox-token" }), 0);
    insPart.run("p2", "m1", "sess_idx", JSON.stringify({ type: "tool", tool: "Bash", state: { status: "completed" } }), 1);
    insPart.run("p3", "m2", "sess_idx", JSON.stringify({ type: "text", text: "another searchable passage about porcupines" }), 0);
    // a rowid gap: deleted part leaves sparse rowids the watermark must pass
    insPart.run("p5", "m3", "sess_idx", JSON.stringify({ type: "text", text: "trailing tail text" }), 0);
    db.close();
    return dbPath;
  }

  it("indexes text parts chunk-by-chunk and finds scoped content", () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-idx-"));
    const src = makeSourceDb(join(dir, "db.sqlite"), dir);
    const idx = new ContentSearchIndex(join(dir, "search-index.sqlite"), src);
    const p1 = idx.indexChunk([dir], { chunk: 2 });
    assert.equal(p1.total > 0, true, "source rowid total reported");
    assert.ok(p1.indexedThrough > 0, "watermark advanced past the first chunk");
    const p2 = idx.indexChunk([dir], { chunk: 2 });
    assert.equal(p2.indexedThrough, p2.total, "second chunk converges to the source total");
    const hits = idx.search("secret-fox-token", [dir]);
    assert.deepEqual(hits.map((h) => h.id), ["sess_idx"]);
    assert.ok(idx.search("porcupines", [dir]).length === 1, "later rows indexed too");
    // tool parts are not text — the fixture's tool part must not match
    assert.equal(idx.search("Bash", [dir]).length, 0);
    // no duplicate rows after re-indexing an already-covered range
    assert.equal(idx.search("secret-fox-token", [dir]).length, 1);
  });

  it("reports an empty index (no throw) when the source DB does not exist", () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-idx-none-"));
    const idx = new ContentSearchIndex(join(dir, "search-index.sqlite"), join(dir, "missing.sqlite"));
    const p = idx.indexChunk([dir]);
    assert.deepEqual({ through: p.indexedThrough, total: p.total }, { through: 0, total: 0 });
    assert.deepEqual(idx.search("anything", [dir]), []);
  });
});

// /api/search stays useful when the content index fails: title hits return,
// the failure is reported in index.error (ZWUI-059 honesty contract).
describe("/api/search isolates content-index failures", () => {
  it("answers 200 with title hits and honest index metadata (or 503 DB_MISSING)", async () => {
    const r = await fetch(`${BASE}/api/search?q=proj`, { headers: auth });
    if (r.status === 503) {
      assert.equal((await r.json()).code, "DB_MISSING");
      return;
    }
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.ok(Array.isArray(j.results));
    assert.equal(typeof j.index.through, "number");
    assert.equal(typeof j.index.total, "number");
  });
});

// ---- ZWUI-062: pagination over VISIBLE messages — no part-window
// truncation, honest totals, CLI-internal messages never surface ----
describe("SessionStore.transcript visible-message pagination", async () => {
  const { SessionStore } = await import("../server/sessions.js");
  const { DatabaseSync } = await import("node:sqlite");

  function buildBigStore(dbPath) {
    const db = new DatabaseSync(dbPath, { timeout: 10000 });
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER);
    `);
    db.prepare("INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
      .run("sess_big", "big", "/tmp", 1, 2);
    const insMsg = db.prepare("INSERT INTO message (id, session_id, data, sequence) VALUES (?,?,?,?)");
    const insPart = db.prepare("INSERT INTO part (id, message_id, session_id, data, sequence) VALUES (?,?,?,?,?)");
    db.exec("BEGIN");
    let seq = 0;
    const N = 2100; // 2100 visible messages × 3 parts ≈ 6300 parts > the old 6000 window
    for (let i = 0; i < N; i++) {
      insMsg.run(`m${i}`, "sess_big", JSON.stringify({ role: "assistant", time: { created: i, completed: i + 1 } }), seq++);
      insPart.run(`m${i}_a`, `m${i}`, "sess_big", JSON.stringify({ type: "step-start" }), 0);
      // two text parts per message: a page boundary must never split them
      insPart.run(`m${i}_t1`, `m${i}`, "sess_big", JSON.stringify({ type: "text", text: `turn-${i} alpha` }), 1);
      insPart.run(`m${i}_t2`, `m${i}`, "sess_big", JSON.stringify({ type: "text", text: `turn-${i} beta` }), 2);
      if (i % 5 === 0) {
        // CLI-internal noise INSIDE the window: excluded from pages AND total
        insMsg.run(`syn${i}`, "sess_big", JSON.stringify({ role: "user", synthetic: true, summary: { title: "s" } }), seq++);
        insPart.run(`syn${i}_p`, `syn${i}`, "sess_big", JSON.stringify({ type: "text", text: `SYNTH-${i} internal` }), 0);
      }
    }
    db.exec("COMMIT");
    db.close();
  }

  it("totals every visible turn, hides internal ones, and never splits a message across pages", () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-big-"));
    const dbPath = join(dir, "db.sqlite");
    buildBigStore(dbPath);
    const store = new SessionStore(dbPath);

    const first = store.transcript("sess_big", { limit: 400, offset: 0 });
    assert.equal(first.total, 2100, "total counts visible content messages, not a part window");
    assert.equal(first.hasMore, true);

    // walk ALL pages: every visible turn exactly once, no internal text anywhere
    const seen = new Map();
    for (let off = 0; off < first.total; off += 400) {
      const page = store.transcript("sess_big", { limit: 400, offset: off });
      for (const t of page.turns) {
        assert.ok(!seen.has(t.id), `turn ${t.id} appeared on two pages`);
        seen.set(t.id, t);
        assert.ok(!t.text.includes("SYNTH-"), "CLI-internal text must never surface");
        assert.equal(t.text, t.id.replace("m", "turn-") + " alpha\n" + t.id.replace("m", "turn-") + " beta",
          "both text parts of a message land on the same page, joined in order");
      }
      assert.ok(page.turns.length <= 400);
    }
    assert.equal(seen.size, 2100, "paging covers every visible turn exactly once");

    // the OLDEST page really is the oldest turns (the old ascending-cap bug)
    const oldest = store.transcript("sess_big", { limit: 5, offset: first.total - 5 });
    assert.deepEqual(oldest.turns.map((t) => t.id), ["m0", "m1", "m2", "m3", "m4"]);
    assert.equal(oldest.hasMore, false, "last page reports hasMore:false");
  });
});

// ---- ZWUI-060: symlink-aware containment across the file/upload/cwd routes ----
describe("ZWUI-060 realpath containment", () => {
  it("rejects a symlink inside a root that points outside (/api/files)", async () => {
    const outside = mkdtempSync(join(tmpdir(), "zc-out-"));
    const secret = join(outside, "secret.txt");
    writeFileSync(secret, "top secret payload");
    const link = join(ws, "proj", "link-out");
    symlinkSync(outside, link, "dir");
    try {
      const r = await fetch(`${BASE}/api/files/${encodeURIComponent(join(link, "secret.txt"))}`, { headers: auth });
      assert.equal(r.status, 403, "a symlink escape must be rejected even with an in-root spelling");
    } finally {
      unlinkSync(link);
    }
  });

  it("still serves real files inside a root (no false positives)", async () => {
    const real = join(ws, "proj", "real.txt");
    writeFileSync(real, "plain workspace file");
    const r = await fetch(`${BASE}/api/files/${encodeURIComponent(real)}`, { headers: auth });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).content, "plain workspace file");
  });

  it("rejects a chat cwd that is a symlink to outside the roots", async () => {
    const outside = mkdtempSync(join(tmpdir(), "zc-out2-"));
    const link = join(ws, "proj-link-out");
    symlinkSync(outside, link, "dir");
    try {
      const r = await chat({ text: "symlink escape", cwd: link });
      assert.equal(r.status, 400);
    } finally {
      unlinkSync(link);
    }
  });
});

// ---- ZWUI-072: uploads collide no more; over-limit attachments are an
// explicit error, never a silent drop ----
describe("upload names and attachment limits", () => {
  it("concurrent same-millisecond same-name uploads do not overwrite each other", async () => {
    const body = (payload) => JSON.stringify({ name: "collide.txt", data: Buffer.from(payload).toString("base64") });
    const [a, b] = await Promise.all([
      fetch(`${BASE}/api/upload`, { method: "POST", headers: auth, body: body("payload-alpha") }),
      fetch(`${BASE}/api/upload`, { method: "POST", headers: auth, body: body("payload-beta") }),
    ]);
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    const ja = await a.json();
    const jb = await b.json();
    assert.notEqual(ja.name, jb.name, "stored names must be collision-resistant");
    const ca = await (await fetch(`${BASE}/api/uploads/${ja.name}`, { headers: auth })).text();
    const cb = await (await fetch(`${BASE}/api/uploads/${jb.name}`, { headers: auth })).text();
    assert.deepEqual([ca, cb].sort(), ["payload-alpha", "payload-beta"], "each stored file keeps its own payload");
  });

  it("more than five attachments is an explicit 400 listing the rejected ones", async () => {
    const up = await fetch(`${BASE}/api/upload`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "att.txt", data: Buffer.from("att").toString("base64") }),
    });
    const { path } = await up.json();
    const six = Array.from({ length: 6 }, () => path);
    const r = await chat({ text: "too many", attachments: six });
    assert.equal(r.status, 400);
    const j = await r.json();
    assert.match(j.error, /too many attachments/);
    assert.equal(j.rejected.length, 1, "the excess attachment is named");
  });
});

// ---- ZWUI-061: an oversize body settles exactly once with a real 413 ----
describe("readBody settles once", () => {
  it("answers 413 promptly for an oversize chat body", async () => {
    const big = "x".repeat(1024 * 1024 + 16);
    const r = await fetch(`${BASE}/api/chat`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: big, cwd: join(ws, "proj"), mode: "plan" }),
    });
    assert.equal(r.status, 413);
    const j = await r.json();
    assert.match(j.error, /too large/);
  });
});

// ---- ZWUI-072: streaming UTF-8 decode in the JSONL reader ----
describe("JobManager stdout multibyte decoding", async () => {
  const { JobManager, config } = await import("../server/zcode.js");

  it("reassembles a multibyte character split across stdout chunks", async () => {
    const prevEntry = config.cliEntry;
    config.cliEntry = join(SERVER_ROOT, "tests", "fixtures", "cli-multibyte.mjs");
    try {
      const mgr = new JobManager();
      const { job } = mgr.start({ text: "multibyte", cwd: ws, mode: "plan" });
      await new Promise((res) => {
        const t = setInterval(() => {
          if (["succeeded", "failed", "cancelled", "timeout"].includes(job.status)) {
            clearInterval(t);
            res();
          }
        }, 25);
      });
      assert.equal(job.status, "succeeded");
      const line = job.lines.find((e) => e.kind === "line");
      assert.equal(line.line.payload.response, "héllo 🌍 done", "the split emoji survives parsing");
    } finally {
      config.cliEntry = prevEntry;
    }
  });
});

// ── review follow-ups: verdict retention, parser boundary, group cleanup,
//    bounded retention, resolver consistency, startup fail-fast ──

// boot an ISOLATED server on its own port+home (never touches the globals
// the shared suite relies on); readiness uses the SAME hard-deadline,
// exit-listening, nonce-verified helper as startServer
async function bootServer(port, { env = {}, homeDir, wsDir } = {}) {
  mkdirSync(join(homeDir, "cli", "db"), { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  const nonce = randomUUID();
  const proc = spawn(process.execPath, [join(SERVER_ROOT, "server", "index.js")], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      ZCODE_WEB_TOKEN: TOKEN,
      ZCODE_INSTANCE_ID: nonce,
      ZCODE_CLI_ENTRY: join(SERVER_ROOT, "scripts", "fake-cli.mjs"),
      ZCODE_WORKSPACE_ROOT: wsDir,
      ZCODE_HOME: homeDir,
      ZCODE_ENABLE_FILES: "1",
      ZCODE_ENABLE_GIT: "1",
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const base = `http://127.0.0.1:${port}`;
  await waitForVerifiedServer(proc, base, nonce, 10_000, "bootServer");
  return { proc, base };
}

describe("review follow-ups", () => {
  it("malformed Host header answers 400 and the process keeps serving", async () => {
    // raw socket: no credentials, malformed Host — must not crash the server
    const sock = (await import("node:net")).connect(PORT, "127.0.0.1");
    await new Promise((r) => sock.once("connect", r));
    sock.write("GET /api/health HTTP/1.1\r\nHost: [::bad\r\n\r\n");
    const raw = await new Promise((r) => {
      let buf = "";
      const t = setTimeout(() => { sock.destroy(); r(buf); }, 3000);
      sock.on("data", (c) => { buf += c; if (buf.includes("\r\n\r\n")) { clearTimeout(t); sock.destroy(); r(buf); } });
      sock.on("error", () => { clearTimeout(t); r(buf); });
    });
    assert.match(raw, /^HTTP\/1\.1 400/, "malformed request gets a controlled 400");
    // …and the same process still answers an authenticated health check
    const after = await fetch(`${BASE}/api/health`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(after.status, 200);
  });

  it("/api/health echoes the boot nonce (readiness proves the build)", async () => {
    const r = await fetch(`${BASE}/api/health`, { headers: { authorization: `Bearer ${TOKEN}` } });
    const j = await r.json();
    assert.ok(typeof j.instance === "string" && j.instance.length > 10, "instance id present");
  });

  it("a cancelled RESUMED session keeps its idle verdict in detail, list, and recent", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const home2 = mkdtempSync(join(tmpdir(), "zc-res-"));
    const ws2 = mkdtempSync(join(tmpdir(), "zc-ws-"));
    const proj = join(ws2, "proj");
    mkdirSync(proj, { recursive: true });
    mkdirSync(join(home2, "cli", "db"), { recursive: true });
    const sid = "sess_resume_verdict_000000000000000000000";
    const db = new DatabaseSync(join(home2, "cli", "db", "db.sqlite"), { timeout: 10000 });
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER);
      CREATE TABLE session_target (session_id TEXT PRIMARY KEY, objective TEXT, status TEXT, tokens_used INTEGER, time_used_seconds INTEGER, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE turn_usage (session_id TEXT, turn_id TEXT, user_message_id TEXT, status TEXT, started_at INTEGER, completed_at INTEGER, duration_ms INTEGER);
      CREATE TABLE todo (session_id TEXT, content TEXT, status TEXT, priority TEXT, position INTEGER, time_created INTEGER, time_updated INTEGER, PRIMARY KEY (session_id, position));
    `);
    db.prepare("INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
      .run(sid, "resumed probe", proj, 1, Date.now());
    // the poisoned state under test: an assistant message whose
    // time.completed was never written (turn cancelled mid-stream)
    db.prepare("INSERT INTO message (id, session_id, data, sequence) VALUES (?,?,?,?)")
      .run("msg_rv", sid, JSON.stringify({ role: "assistant", time: { created: Date.now() - 60_000 } }), 0);
    db.close();

    const { proc, base } = await bootServer(PORT + 7, { homeDir: home2, wsDir: ws2 });
    try {
      const H = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
      // store heuristic alone says busy…
      const before = await (await fetch(`${base}/api/sessions/${sid}`, { headers: H })).json();
      assert.equal(before.runActive, true, "seeded incomplete message reads busy before the run");
      // …resume the session and cancel the turn
      const chatR = await fetch(`${base}/api/chat`, { method: "POST", headers: H, body: JSON.stringify({ text: "wait a while resume verdict", sessionId: sid, cwd: proj, mode: "build" }) });
      assert.equal(chatR.status, 202);
      const { jobId } = await chatR.json();
      await new Promise((r) => setTimeout(r, 700));
      const cancelR = await fetch(`${base}/api/jobs/${jobId}/cancel`, { method: "POST", headers: H });
      assert.equal(cancelR.status, 200);
      let status = "";
      for (let i = 0; i < 40 && !status; i++) {
        await new Promise((r) => setTimeout(r, 150));
        const j = await (await fetch(`${base}/api/jobs/${jobId}`, { headers: H })).json();
        if (["cancelled", "failed", "succeeded"].includes(j.status)) status = j.status;
      }
      assert.equal(status, "cancelled");
      // the verdict survives: ONE resolver answer everywhere
      const detail = await (await fetch(`${base}/api/sessions/${sid}`, { headers: H })).json();
      assert.equal(detail.runActive, false, "detail settles to idle");
      const list = await (await fetch(`${base}/api/sessions?cwd=${encodeURIComponent(proj)}`, { headers: H })).json();
      const row = list.sessions.find((s) => s.id === sid);
      assert.equal(row?.active, false, "list agrees with detail");
      const recent = await (await fetch(`${base}/api/sessions/recent?limit=50`, { headers: H })).json();
      const rrow = recent.sessions.find((s) => s.id === sid);
      assert.equal(rrow?.active, false, "recent agrees with detail");
    } finally {
      proc.kill();
    }
  });

  it("terminal-job expiry leaves a small verdict record, not the full job", async () => {
    const home2 = mkdtempSync(join(tmpdir(), "zc-ret-"));
    const ws2 = mkdtempSync(join(tmpdir(), "zc-rws-"));
    const { proc, base } = await bootServer(PORT + 8, { homeDir: home2, wsDir: ws2, env: { ZCODE_JOB_RETENTION_MS: "400" } });
    try {
      const H = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
      const chatR = await fetch(`${base}/api/chat`, { method: "POST", headers: H, body: JSON.stringify({ text: "retention probe", cwd: ws2, permissionMode: "full-access" }) });
      const { jobId } = await chatR.json();
      let sid = null;
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 150));
        const j = await (await fetch(`${base}/api/jobs/${jobId}`, { headers: H })).json();
        sid = j.sessionId ?? sid;
        if (["succeeded", "failed"].includes(j.status)) break;
      }
      assert.ok(sid, "session id learned from the job");
      // past the retention window: the job is reaped…
      await new Promise((r) => setTimeout(r, 900));
      const reaped = await fetch(`${base}/api/jobs/${jobId}`, { headers: H });
      assert.equal(reaped.status, 404, "replay window closed");
      // …but the compact terminal record still serves the web-only session
      // WITH its metadata — title, directory, and createdAt ride along on
      // the record, not just the idle verdict
      const detail = await fetch(`${base}/api/sessions/${sid}`, { headers: H });
      assert.equal(detail.status, 200, "synthetic detail from terminal record");
      const dj = await detail.json();
      assert.equal(dj.runActive, false);
      assert.equal(dj.session.directory, ws2, "directory preserved by the record");
      assert.equal(dj.session.title, "retention probe", "title preserved by the record");
      assert.equal(dj.session.mode, "yolo");
      assert.equal(dj.session.permissionMode, "full-access");
      assert.ok(Number(dj.session.createdAt) > 0, "createdAt preserved by the record");
    } finally {
      proc.kill();
    }
  });

  it("startup fails fast and clearly when the port is already held", async () => {
    const proc = spawn(process.execPath, [join(SERVER_ROOT, "server", "index.js")], {
      env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1", ZCODE_WEB_TOKEN: TOKEN, ZCODE_INSTANCE_ID: randomUUID(), ZCODE_CLI_ENTRY: join(SERVER_ROOT, "scripts", "fake-cli.mjs"), ZCODE_WORKSPACE_ROOT: ws, ZCODE_HOME: home },
      stdio: ["ignore", "ignore", "ignore"],
    });
    const code = await new Promise((resolve) => {
      const t = setTimeout(() => { proc.kill(); resolve("timeout"); }, 8000);
      proc.once("exit", (c) => { clearTimeout(t); resolve(c); });
    });
    assert.notEqual(code, "timeout", "bind failure must exit promptly, not hang");
    assert.notEqual(code, 0, "double-bind cannot succeed");
  });

  it("readiness helper is deadline-bound even when a listener accepts and never responds", async () => {
    // the failure mode under test: the poll's fetch parks forever on a
    // hanging listener, so loop-internal deadline checks never re-run
    const { createServer: makeRaw } = await import("node:http");
    const hanger = makeRaw(() => { /* accept and withhold the response */ });
    await new Promise((r) => hanger.listen(0, "127.0.0.1", r));
    const port = hanger.address().port;
    const stubProc = { once() {}, off() {}, exitCode: null };
    const t0 = Date.now();
    await assert.rejects(
      waitForVerifiedServer(stubProc, `http://127.0.0.1:${port}`, "nonce-that-never-answers", 1_200, "probe"),
      /no verified server/,
    );
    const elapsed = Date.now() - t0;
    hanger.close();
    assert.ok(elapsed < 4_000, `deadline must abort the parked request (took ${elapsed}ms)`);
  });

  it("cancellation SIGKILLs the process GROUP — an orphan ignoring SIGTERM dies too", async () => {
    const { JobManager, config } = await import("../server/zcode.js");
    const prevEntry = config.cliEntry;
    const pidFile = join(tmpdir(), `orphan-${randomUUID()}.pid`);
    process.env.ORPHAN_PID_FILE = pidFile;
    config.cliEntry = join(SERVER_ROOT, "tests", "fixtures", "cli-orphan.mjs");
    try {
      const mgr = new JobManager();
      const { job } = mgr.start({ text: "spawn orphan", cwd: ws, mode: "plan" });
      // wait for the fixture to have spawned its tool child
      let childPid = 0;
      for (let i = 0; i < 50 && !childPid; i++) {
        await new Promise((r) => setTimeout(r, 100));
        if (existsSync(pidFile)) childPid = Number(readFileSync(pidFile, "utf8").trim());
      }
      assert.ok(childPid > 0, "orphan pid file written");
      process.kill(childPid, 0); // alive before cancel
      assert.equal(mgr.cancel(job.id), true);
      for (let i = 0; i < 40 && !["cancelled", "failed"].includes(job.status); i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(job.status, "cancelled", "leader cancelled promptly");
      // the escalation window (5s) must clear the group even though the
      // leader is gone and the job is already terminal
      let dead = false;
      for (let i = 0; i < 90 && !dead; i++) {
        await new Promise((r) => setTimeout(r, 150));
        try { process.kill(childPid, 0); } catch { dead = true; }
      }
      assert.ok(dead, "orphaned tool process reaped by the group escalation");
    } finally {
      delete process.env.ORPHAN_PID_FILE;
      config.cliEntry = prevEntry;
    }
  });
});


// Session compact under the PROMPT engine: the endpoint resolves the session
// from the store, guards roots, and launches a regular /compact job.
describe("session compact (prompt engine)", () => {
  it("starts a /compact job for a known session and rejects unknown/root-escaping ones", async () => {
    // create a session through a normal chat turn (the fake CLI adopts it)
    const chat = await fetch(`${BASE}/api/chat`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ text: "compact setup", cwd: ws, mode: "plan" }),
    });
    const accepted = await chat.json();
    const jobId = accepted.jobId;
    await (async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const j = await (await fetch(`${BASE}/api/jobs/${jobId}`, { headers: auth })).json();
        if (j.status && j.status !== "running" && j.status !== "queued") return;
        await new Promise((r) => setTimeout(r, 150));
      }
    })();
    const job = await (await fetch(`${BASE}/api/jobs/${jobId}`, { headers: auth })).json();

    // the fake CLI never writes the CLI store — plant the session row the
    // compact route resolves (directory inside the allowed workspace root)
    const { DatabaseSync } = await import("node:sqlite");
    const dbDir = join(home, "cli", "db");
    mkdirSync(dbDir, { recursive: true });
    const db = new DatabaseSync(join(dbDir, "db.sqlite"), { timeout: 10000 });
    db.exec(`
      CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);
      CREATE TABLE IF NOT EXISTS message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
      CREATE TABLE IF NOT EXISTS part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER);
    `);
    db.prepare("INSERT OR REPLACE INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
      .run(job.sessionId, "compact test", ws, Date.now(), Date.now());
    db.close();

    const compact = await fetch(`${BASE}/api/sessions/${job.sessionId}/compact`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(compact.status, 202);
    const body = await compact.json();
    assert.equal(body.engine, "prompt");
    assert.match(body.jobId, /^[0-9a-f-]{36}$/);

    const unknown = await fetch(`${BASE}/api/sessions/sess_nope_not_a_real/compact`, {
      method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}",
    });
    assert.equal(unknown.status, 404);
  });
});

// Session fork is agent-engine-only (protocol session/fork has no prompt-mode
// counterpart): under the default prompt engine the endpoint must say so
// explicitly, and the same store resolution / roots guard applies.
describe("session fork route (prompt engine)", () => {
  it("answers 501 for a known session and 404 for unknown/root-escaping ones", async () => {
    const chat = await fetch(`${BASE}/api/chat`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ text: "fork setup", cwd: ws, mode: "plan" }),
    });
    const accepted = await chat.json();
    const jobId = accepted.jobId;
    await (async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const j = await (await fetch(`${BASE}/api/jobs/${jobId}`, { headers: auth })).json();
        if (j.status && j.status !== "running" && j.status !== "queued") return;
        await new Promise((r) => setTimeout(r, 150));
      }
    })();
    const job = await (await fetch(`${BASE}/api/jobs/${jobId}`, { headers: auth })).json();

    const { DatabaseSync } = await import("node:sqlite");
    const dbDir = join(home, "cli", "db");
    mkdirSync(dbDir, { recursive: true });
    const db = new DatabaseSync(join(dbDir, "db.sqlite"), { timeout: 10000 });
    db.exec(`
      CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);
    `);
    db.prepare("INSERT OR REPLACE INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
      .run(job.sessionId, "fork test", ws, Date.now(), Date.now());
    db.close();

    const fork = await fetch(`${BASE}/api/sessions/${job.sessionId}/fork`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ messageId: "msg_boundary_1" }),
    });
    assert.equal(fork.status, 501);
    const body = await fork.json();
    assert.equal(body.code, "ENGINE_UNSUPPORTED");

    const unknown = await fetch(`${BASE}/api/sessions/sess_nope_not_a_real/fork`, {
      method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}",
    });
    assert.equal(unknown.status, 404);
  });
});

// Workflow artifact read faces are agent-engine-only like fork; the route
// family shares the store resolution / roots guard.
describe("workflow artifacts routes (prompt engine)", () => {
  it("answers 501 for known sessions, 404 for unknown ones, 400 for bad ids", async () => {
    const chat = await fetch(`${BASE}/api/chat`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ text: "wf setup", cwd: ws, mode: "plan" }),
    });
    const accepted = await chat.json();
    const jobId = accepted.jobId;
    await (async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const j = await (await fetch(`${BASE}/api/jobs/${jobId}`, { headers: auth })).json();
        if (j.status && j.status !== "running" && j.status !== "queued") return;
        await new Promise((r) => setTimeout(r, 150));
      }
    })();
    const job = await (await fetch(`${BASE}/api/jobs/${jobId}`, { headers: auth })).json();

    const { DatabaseSync } = await import("node:sqlite");
    const dbDir = join(home, "cli", "db");
    mkdirSync(dbDir, { recursive: true });
    const db = new DatabaseSync(join(dbDir, "db.sqlite"), { timeout: 10000 });
    db.exec(`CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);`);
    db.prepare("INSERT OR REPLACE INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
      .run(job.sessionId, "wf test", ws, Date.now(), Date.now());
    db.close();

    const runs = await fetch(`${BASE}/api/sessions/${job.sessionId}/workflow-runs`, { headers: auth });
    assert.equal(runs.status, 501);
    assert.equal((await runs.json()).code, "ENGINE_UNSUPPORTED");

    const artifacts = await fetch(`${BASE}/api/sessions/${job.sessionId}/workflow-runs/run_1/artifacts`, { headers: auth });
    assert.equal(artifacts.status, 501);

    const unknown = await fetch(`${BASE}/api/sessions/sess_nope_not_a_real/workflow-runs`, { headers: auth });
    assert.equal(unknown.status, 404);

    // encoded path separators in ids are rejected before any protocol call
    const badArtifact = await fetch(`${BASE}/api/sessions/${job.sessionId}/workflow-runs/run_1/artifacts/${encodeURIComponent("a/b")}?version=1`, { headers: auth });
    assert.equal(badArtifact.status, 400);
  });
});

// Permission resolution route: agent-engine-only answer path for held
// interaction/requestPermission calls. Route-level contract under the prompt
// engine: 501 for a resolvable session, 400 without an optionId, 404 for
// unknown or root-escaping sessions. (The held/resolve round-trip itself is
// covered end-to-end in agent-bridge.test.mjs against the fake agent-server.)
describe("permission resolve route (prompt engine)", () => {
  it("validates input and guards the session store before engine dispatch", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const dbDir = join(home, "cli", "db");
    mkdirSync(dbDir, { recursive: true });
    const db = new DatabaseSync(join(dbDir, "db.sqlite"), { timeout: 10000 });
    db.exec(`CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);`);
    db.prepare("INSERT OR REPLACE INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
      .run("sess_perm_route_probe", "perm route test", ws, Date.now(), Date.now());
    db.close();

    // known session, prompt engine → explicit 501
    const engine = await fetch(`${BASE}/api/sessions/sess_perm_route_probe/permissions/req_probe_1`, {
      method: "POST", headers: auth, body: JSON.stringify({ optionId: "allowOnce" }),
    });
    assert.equal(engine.status, 501);
    assert.equal((await engine.json()).code, "ENGINE_UNSUPPORTED");

    // missing optionId → 400 before any session work
    const noOption = await fetch(`${BASE}/api/sessions/sess_perm_route_probe/permissions/req_probe_1`, {
      method: "POST", headers: auth, body: "{}",
    });
    assert.equal(noOption.status, 400);

    // unknown session → 404
    const unknown = await fetch(`${BASE}/api/sessions/sess_nope_not_a_real/permissions/req_probe_1`, {
      method: "POST", headers: auth, body: JSON.stringify({ optionId: "allowOnce" }),
    });
    assert.equal(unknown.status, 404);

    // encoded separators in a requestId never match the route (map lookup only)
    const badId = await fetch(`${BASE}/api/sessions/sess_perm_route_probe/permissions/${encodeURIComponent("a/b")}`, {
      method: "POST", headers: auth, body: JSON.stringify({ optionId: "allowOnce" }),
    });
    assert.equal(badId.status, 404);
  });
});

// User-input resolution route mirrors the permission route family: engine
// gate, input validation, and session-store guard (round-trip coverage
// lives in agent-bridge.test.mjs).
describe("user input resolve route (prompt engine)", () => {
  it("validates action and guards the session store before engine dispatch", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const dbDir = join(home, "cli", "db");
    mkdirSync(dbDir, { recursive: true });
    const db = new DatabaseSync(join(dbDir, "db.sqlite"), { timeout: 10000 });
    db.exec(`CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);`);
    db.prepare("INSERT OR REPLACE INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
      .run("sess_uinput_route_probe", "uinput route test", ws, Date.now(), Date.now());
    db.close();

    const engine = await fetch(`${BASE}/api/sessions/sess_uinput_route_probe/user-input/req_probe_1`, {
      method: "POST", headers: auth, body: JSON.stringify({ action: "accept", answers: { q: "a" } }),
    });
    assert.equal(engine.status, 501);
    assert.equal((await engine.json()).code, "ENGINE_UNSUPPORTED");

    const badAction = await fetch(`${BASE}/api/sessions/sess_uinput_route_probe/user-input/req_probe_1`, {
      method: "POST", headers: auth, body: JSON.stringify({ action: "explode" }),
    });
    assert.equal(badAction.status, 400);

    const unknown = await fetch(`${BASE}/api/sessions/sess_nope_not_a_real/user-input/req_probe_1`, {
      method: "POST", headers: auth, body: JSON.stringify({ action: "cancel" }),
    });
    assert.equal(unknown.status, 404);
  });
});

// ZWUI-105 (#63): per-project interactive shell (PTY), distinct from the
// read-only agent terminal. Auth, cwd confinement, env scrub, replay,
// isolation between projects, resize/kill/restart, audit without input.
describe("ZWUI-105 project shell", () => {
  const shellApi = (path, init = {}) => fetch(`${BASE}${path}`, { ...init, headers: { ...auth, ...(init.headers || {}) } });
  async function collectShell(id, ms = 5000, needle = "") {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    let text = "";
    try {
      const r = await fetch(`${BASE}/api/shells/${id}/stream`, { headers: { authorization: `Bearer ${TOKEN}` }, signal: ctrl.signal });
      assert.equal(r.status, 200);
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const frame = buf.slice(0, idx); buf = buf.slice(idx + 2);
          const line = frame.split("\n").find((l) => l.startsWith("data:"));
          if (!line) continue;
          const ev = JSON.parse(line.slice(5));
          if (ev.kind === "output") text += Buffer.from(ev.data, "base64").toString("utf8");
          if (needle && text.includes(needle)) { ctrl.abort(); return text; }
        }
      }
    } catch { /* abort = deadline or needle reached */ } finally { clearTimeout(timer); }
    return text;
  }

  it("PTY shell: pwd/ls in project, env scrubbed, replay, isolation, resize, restart, kill, audit", async () => {
    const proj = join(ws, "proj");
    const other = join(ws, "other-proj");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(proj, "shell-marker.txt"), "x");

    // unauthenticated + cwd escape are refused before any spawn
    assert.equal((await fetch(`${BASE}/api/shells`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: proj }) })).status, 401);
    const escape = await shellApi("/api/shells", { method: "POST", body: JSON.stringify({ cwd: "/etc" }) });
    assert.equal(escape.status, 400);

    const created = await shellApi("/api/shells", { method: "POST", body: JSON.stringify({ cwd: proj, cols: 100, rows: 30 }) });
    assert.equal(created.status, 201);
    const shell = (await created.json()).shell;
    assert.equal(shell.cwd, proj);
    assert.equal(shell.status, "running");
    assert.ok(shell.pid > 0);

    const send = (data) => shellApi(`/api/shells/${shell.id}/input`, { method: "POST", body: JSON.stringify({ data }) });
    assert.equal((await send("pwd; ls; echo TOKEN=[$ZCODE_WEB_TOKEN]; tty\n")).status, 200);
    const out = await collectShell(shell.id, 6000, "/dev/pts/");
    assert.ok(out.includes(proj), `pwd output missing project path: ${JSON.stringify(out.slice(-400))}`);
    assert.ok(out.includes("shell-marker.txt"), "ls output missing marker file");
    assert.ok(out.includes("TOKEN=[]"), "web token leaked into shell env");
    assert.ok(!out.includes(TOKEN), "token value present in shell output");

    // replay after the fact (refresh persistence): a fresh stream replays
    // the scrollback buffer without re-running anything
    const replay = await collectShell(shell.id, 3000, "shell-marker.txt");
    assert.ok(replay.includes("shell-marker.txt"));

    // resize is accepted and reflected
    const rz = await shellApi(`/api/shells/${shell.id}/resize`, { method: "POST", body: JSON.stringify({ cols: 120, rows: 40 }) });
    assert.equal(rz.status, 200);
    assert.equal((await rz.json()).shell.cols, 120);

    // isolation: the other project lists no shells until one is made there,
    // and its shell starts in its own cwd
    const listOther0 = await (await shellApi(`/api/shells?cwd=${encodeURIComponent(other)}`)).json();
    assert.equal(listOther0.shells.length, 0);
    const created2 = await shellApi("/api/shells", { method: "POST", body: JSON.stringify({ cwd: other }) });
    const shell2 = (await created2.json()).shell;
    await shellApi(`/api/shells/${shell2.id}/input`, { method: "POST", body: JSON.stringify({ data: "pwd\n" }) });
    const out2 = await collectShell(shell2.id, 6000, other);
    assert.ok(out2.includes(other));
    const listProj = await (await shellApi(`/api/shells?cwd=${encodeURIComponent(proj)}`)).json();
    assert.deepEqual(listProj.shells.map((s) => s.id), [shell.id]);

    // restart: same id/cwd, new pid, still usable
    const restarted = await shellApi(`/api/shells/${shell.id}/restart`, { method: "POST", body: "{}" });
    assert.equal(restarted.status, 200);
    const shellR = (await restarted.json()).shell;
    assert.equal(shellR.id, shell.id);
    assert.notEqual(shellR.pid, shell.pid);
    await shellApi(`/api/shells/${shell.id}/input`, { method: "POST", body: JSON.stringify({ data: "echo after-restart-$((6*7))\n" }) });
    assert.ok((await collectShell(shell.id, 6000, "after-restart-42")).includes("after-restart-42"));

    // kill both; list empties; audit log has start/stop, never input text
    assert.equal((await shellApi(`/api/shells/${shell.id}`, { method: "DELETE" })).status, 200);
    assert.equal((await shellApi(`/api/shells/${shell2.id}`, { method: "DELETE" })).status, 200);
    const listAfter = await (await shellApi(`/api/shells?cwd=${encodeURIComponent(proj)}`)).json();
    assert.equal(listAfter.shells.length, 0);
    const audit = readFileSync(join(home, "web", "shell-audit.log"), "utf8");
    assert.ok(audit.includes('"event":"start"') && audit.includes('"event":"stop"'));
    assert.ok(!audit.includes("after-restart"), "audit must never record shell input");
  });
});

// Dot round2: shell fail-closed without a token (P1) + spawn-error
// finalization exactly once with capacity recovery (P2).
describe("Dot round2 shell hardening", () => {
  it("no token configured: every shell op/stream is refused, no shell created", async () => {
    const home2 = mkdtempSync(join(tmpdir(), "zc-notoken-"));
    const ws2 = mkdtempSync(join(tmpdir(), "zc-notoken-ws-"));
    mkdirSync(join(ws2, "proj"), { recursive: true });
    const nonce = randomUUID();
    const proc = spawn(process.execPath, [join(SERVER_ROOT, "server", "index.js")], {
      env: {
        ...process.env,
        PORT: String(PORT + 21),
        HOST: "127.0.0.1",
        ZCODE_WEB_TOKEN: "",
        ZCODE_INSTANCE_ID: nonce,
        ZCODE_CLI_ENTRY: join(SERVER_ROOT, "scripts", "fake-cli.mjs"),
        ZCODE_WORKSPACE_ROOT: ws2,
        ZCODE_HOME: home2,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const base = `http://127.0.0.1:${PORT + 21}`;
    try {
      // health is open in no-token mode; wait for OUR instance nonce
      const deadline = Date.now() + 10_000;
      for (;;) {
        try {
          const r = await fetch(`${base}/api/health`);
          if (r.ok && (await r.json()).instance === nonce) break;
        } catch { /* not up yet */ }
        if (Date.now() > deadline) throw new Error("no-token server did not start");
        await new Promise((r) => setTimeout(r, 100));
      }
      const proj = join(ws2, "proj");
      const json = { "content-type": "application/json" };
      const attempts = [
        fetch(`${base}/api/shells?cwd=${encodeURIComponent(proj)}`),
        fetch(`${base}/api/shells`, { method: "POST", headers: json, body: JSON.stringify({ cwd: proj }) }),
        fetch(`${base}/api/shell-ticket`, { method: "POST", headers: json, body: JSON.stringify({ shellId: "12345678-1234-1234-1234-123456789abc" }) }),
        fetch(`${base}/api/shells/12345678-1234-1234-1234-123456789abc/stream`),
        fetch(`${base}/api/shells/12345678-1234-1234-1234-123456789abc/input`, { method: "POST", headers: json, body: JSON.stringify({ data: "id\n" }) }),
        fetch(`${base}/api/shells/12345678-1234-1234-1234-123456789abc`, { method: "DELETE" }),
      ];
      for (const r of await Promise.all(attempts)) {
        assert.equal(r.status, 401, "shell route must fail closed without a token");
        assert.equal((await r.json()).code, "SHELL_AUTH_REQUIRED");
      }
      // capability advertises the shell as unavailable, and no shell was
      // ever created (no audit log written)
      const cfg = await (await fetch(`${base}/api/config`)).json();
      assert.equal(cfg.shell.available, false);
      assert.equal(cfg.shell.authRequired, true);
      assert.equal(existsSync(join(home2, "web", "shell-audit.log")), false, "no shell created in no-token mode");
    } finally {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
      rmSync(home2, { recursive: true, force: true });
      rmSync(ws2, { recursive: true, force: true });
    }
  });

  it("spawn error finalizes exactly once: status exited, capacity recovered", async () => {
    const { ShellManager } = await import("../server/shell.js");
    const { EventEmitter } = await import("node:events");
    const { PassThrough } = await import("node:stream");
    const procs = [];
    const spawnImpl = () => {
      const proc = new EventEmitter();
      proc.pid = undefined; // spawn failure: no pid
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.stdin = new PassThrough();
      proc.stdio = [proc.stdin, proc.stdout, proc.stderr, new PassThrough()];
      procs.push(proc);
      return proc;
    };
    const mgr = new ShellManager({ auditDir: null, spawnImpl });
    try {
      const view = mgr.create(tmpdir(), {});
      assert.equal(view.status, "running");
      const shell = mgr.get(view.id);
      const exits = [];
      shell.subscribers.add((ev) => { if (ev.kind === "exit") exits.push(ev); });
      // error WITHOUT exit (the Dot case), then a late exit: exactly once
      procs[0].emit("error", new Error("spawn python3 ENOENT"));
      assert.equal(shell.status, "exited");
      assert.match(shell.exitReason, /spawn failed/);
      assert.equal(shell.pid, null);
      procs[0].emit("exit", 1, null);
      assert.equal(exits.length, 1, "exit published exactly once");
      // capacity recovered: exited shells do not count as running
      const running = mgr.list(tmpdir()).filter((s) => s.status === "running");
      assert.equal(running.length, 0);
      const view2 = mgr.create(tmpdir(), {});
      assert.equal(view2.status, "running", "a new shell can start after spawn failure");
      mgr.kill(view2.id);
    } finally {
      clearInterval(mgr.reaper);
    }
  });
});

// Dot round3: consent-bound idempotency over HTTP + shell old-generation
// callbacks filtered after restart.
describe("Dot round3 consent idempotency + shell generation", () => {
  it("same key + changed confirmNewSession = 409; new key retry starts", async () => {
    const key = `consent-${randomUUID()}`;
    const r1 = await chat({ text: "consent idem send", confirmNewSession: false }, { "x-request-id": key });
    assert.equal(r1.status, 202);
    const j1 = await r1.json();
    const rConflict = await chat({ text: "consent idem send", confirmNewSession: true }, { "x-request-id": key });
    assert.equal(rConflict.status, 409, "changed consent must not replay the unconfirmed job");
    assert.equal((await rConflict.json()).code, "IDEMPOTENCY_CONFLICT");
    const rReplay = await chat({ text: "consent idem send" }, { "x-request-id": key });
    assert.equal(rReplay.status, 200);
    const jReplay = await rReplay.json();
    assert.equal(jReplay.replayed, true);
    assert.equal(jReplay.jobId, j1.jobId);
    const rRetry = await chat(
      { text: "consent idem send", confirmNewSession: true },
      { "x-request-id": `${key}-retry` },
    );
    assert.equal(rRetry.status, 202);
    const jRetry = await rRetry.json();
    assert.notEqual(jRetry.jobId, j1.jobId);
    await collectSse(j1.jobId);
    await collectSse(jRetry.jobId);
  });

  it("shell: late output/error from old generation dropped after restart", async () => {
    const { ShellManager } = await import("../server/shell.js");
    const { EventEmitter } = await import("node:events");
    const { PassThrough } = await import("node:stream");
    const procs = [];
    const spawnImpl = () => {
      const proc = new EventEmitter();
      proc.pid = 1000 + procs.length;
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.stdin = new PassThrough();
      proc.stdio = [proc.stdin, proc.stdout, proc.stderr, new PassThrough()];
      proc.kill = () => {};
      procs.push(proc);
      return proc;
    };
    const mgr = new ShellManager({ auditDir: null, spawnImpl });
    try {
      const view = mgr.create(tmpdir(), {});
      const shell = mgr.get(view.id);
      procs[0].stdout.write("old-gen-output\n");
      await new Promise((r) => setTimeout(r, 30));
      mgr.restart(view.id);
      assert.equal(procs.length, 2);
      procs[1].stdout.write("new-gen-output\n");
      await new Promise((r) => setTimeout(r, 30));
      // late callbacks from the OLD helper, after restart cleared scrollback
      procs[0].stdout.write("LATE-OLD-STDOUT\n");
      procs[0].stderr.write("LATE-OLD-STDERR\n");
      procs[0].emit("error", new Error("late old helper error"));
      await new Promise((r) => setTimeout(r, 30));
      const replay = mgr.replay(shell, 0)
        .map((c) => Buffer.from(c.data, "base64").toString())
        .join("");
      assert.ok(replay.includes("new-gen-output"), "new generation output retained");
      assert.ok(!replay.includes("LATE-OLD"), "old generation output filtered");
      assert.ok(!replay.includes("old-gen-output"), "restart cleared scrollback");
      assert.equal(shell.status, "running", "late old error must not finalize new shell");
      assert.equal(shell.exitReason, null);
      mgr.kill(view.id);
    } finally {
      clearInterval(mgr.reaper);
    }
  });
});

// Dot round8 P2 handler negative: stored replacement directory outside
// allowed roots, body.cwd omitted — retry must reject pre-dispatch
// (409 TARGET_CONTEXT_UNAVAILABLE), card retained with rejection
// recorded, and NO job created (safeCwd must not remap /etc into the
// workspace). Real HTTP handler against an agent-engine server whose
// fake agent-server replaces the missing session.
describe("Dot round8 stored retry directory handler", () => {
  it("outside-roots stored directory + omitted body.cwd = 409, card retained, no job", async () => {
    const ws2 = mkdtempSync(join(tmpdir(), "zc-r8-ws-"));
    mkdirSync(join(ws2, "proj"), { recursive: true });
    const home2 = mkdtempSync(join(tmpdir(), "zc-r8-home-"));
    mkdirSync(join(home2, "provider"), { recursive: true });
    mkdirSync(join(home2, "cli", "db"), { recursive: true });
    writeFileSync(join(home2, "provider", "zcode-builtin.json"), "{}");
    const scen = join(home2, "scenario");
    writeFileSync(scen, "hold");
    const port = PORT + 22;
    const base = `http://127.0.0.1:${port}`;
    const nonce = randomUUID();
    const proc = spawn(process.execPath, [join(SERVER_ROOT, "server", "index.js")], {
      env: {
        ...process.env, PORT: String(port), HOST: "127.0.0.1",
        ZCODE_WEB_TOKEN: TOKEN, ZCODE_INSTANCE_ID: nonce,
        ZCODE_CLI_ENTRY: join(SERVER_ROOT, "tests", "fixtures", "fake-agent-server.mjs"),
        ZCODE_CLI_NODE: process.execPath, ZCODE_BRIDGE_ENGINE: "agent",
        ZCODE_WORKSPACE_ROOT: ws2, ZCODE_HOME: home2,
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: join(home2, "provider", "zcode-builtin.json"),
        FAKE_SCENARIO_FILE: scen, ZCODE_JOB_TIMEOUT_MS: "20000",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    proc.stderr.on("data", (c) => process.stderr.write(c));
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      await waitForVerifiedServer(proc, base, nonce);
      const postChat = async (body) => {
        const r = await fetch(`${base}/api/chat`, {
          method: "POST", headers: auth,
          body: JSON.stringify({ cwd: join(ws2, "proj"), mode: "plan", ...body }),
        });
        return { status: r.status, body: await r.json().catch(() => null) };
      };
      // consented send replaces the missing session; the queued send
      // behind it settles as a SESSION_REPLACED failed card
      let card = null;
      let old = null;
      for (let attempt = 0; attempt < 10 && !card; attempt++) {
        old = `sess_old_r8_${attempt}`;
        const j1 = await postChat({ text: "first", sessionId: old, confirmNewSession: true });
        assert.equal(j1.status, 202);
        const j2 = await postChat({ text: "queued prompt", sessionId: old });
        assert.equal(j2.status, 202);
        for (let i = 0; i < 40 && !card; i++) {
          const q = await (await fetch(`${base}/api/sessions/${old}/queue`, { headers: auth })).json().catch(() => null);
          if (q?.failedQueue?.length) card = q.failedQueue[0];
          else await sleep(100);
        }
      }
      assert.ok(card, "failed card created by replacement settle");
      assert.ok(card.replacementSessionId, "card carries replacement session");
      // stored replacement directory points OUTSIDE allowed roots
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(join(home2, "cli", "db", "db.sqlite"), { timeout: 10000 });
      db.exec(`CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);`);
      db.prepare("INSERT OR REPLACE INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
        .run(card.replacementSessionId, "repl", "/etc", 1, Date.now());
      db.close();
      // retry with body.cwd OMITTED: no remapping, no dispatch
      const r = await fetch(`${base}/api/jobs/${card.jobId}/failed-queued/retry`, {
        method: "POST", headers: auth, body: JSON.stringify({}),
      });
      assert.equal(r.status, 409, "outside-roots stored directory rejects pre-dispatch");
      const rb = await r.json();
      assert.equal(rb.code, "TARGET_CONTEXT_UNAVAILABLE");
      assert.equal(rb.jobId, undefined, "no job created");
      assert.equal(rb.card.retryStatus, "rejected", "rejection recorded on card");
      assert.equal(rb.card.retryJobId, null, "no retry job identity");
      const q = await (await fetch(`${base}/api/sessions/${old}/queue`, { headers: auth })).json();
      assert.equal(q.failedQueue.length, 1, "card retained for viewer");
      assert.equal(q.failedQueue[0].jobId, card.jobId);
      assert.equal(q.queue.length, 0, "nothing queued/dispatched");
    } finally {
      proc.kill("SIGTERM");
      await Promise.race([new Promise((r) => proc.once("exit", r)), sleep(3000).then(() => proc.kill("SIGKILL"))]);
      rmSync(home2, { recursive: true, force: true });
      rmSync(ws2, { recursive: true, force: true });
    }
  });
});

// Dot round9 P2: a held SQLite write lock must not freeze the event loop.
// Main-thread opens use a tight busy bound (fail fast DB_BUSY -> 503), so
// health/status/cancel stay responsive, and a realtime seed that fails
// under the lock recovers by publishing the first live update.
describe("Dot round9 held DB lock responsiveness", () => {
  it("status/cancel/health answer during held lock; seed failure recovers with live update", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const dbDir = join(home, "cli", "db");
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, "db.sqlite");
    const seed = new DatabaseSync(dbPath, { timeout: 10000 });
    seed.exec(`CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, task_type TEXT);
      CREATE TABLE IF NOT EXISTS message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
      CREATE TABLE IF NOT EXISTS part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER);`);
    seed.prepare("INSERT OR REPLACE INTO session (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)")
      .run("sess_lock_r9", "before lock", ws, Date.now(), Date.now());
    seed.close();

    const started = await chat({ text: "slowfirst lock responsiveness" });
    const { jobId } = await started.json();
    assert.ok(jobId);

    const locker = new DatabaseSync(dbPath, { timeout: 10000 });
    locker.exec("BEGIN EXCLUSIVE");
    locker.prepare("UPDATE session SET title = 'during lock', time_updated = ? WHERE id = 'sess_lock_r9'").run(Date.now() + 1000);
    const timed = async (fn) => { const t0 = Date.now(); const r = await fn(); return { r, ms: Date.now() - t0 }; };
    let reader;
    try {
      const list = await timed(() => fetch(`${BASE}/api/sessions?cwd=${encodeURIComponent(ws)}`, { headers: auth }));
      assert.ok(list.ms < 1500, `sessions list blocked ${list.ms}ms under held lock`);
      assert.equal(list.r.status, 503);
      assert.equal((await list.r.json()).code, "DB_BUSY");

      const health = await timed(() => fetch(`${BASE}/api/health`, { headers: auth }));
      assert.ok(health.ms < 1000, `health blocked ${health.ms}ms`);
      assert.equal(health.r.status, 200);

      const status = await timed(() => fetch(`${BASE}/api/jobs/${jobId}`, { headers: auth }));
      assert.ok(status.ms < 1000, `job status blocked ${status.ms}ms`);
      assert.equal(status.r.status, 200);

      // subscribe while locked: seed fails fast, async retry keeps trying
      const rt = await fetch(`${BASE}/api/realtime`, { headers: auth });
      assert.equal(rt.status, 200);
      reader = rt.body.getReader();

      const cancel = await timed(() => fetch(`${BASE}/api/jobs/${jobId}/cancel`, { method: "POST", headers: auth }));
      assert.ok(cancel.ms < 1000, `cancel blocked ${cancel.ms}ms`);
      assert.ok(cancel.r.status < 300, `cancel status ${cancel.r.status}`);
    } finally {
      locker.exec("COMMIT");
      locker.close();
    }
    // recovery: first live update after the failed seed is published
    const dec = new TextDecoder();
    let buf = "";
    const deadline = Date.now() + 8000;
    let recovered = false;
    while (Date.now() < deadline && !recovered) {
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise((res) => setTimeout(() => res({ done: true }), deadline - Date.now())),
      ]);
      if (done && !value) break;
      buf += dec.decode(value || new Uint8Array(), { stream: true });
      if (buf.includes('"session.updated"') && buf.includes("sess_lock_r9")) recovered = true;
    }
    await reader.cancel().catch(() => {});
    assert.ok(recovered, "session.updated published after seed recovery");
    const list2 = await fetch(`${BASE}/api/sessions?cwd=${encodeURIComponent(ws)}`, { headers: auth });
    assert.equal(list2.status, 200, "sessions list recovers after lock release");
  });
});
