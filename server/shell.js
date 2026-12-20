// ZWUI-105 (#63): per-project interactive shell — the user's own shell in
// the browser, like the desktop app. This is deliberately DISTINCT from
// the read-only agent terminal (evidence of commands Zcode ran): a project
// shell is a real PTY the user types into, running as the server user.
//
// Transport mirrors the rest of the server: JSON POSTs for create/input/
// resize/restart/kill (bearer auth) + SSE output with single-use tickets
// and scrollback replay, so refresh / chat switch reattaches to the same
// live shell. PTY allocation is delegated to pty-helper.py (python3 stdlib
// pty) — the server stays zero-dependency, no node-pty native build.
//
// Safety: cwd is confined by the caller's safeCwd() to allowed roots;
// the web token and secret-shaped env vars are scrubbed from the shell
// environment; start/stop/kill/idle are audit-logged (never input text);
// idle shells are reaped; counts are capped per project and globally.

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const HELPER = fileURLToPath(new URL("./pty-helper.py", import.meta.url));
const SCROLLBACK_BYTES = 512 * 1024;
const MAX_PER_PROJECT = Number(process.env.ZCODE_SHELL_MAX_PER_PROJECT || 8);
const MAX_TOTAL = Number(process.env.ZCODE_SHELL_MAX_TOTAL || 32);
export const SHELL_IDLE_MS = Number(process.env.ZCODE_SHELL_IDLE_MS || 30 * 60_000);

let pythonCache = null;
export function shellCapability() {
  if (pythonCache === null) {
    try {
      const r = spawnSync("python3", ["-c", "import pty,termios"], { timeout: 5000 });
      pythonCache = r.status === 0;
    } catch {
      pythonCache = false;
    }
  }
  return { available: pythonCache, idleMs: SHELL_IDLE_MS, maxPerProject: MAX_PER_PROJECT };
}

function pickShell() {
  const candidates = [process.env.ZCODE_SHELL, process.env.SHELL, "/bin/bash", "/bin/sh"].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  return "/bin/sh";
}

// The shell must never inherit credentials: drop the web token and any
// secret-shaped variable, keep the ordinary login-ish environment.
const SECRET_ENV = /(TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL)/i;
function shellEnv(cwd) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k === "ZCODE_WEB_TOKEN" || SECRET_ENV.test(k)) continue;
    env[k] = v;
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.PWD = cwd;
  env.ZCODE_WEB_SHELL = "1"; // lets rc files / prompts know this is the web shell
  return env;
}

const clampCols = (n) => Math.max(2, Math.min(500, Math.floor(Number(n) || 80)));
const clampRows = (n) => Math.max(2, Math.min(300, Math.floor(Number(n) || 24)));

export class ShellManager {
  constructor({ auditDir, spawnImpl } = {}) {
    this.shells = new Map(); // id -> shell record
    this.auditDir = auditDir || null;
    // injectable for the spawn-failure regression test (mocked spawn)
    this.spawnImpl = spawnImpl || spawn;
    this.reaper = setInterval(() => this.reapIdle(), 30_000);
    this.reaper.unref();
  }

  audit(event, shell, extra = {}) {
    const row = { at: new Date().toISOString(), event, id: shell.id, cwd: shell.cwd, pid: shell.pid, ...extra };
    console.log(`[shell] ${event} ${shell.id.slice(0, 8)} cwd=${shell.cwd} pid=${shell.pid ?? "-"}`);
    if (this.auditDir) {
      try {
        mkdirSync(this.auditDir, { recursive: true });
        appendFileSync(join(this.auditDir, "shell-audit.log"), JSON.stringify(row) + "\n");
      } catch { /* audit failure must not break the shell */ }
    }
  }

  list(cwd) {
    return [...this.shells.values()]
      .filter((s) => !cwd || s.cwd === cwd)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((s) => this.view(s));
  }

