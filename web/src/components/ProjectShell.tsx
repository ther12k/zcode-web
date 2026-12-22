// ZWUI-105 (#63): per-project interactive shell, like the desktop app.
//
// This is the USER's shell — a real PTY on the server, cwd confined to the
// project directory, running as the server user. It is deliberately
// distinct from the read-only Agent terminal drawer (evidence of commands
// Zcode ran): different label, different badge, and this one takes input.
//
// Shells live server-side per project: refresh, chat switch, or closing
// this drawer reattaches to the same live shell with scrollback replay.
// Output = SSE (single-use ticket, seq cursor); input/resize = POSTs.

import { useCallback, useEffect, useRef, useState } from "react";
import { ClipboardPaste, Copy, Plus, RotateCcw, SquareTerminal, X } from "lucide-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { IconButton } from "../ui";
import {
  SHELL_HEIGHT_STORAGE_KEY,
  clampShellHeight,
  mergeCreatedShell,
  shellHeightFromDrag,
  shouldApplyShellResult,
  storedShellHeight,
} from "../lib/shellDrawer";
import type { ApiClient, ProjectShellInfo, ShellCapability } from "../api/client";

const MOBILE_KEYS: { label: string; data: string; title: string }[] = [
  { label: "Esc", data: "\x1b", title: "Escape" },
  { label: "Tab", data: "\t", title: "Tab / completion" },
  { label: "^C", data: "\x03", title: "Ctrl-C (interrupt)" },
  { label: "^D", data: "\x04", title: "Ctrl-D (EOF)" },
  { label: "↑", data: "\x1b[A", title: "Previous command" },
  { label: "↓", data: "\x1b[B", title: "Next command" },
  { label: "←", data: "\x1b[D", title: "Cursor left" },
  { label: "→", data: "\x1b[C", title: "Cursor right" },
  { label: "|", data: "|", title: "Pipe" },
  { label: "~", data: "~", title: "Home" },
  { label: "/", data: "/", title: "Slash" },
  { label: "-", data: "-", title: "Dash" },
];

function decodeChunk(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // plain-HTTP fallback (ZWUI-103 clipboard discipline)
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

function ShellTerminal({ client, shell, onExit, registerTerm }: {
  client: ApiClient;
  shell: ProjectShellInfo;
  onExit: (id: string, exitCode: number | null) => void;
  registerTerm: (term: Terminal | null) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    const term = new Terminal({
      cursorBlink: true,
      scrollback: 5000,
      fontSize: 12.5,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      theme: { background: "#17171a", foreground: "#d6d9d5", cursor: "#a9c38e", selectionBackground: "#3f4c39" },
      allowProposedApi: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    if (term.textarea) term.textarea.setAttribute("aria-label", "Shell terminal input");
    registerTerm(term);

    // input: coalesce keystrokes, POST in order (chain preserves sequence)
    let inputBuf = "";
    let inputTimer: number | null = null;
    let inputChain: Promise<unknown> = Promise.resolve();
    const flushInput = () => {
      inputTimer = null;
      if (!inputBuf) return;
      const data = inputBuf;
      inputBuf = "";
      inputChain = inputChain.then(() => client.shellInput(shell.id, data)).catch(() => {});
    };
    const queueInput = (data: string) => {
      inputBuf += data;
      if (inputTimer === null) inputTimer = window.setTimeout(flushInput, 20);
    };
    const onData = term.onData(queueInput);
    term.attachCustomKeyEventHandler((e) => {
      if (e.type === "keydown" && e.ctrlKey && e.shiftKey && e.code === "KeyC") {
        const sel = term.getSelection();
        if (sel) void copyText(sel);
        return false;
      }
      return true; // Ctrl+Shift+V paste is native textarea paste -> onData
    });

    // resize: fit to the drawer, tell the PTY (SIGWINCH server-side)
    let resizeTimer: number | null = null;
    let lastCols = 0;
    let lastRows = 0;
    const applyFit = () => {
      try { fit.fit(); } catch { return; }
      if (term.cols === lastCols && term.rows === lastRows) return;
      lastCols = term.cols;
      lastRows = term.rows;
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        void client.shellResize(shell.id, lastCols, lastRows).catch(() => {});
      }, 120);
    };
    applyFit();
    const ro = new ResizeObserver(applyFit);
    ro.observe(host);
    term.focus();

    // output: SSE with single-use ticket; reconnect resumes from seq cursor
    let lastSeq = 0;
    let source: EventSource | null = null;
    let reconnectTimer: number | null = null;
    let backoff = 500;
    const connect = async () => {
      if (disposed) return;
      let ticket: string;
      try {
        ticket = await client.shellTicket(shell.id);
      } catch {
        reconnectTimer = window.setTimeout(connect, Math.min(backoff *= 2, 10_000));
        return;
      }
      if (disposed) return;
      source = new EventSource(`/api/shells/${shell.id}/stream?ticket=${encodeURIComponent(ticket)}&lastSeq=${lastSeq}`);
      source.onmessage = (msg) => {
        let ev: { kind: string; seq?: number; data?: string; exitCode?: number | null };
        try { ev = JSON.parse(msg.data); } catch { return; }
        if (ev.kind === "output" && ev.data) {
          if (ev.seq && ev.seq <= lastSeq) return; // replay dedupe
          if (ev.seq) lastSeq = ev.seq;
          term.write(decodeChunk(ev.data));
          backoff = 500;
        } else if (ev.kind === "exit") {
          term.write(`\r\n\x1b[2m[shell exited${ev.exitCode != null ? ` (${ev.exitCode})` : ""} — Restart to run again]\x1b[0m\r\n`);
          onExit(shell.id, ev.exitCode ?? null);
          source?.close();
        } else if (ev.kind === "ticket-expired") {
          source?.close();
          reconnectTimer = window.setTimeout(connect, 100);
        }
      };
      source.onerror = () => {
        source?.close();
        if (!disposed) reconnectTimer = window.setTimeout(connect, Math.min(backoff *= 2, 10_000));
      };
    };
    void connect();

    return () => {
      disposed = true;
      if (inputTimer !== null) window.clearTimeout(inputTimer);
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      source?.close();
      ro.disconnect();
      onData.dispose();
      registerTerm(null);
      term.dispose();
    };
    // shell.id is the identity; a restart remounts via key from the parent
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shell.id]);

  return <div className="project-shell-term" ref={hostRef} aria-label="Shell terminal" />;
}