  view(s) {
    return {
      id: s.id, cwd: s.cwd, title: s.title, shell: basename(s.shellPath),
      status: s.status, pid: s.pid, cols: s.cols, rows: s.rows,
      createdAt: s.createdAt, lastActivityAt: s.lastActivityAt,
      exitCode: s.exitCode, exitReason: s.exitReason,
    };
  }

  get(id) {
    return this.shells.get(id) || null;
  }

  create(cwd, { cols, rows } = {}) {
    if (!shellCapability().available) {
      throw Object.assign(new Error("project shell unavailable: python3 with pty module not found on server"), { status: 503 });
    }
    const inProject = [...this.shells.values()].filter((s) => s.cwd === cwd && s.status === "running").length;
    if (inProject >= MAX_PER_PROJECT) {
      throw Object.assign(new Error(`too many shells in this project (max ${MAX_PER_PROJECT}) — close one first`), { status: 409 });
    }
    if ([...this.shells.values()].filter((s) => s.status === "running").length >= MAX_TOTAL) {
      throw Object.assign(new Error(`too many shells on this server (max ${MAX_TOTAL})`), { status: 409 });
    }
    const shell = {
      id: randomUUID(), cwd, title: basename(cwd) || cwd,
      shellPath: pickShell(), status: "running", pid: null,
      cols: clampCols(cols), rows: clampRows(rows),
      createdAt: Date.now(), lastActivityAt: Date.now(),
      exitCode: null, exitReason: null,
      chunks: [], chunkBytes: 0, seq: 0, subscribers: new Set(), proc: null,
    };
    this.shells.set(shell.id, shell);
    this.spawn(shell);
    this.audit("start", shell);
    return this.view(shell);
  }

  spawn(shell) {
    const proc = this.spawnImpl("python3", [HELPER, shell.cwd, shell.shellPath, String(shell.cols), String(shell.rows)], {
      cwd: shell.cwd,
      env: shellEnv(shell.cwd),
      stdio: ["pipe", "pipe", "pipe", "pipe"], // fd3 = resize/kill control
    });
    shell.proc = proc;
    shell.pid = proc.pid ?? null;
    shell.status = "running";
    shell.exitCode = null;
    shell.exitReason = null;
    // Dot round3 P3: EVERY callback is generation-bound, not just terminal
    // finalization — buffered output or a late error from an old helper
    // must not enter the restarted terminal's (cleared) scrollback.
    proc.stdout.on("data", (buf) => this.onOutput(shell, buf, proc));
    proc.stderr.on("data", (buf) => this.onOutput(shell, buf, proc));
    // A spawn failure may emit "error" WITHOUT a following "exit" (Dot
    // round2 P2): finalize the active spawn exactly once on whichever
    // terminal signal arrives first, so a dead shell never stays listed
    // as running or keeps occupying capacity.
    proc.on("error", (err) => {
      if (shell.proc !== proc) return; // old generation: drop entirely
      this.onOutput(shell, Buffer.from(`\r\n[zcode-web shell failed to start: ${err.message}]\r\n`), proc);
      this.finalizeSpawn(shell, proc, null, `spawn failed: ${err.message}`);
    });
    proc.on("exit", (code, signal) => {
      this.finalizeSpawn(shell, proc, code, signal ? `signal ${signal}` : "exited");
    });
  }

  /** Terminal transition for one spawn generation, exactly once: a
   *  restart/kill that already replaced shell.proc, or an error+exit
   *  pair from the same proc, must not double-publish or double-audit. */
  finalizeSpawn(shell, proc, exitCode, reason) {
    if (shell.proc !== proc || shell.finalizedProc === proc) return false;
    shell.finalizedProc = proc;
    shell.status = "exited";
    shell.exitCode = exitCode;
    shell.exitReason = shell.exitReason || reason;
    shell.pid = null;
    this.publish(shell, { kind: "exit", exitCode, reason: shell.exitReason });
    this.audit("exit", shell, { exitCode, reason: shell.exitReason });
    return true;
  }