export function ProjectShellDrawer({ open, cwd, client, onClose, onNotify }: {
  open: boolean;
  cwd: string;
  client: ApiClient;
  onClose: () => void;
  onNotify: (text: string, type?: "success" | "error") => void;
}) {
  const [shells, setShells] = useState<ProjectShellInfo[]>([]);
  // which project `shells`/`error`/`confirm` belong to; a cwd switch must
  // never render or act on the previous project's shells (stale-state guard)
  const [shellsCwd, setShellsCwd] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [capability, setCapability] = useState<ShellCapability | null>(null);
  const [error, setError] = useState<string | null>(null);
  // error ownership is scoped independently: a failed load for project B
  // must never relabel project A's retained shells as B's
  const [errorCwd, setErrorCwd] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ kind: "close" | "restart"; id: string } | null>(null);
  const [restartNonce, setRestartNonce] = useState(0);
  const [height, setHeight] = useState<number>(() => {
    try { return storedShellHeight(localStorage.getItem(SHELL_HEIGHT_STORAGE_KEY), window.innerHeight); } catch { return clampShellHeight(300, window.innerHeight); }
  });
  const termRef = useRef<Terminal | null>(null);
  const autoCreatedFor = useRef<string | null>(null);
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  const loadGeneration = useRef(0);
  const shellsCwdRef = useRef<string | null>(null);
  const ownShells = (forCwd: string) => { shellsCwdRef.current = forCwd; setShellsCwd(forCwd); };

  const refresh = useCallback(async (forCwd: string, generation: number) => {
    const r = await client.shells(forCwd);
    if (shouldApplyShellResult(forCwd, cwdRef.current, generation, loadGeneration.current)) {
      setShells(r.shells);
      ownShells(forCwd);
      setCapability(r.capability);
    }
    return r;
  }, [client]);

  useEffect(() => {
    if (!open) return;
    const generation = ++loadGeneration.current;
    const forCwd = cwd;
    setError(null);
    setConfirm(null);
    void (async () => {
      try {
        const r = await refresh(forCwd, generation);
        if (!shouldApplyShellResult(forCwd, cwdRef.current, generation, loadGeneration.current)) return;
        if (r.shells.length) {
          setActiveId((cur) => (cur && r.shells.some((s) => s.id === cur) ? cur : r.shells[0].id));
        } else if (r.capability.available && autoCreatedFor.current !== forCwd) {
          // opening the drawer on a project with no shell starts one,
          // like the desktop terminal; killing the last tab does not loop
          autoCreatedFor.current = forCwd;
          const created = await client.createShell(forCwd);
          if (!shouldApplyShellResult(forCwd, cwdRef.current, generation, loadGeneration.current)) return;
          setShells((cur) => mergeCreatedShell(cur, shellsCwdRef.current, forCwd, created.shell));
          ownShells(forCwd);
          setActiveId(created.shell.id);
        }
      } catch (e) {
        if (shouldApplyShellResult(forCwd, cwdRef.current, generation, loadGeneration.current)) {
          setErrorCwd(forCwd);
          setError(e instanceof Error ? e.message : "shell unavailable");
        }
      }
    })();
    return () => { loadGeneration.current++; };
  }, [open, cwd, client, refresh]);

  if (!open) return null;
  const currentProject = shellsCwd === cwd;
  const visibleShells = currentProject ? shells : [];
  const active = visibleShells.find((s) => s.id === activeId) || visibleShells[0] || null;

  const newShell = async () => {
    const forCwd = cwd;
    const generation = loadGeneration.current;
    try {
      const created = await client.createShell(forCwd);
      if (!shouldApplyShellResult(forCwd, cwdRef.current, generation, loadGeneration.current)) return;
      setShells((cur) => mergeCreatedShell(cur, shellsCwdRef.current, forCwd, created.shell));
      ownShells(forCwd);
      setActiveId(created.shell.id);
      setError(null);
    } catch (e) {
      onNotify(e instanceof Error ? e.message : "could not start shell", "error");
    }
  };

  const closeShell = async (id: string) => {
    const forCwd = cwd;
    const generation = loadGeneration.current;
    setConfirm(null);
    try {
      await client.killShell(id);
      if (!shouldApplyShellResult(forCwd, cwdRef.current, generation, loadGeneration.current)) return;
      setShells((cur) => {
        const next = cur.filter((s) => s.id !== id);
        if (activeId === id) setActiveId(next[0]?.id ?? null);
        return next;
      });
    } catch (e) {
      onNotify(e instanceof Error ? e.message : "could not close shell", "error");
    }
  };

  const restartShell = async (id: string) => {
    const forCwd = cwd;
    const generation = loadGeneration.current;
    setConfirm(null);
    try {
      const r = await client.restartShell(id);
      if (!shouldApplyShellResult(forCwd, cwdRef.current, generation, loadGeneration.current)) return;
      setShells((cur) => cur.map((s) => (s.id === id ? r.shell : s)));
      setActiveId(id);
      setRestartNonce((n) => n + 1); // remount terminal: fresh scrollback
    } catch (e) {
      onNotify(e instanceof Error ? e.message : "could not restart shell", "error");
    }
  };

  const sendKey = (data: string) => {
    if (!active) return;
    void client.shellInput(active.id, data).catch(() => {});
    termRef.current?.focus();
  };

  const startHeightDrag = (e: React.PointerEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = height;
    // track the live height locally: persisting the `height` closure on
    // pointerup saved the pre-drag value, so resize never stuck
    let current = startH;
    const move = (ev: PointerEvent) => {
      current = shellHeightFromDrag(startY, startH, ev.clientY, window.innerHeight);
      setHeight(current);
    };
    const finish = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      try { localStorage.setItem(SHELL_HEIGHT_STORAGE_KEY, String(current)); } catch {}
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };

  return (
    <section className="project-shell" aria-label="Project shell" style={{ height }}>
      <div className="project-shell-resizer" role="separator" aria-orientation="horizontal" aria-label="Resize shell drawer"
        onPointerDown={startHeightDrag} />
      <header>
        <SquareTerminal size={13} />
        <span>Project shell</span>
        <span className="terminal-badge shell-badge">your shell</span>
        <span className="project-shell-cwd" title={cwd}>{cwd}</span>
        <span className="terminal-spacer" />
        {active && (
          <>
            <IconButton label="Copy selection" onClick={() => {
              const sel = termRef.current?.getSelection() || "";
              if (!sel) { onNotify("Select terminal text first, then Copy"); return; }
              void copyText(sel).then((ok) => onNotify(ok ? "Copied" : "Copy failed", ok ? "success" : "error"));
            }}><Copy size={12} /></IconButton>
            <IconButton label="Paste into shell" onClick={() => {
              void navigator.clipboard?.readText()
                .then((text) => { if (text) termRef.current?.paste(text); termRef.current?.focus(); })
                .catch(() => onNotify("Paste needs clipboard permission — use Ctrl+Shift+V", "error"));
            }}><ClipboardPaste size={12} /></IconButton>
            <IconButton label="Restart shell" onClick={() => setConfirm({ kind: "restart", id: active.id })}><RotateCcw size={12} /></IconButton>
          </>
        )}
        <IconButton label="New shell tab" onClick={() => void newShell()}><Plus size={13} /></IconButton>
        <IconButton label="Hide shell drawer (shell keeps running)" onClick={onClose}><X size={13} /></IconButton>
      </header>

      {visibleShells.length > 0 && (
        <div className="project-shell-tabs" role="tablist" aria-label="Shell tabs">
          {visibleShells.map((s, i) => (
            <span key={s.id} className={`project-shell-tab ${active?.id === s.id ? "active" : ""}`}>
              <button role="tab" aria-selected={active?.id === s.id} onClick={() => setActiveId(s.id)}
                title={`${s.shell} · ${s.cwd} · ${s.status}${s.pid ? ` · pid ${s.pid}` : ""}`}>
                <i className={`shell-dot ${s.status}`} />
                {s.title} {visibleShells.length > 1 ? i + 1 : ""} · {s.shell}
                {s.status === "exited" && <small>exited</small>}
              </button>
              <button className="project-shell-tab-close" aria-label={`Close shell tab ${i + 1}`}
                onClick={() => setConfirm({ kind: "close", id: s.id })}><X size={11} /></button>
            </span>
          ))}
        </div>
      )}

      {currentProject && confirm && (
        <div className="project-shell-confirm" role="alertdialog" aria-label={confirm.kind === "close" ? "Close shell?" : "Restart shell?"}>
          <span>{confirm.kind === "close"
            ? "Close this shell? Running processes in it will be killed."
            : "Restart this shell? Running processes in it will be killed."}</span>
          <button className="small-button" onClick={() => setConfirm(null)}>Cancel</button>
          <button className="small-button shell-confirm-danger"
            onClick={() => void (confirm.kind === "close" ? closeShell(confirm.id) : restartShell(confirm.id))}>
            {confirm.kind === "close" ? "Close shell" : "Restart shell"}
          </button>
        </div>
      )}

      {errorCwd === cwd && error && <p className="project-shell-error" role="alert">{error}</p>}
      {capability && !capability.available && (
        <p className="project-shell-error" role="alert">
          Project shell unavailable on this server (needs python3 with the pty module). Agent terminal evidence still works.
        </p>
      )}
      {currentProject && !active && !(errorCwd === cwd && error) && capability?.available && (
        <div className="project-shell-empty">
          <p>No shell in this project yet. It runs as you, in <code>{cwd}</code> — separate from agent commands.</p>
          <button className="small-button" onClick={() => void newShell()}>New shell</button>
        </div>
      )}
      {active && (
        <ShellTerminal
          key={`${active.id}:${restartNonce}`}
          client={client}
          shell={active}
          registerTerm={(t) => { termRef.current = t; }}
          onExit={(id, exitCode) => setShells((cur) => cur.map((s) => (s.id === id ? { ...s, status: "exited", exitCode, pid: null } : s)))}
        />
      )}
      {active && (
        <div className="project-shell-keys" aria-label="Shell keys">
          {MOBILE_KEYS.map((k) => (
            <button key={k.label} title={k.title} aria-label={k.title}
              onPointerDown={(e) => { e.preventDefault(); sendKey(k.data); }}>{k.label}</button>
          ))}
        </div>
      )}
    </section>
  );
}