  onOutput(shell, buf, proc) {
    // generation filter (Dot round3 P3): output from a replaced proc is
    // stale by definition — drop it before it touches scrollback/activity
    if (proc && shell.proc !== proc) return;
    shell.lastActivityAt = Date.now();
    const chunk = { seq: ++shell.seq, data: Buffer.from(buf) };
    shell.chunks.push(chunk);
    shell.chunkBytes += chunk.data.length;
    while (shell.chunkBytes > SCROLLBACK_BYTES && shell.chunks.length > 1) {
      shell.chunkBytes -= shell.chunks.shift().data.length;
    }
    this.publish(shell, { kind: "output", seq: chunk.seq, data: chunk.data.toString("base64") });
  }

  publish(shell, event) {
    for (const sub of shell.subscribers) {
      try { sub(event); } catch { /* dead subscriber must not break the shell */ }
    }
  }

  /** Scrollback chunks after `afterSeq` (0 = everything retained). */
  replay(shell, afterSeq = 0) {
    return shell.chunks
      .filter((c) => c.seq > afterSeq)
      .map((c) => ({ kind: "output", seq: c.seq, data: c.data.toString("base64") }));
  }

  input(id, data) {
    const shell = this.get(id);
    if (!shell) return null;
    if (shell.status !== "running" || !shell.proc) {
      throw Object.assign(new Error("shell is not running — restart it first"), { status: 409 });
    }
    const text = String(data ?? "");
    if (text.length > 64 * 1024) throw Object.assign(new Error("input too large"), { status: 413 });
    shell.lastActivityAt = Date.now();
    shell.proc.stdin.write(text);
    return this.view(shell);
  }

  resize(id, cols, rows) {
    const shell = this.get(id);
    if (!shell) return null;
    shell.cols = clampCols(cols);
    shell.rows = clampRows(rows);
    shell.lastActivityAt = Date.now();
    if (shell.status === "running" && shell.proc) {
      shell.proc.stdio[3].write(JSON.stringify({ resize: [shell.cols, shell.rows] }) + "\n");
    }
    return this.view(shell);
  }

  restart(id) {
    const shell = this.get(id);
    if (!shell) return null;
    this.stopProc(shell, "restart");
    shell.chunks = [];
    shell.chunkBytes = 0;
    shell.lastActivityAt = Date.now();
    this.spawn(shell);
    this.audit("restart", shell);
    this.publish(shell, { kind: "restarted", pid: shell.pid });
    return this.view(shell);
  }

  stopProc(shell, reason) {
    const proc = shell.proc;
    if (!proc) return;
    shell.exitReason = reason;
    shell.proc = null; // exit handler of the old proc becomes a no-op
    try { proc.stdio[3].write(JSON.stringify({ kill: 15 }) + "\n"); } catch {}
    try { proc.stdin.end(); } catch {}
    const killer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, 3000);
    killer.unref();
    proc.on("exit", () => clearTimeout(killer));
  }

  kill(id, reason = "killed") {
    const shell = this.get(id);
    if (!shell) return null;
    this.stopProc(shell, reason);
    this.shells.delete(id);
    this.audit("stop", shell, { reason });
    return { id, killed: true };
  }

  reapIdle() {
    if (!SHELL_IDLE_MS) return;
    const now = Date.now();
    for (const shell of [...this.shells.values()]) {
      if (shell.status === "running" && now - shell.lastActivityAt > SHELL_IDLE_MS) {
        this.audit("idle-timeout", shell, { idleMs: now - shell.lastActivityAt });
        this.kill(shell.id, "idle-timeout");
      } else if (shell.status === "exited" && now - shell.lastActivityAt > SHELL_IDLE_MS) {
        this.shells.delete(shell.id); // exited tab forgotten after idle window
      }
    }
  }
}
