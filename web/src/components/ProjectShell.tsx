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

// Confirmed creations bridge failed lists and cwd-keyed drawer remounts.
// Scope them to the API client and project, and let an authoritative list
// retire them rather than treating them as a permanent source of tabs.
type RetainedCreation = { shell: ProjectShellInfo; seq: number };
let creationSeq = 0;
const retainedByClient = new WeakMap<ApiClient, Map<string, RetainedCreation[]>>();
const staleCreationListeners = new Set<(client: ApiClient, cwd: string) => void>();

function retainedCreations(client: ApiClient) {
  let projects = retainedByClient.get(client);
  if (!projects) retainedByClient.set(client, projects = new Map());
  return projects;
}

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
  // shell list + ownership transition atomically in one snapshot: a cwd
  // switch must never render or act on the previous project's shells
  const [snapshot, setSnapshot] = useState<{ cwd: string; shells: ProjectShellInfo[] } | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const snapshotRef = useRef<{ cwd: string; shells: ProjectShellInfo[] } | null>(null);
  const [capability, setCapability] = useState<ShellCapability | null>(null);
  const [error, setError] = useState<string | null>(null);
  // error ownership scoped independently: a failed load for project B must
  // never relabel project A's retained shells as B's
  const [errorCwd, setErrorCwd] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ kind: "close" | "restart"; id: string } | null>(null);
  const [restartNonce, setRestartNonce] = useState(0);
  const [height, setHeight] = useState<number>(() => {
    try { return storedShellHeight(localStorage.getItem(SHELL_HEIGHT_STORAGE_KEY), window.innerHeight); } catch { return clampShellHeight(300, window.innerHeight); }
  });
  const termRef = useRef<Terminal | null>(null);
  // per-project auto-create attempts: A->B->A must not duplicate A's pending
  // auto-create, and an explicit last-tab close suppresses reopen auto-create
  const autoCreateAttempted = useRef<Set<string>>(new Set());
  // explicit-close intent separate from auto attempts: a failed auto-create
  // must not erase it; pending closes already suppress auto-recreate
  const explicitCloseSuppressed = useRef<Set<string>>(new Set());
  const pendingCloses = useRef<Map<string, number>>(new Map());
  const committedCloses = useRef<Set<string>>(new Set());
  const shellMutationSeq = useRef<Map<string, number>>(new Map());
  const resizeOwner = useRef<number | null>(null);
  const pendingRestartIds = useRef<Set<string>>(new Set());
  const listSeq = useRef(0);
  const listSuccessSeq = useRef(0);
  const killedIds = useRef<Set<string>>(new Set());
  snapshotRef.current = snapshot;
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  const openRef = useRef(false);
  const activeIdRef = useRef<string | null>(null);
  const selectShell = (id: string | null) => { activeIdRef.current = id; setActiveId(id); };
  const loadGeneration = useRef(0);
  // bumped on every successful mutation; a list snapshot requested before
  // a mutation is stale even in the same generation and must be refetched
  const mutationSeq = useRef(0);
  const recordCreation = useCallback((forCwd: string, created: ProjectShellInfo, generation: number) => {
    if (killedIds.current.has(created.id)) return false;
    const projects = retainedCreations(client);
    const known = projects.get(forCwd) ?? [];
    if (!known.some(({ shell }) => shell.id === created.id)) {
      projects.set(forCwd, [...known, { shell: created, seq: ++creationSeq }]);
    }
    if (shouldApplyShellResult(forCwd, cwdRef.current, generation, loadGeneration.current)) return true;
    // The originating drawer may have unmounted. Reconcile from the open
    // drawer for this project, if any, not from the obsolete instance.
    for (const notify of staleCreationListeners) notify(client, forCwd);
    return false;
  }, [client]);
  // Install retained confirmed creations for the project being shown and
  // keep the selection in sync with what is visible: the fallback tab
  // (visibleShells[0]) must also be activeIdRef, or restart of that tab
  // would skip the fresh terminal remount. A valid explicit selection
  // for this project is preserved.
  const applyKnownCreations = useCallback((forCwd: string) => {
    if (cwdRef.current !== forCwd) return;
    const known = retainedCreations(client).get(forCwd)?.filter(({ shell }) => !killedIds.current.has(shell.id));
    if (!known?.length) return;
    const cur = snapshotRef.current;
    // A batched close may have marked an ID killed before React updates
    // snapshotRef. Filter the base too, so merging can't restore that tab.
    let shells = cur?.cwd === forCwd ? cur.shells.filter((sh) => !killedIds.current.has(sh.id)) : [];
    for (const { shell } of known) shells = mergeCreatedShell(shells, forCwd, forCwd, shell);
    setSnapshot({ cwd: forCwd, shells });
    if (!shells.some((sh) => sh.id === activeIdRef.current)) selectShell(shells[0].id);
  }, [client]);

  const refresh = useCallback(async (forCwd: string, generation: number) => {
    const myListSeq = ++listSeq.current;
    try {
      for (;;) {
        const seqAtRequest = mutationSeq.current;
        const creationsAtRequest = creationSeq;
        const r = await client.shells(forCwd);
        if (!shouldApplyShellResult(forCwd, cwdRef.current, generation, loadGeneration.current)) return r;
        if (mutationSeq.current !== seqAtRequest) continue; // superseded snapshot: refetch
        if (myListSeq < listSuccessSeq.current) return { ...r, __staleList: true as const };
        const listed = r.shells.filter((sh) => !killedIds.current.has(sh.id));
        const projects = retainedCreations(client);
        // Trust this list for creations already known when it started. For
        // creations recorded during the request, only retire listed IDs.
        const retained = (projects.get(forCwd) ?? []).filter(({ shell, seq }) =>
          seq > creationsAtRequest && !killedIds.current.has(shell.id) && !listed.some((s) => s.id === shell.id));
        if (retained.length) projects.set(forCwd, retained);
        else projects.delete(forCwd);
        const shells = [...listed, ...retained.map(({ shell }) => shell)];
        setSnapshot({ cwd: forCwd, shells });
        if (!shells.some((sh) => sh.id === activeIdRef.current)) selectShell(shells[0]?.id ?? null);
        setCapability(r.capability);
        listSuccessSeq.current = myListSeq;
        setError(null); // authoritative success clears obsolete list failure
        return { ...r, shells };
      }
    } catch (e) {
      (e as { __listSeq?: number }).__listSeq = myListSeq;
      throw e;
    }
  }, [client]);

  const reconcileStaleMutation = useCallback((forCwd: string, restoreCreations = false) => {
    if (!openRef.current || cwdRef.current !== forCwd) return;
    const generation = loadGeneration.current;
    void refresh(forCwd, generation).catch((e) => {
      // An obsolete failure must not overwrite a newer success or project.
      if (!shouldApplyShellResult(forCwd, cwdRef.current, generation, loadGeneration.current)) return;
      if (((e as { __listSeq?: number }).__listSeq ?? 0) < listSuccessSeq.current) return;
      if (restoreCreations) applyKnownCreations(forCwd);
      setErrorCwd(forCwd);
      setError(e instanceof Error ? e.message : "shell list refresh failed");
    });
  }, [refresh, applyKnownCreations]);

  useEffect(() => {
    if (!open) return;
    openRef.current = true;
    const generation = ++loadGeneration.current;
    const forCwd = cwd;
    setError(null);
    setConfirm(null);
    const onStaleCreation = (fromClient: ApiClient, createdCwd: string) => {
      if (fromClient !== client || createdCwd !== forCwd || cwdRef.current !== forCwd) return;
      applyKnownCreations(forCwd);
      reconcileStaleMutation(forCwd, true);
    };
    staleCreationListeners.add(onStaleCreation);
    void (async () => {
      try {
        const r = await refresh(forCwd, generation);
        if ("__staleList" in r) return;
        if (!shouldApplyShellResult(forCwd, cwdRef.current, generation, loadGeneration.current)) return;
        if (!r.shells.length && r.capability.available && !autoCreateAttempted.current.has(forCwd) && !explicitCloseSuppressed.current.has(forCwd) && !(pendingCloses.current.get(forCwd) ?? 0)) {
          // opening the drawer on a project with no shell starts one,
          // like the desktop terminal; killing the last tab does not loop
          autoCreateAttempted.current.add(forCwd);
          let created;
          try {
            created = await client.createShell(forCwd);
          } catch (e) {
            autoCreateAttempted.current.delete(forCwd); // failure may retry on reopen
            throw e;
          }
          mutationSeq.current++;
          if (!recordCreation(forCwd, created.shell, generation)) return;
          setSnapshot((cur) => ({ cwd: forCwd, shells: mergeCreatedShell(cur?.shells ?? [], cur?.cwd ?? null, forCwd, created.shell) }));
          const cur = snapshotRef.current;
          const validSelection = cur?.cwd === forCwd && cur.shells.some((sh) => sh.id === activeIdRef.current);
          if (!validSelection) selectShell(created.shell.id); // preserve only valid current-project selection
        }
      } catch (e) {
        if (shouldApplyShellResult(forCwd, cwdRef.current, generation, loadGeneration.current)
          && ((e as { __listSeq?: number }).__listSeq ?? Infinity) >= listSuccessSeq.current) {
          applyKnownCreations(forCwd); // confirmed creation survives a failed opening list
          setErrorCwd(forCwd);
          setError(e instanceof Error ? e.message : "shell unavailable");
        }
      }
    })();
    return () => {
      openRef.current = false;
      loadGeneration.current++;
      staleCreationListeners.delete(onStaleCreation);
    };
  }, [open, cwd, client, refresh, recordCreation, applyKnownCreations, reconcileStaleMutation]);

  if (!open) return null;
  const currentProject = snapshot?.cwd === cwd;
  const visibleShells = currentProject ? snapshot.shells : [];
  const active = visibleShells.find((sh) => sh.id === activeId) || visibleShells[0] || null;

  const newShell = async () => {
    const forCwd = cwd;
    const generation = loadGeneration.current;
    try {
      const created = await client.createShell(forCwd);
      mutationSeq.current++;
      if (!recordCreation(forCwd, created.shell, generation)) return;
      setSnapshot((cur) => ({ cwd: forCwd, shells: mergeCreatedShell(cur?.shells ?? [], cur?.cwd ?? null, forCwd, created.shell) }));
      selectShell(created.shell.id);
      setError(null);
    } catch (e) {
      onNotify(e instanceof Error ? e.message : "could not start shell", "error");
    }
  };

  const closeShell = async (id: string) => {
    const forCwd = cwd;
    const generation = loadGeneration.current;
    setConfirm(null);
    // suppress auto-recreate from close start: a reopen list returning []
    // while the kill response is delayed must not spawn a replacement
    explicitCloseSuppressed.current.add(forCwd);
    pendingCloses.current.set(forCwd, (pendingCloses.current.get(forCwd) ?? 0) + 1);
    try {
      await client.killShell(id);
      committedCloses.current.add(forCwd); killedIds.current.add(id);
      const projects = retainedCreations(client);
      const retained = projects.get(forCwd)?.filter(({ shell }) => shell.id !== id);
      if (retained?.length) projects.set(forCwd, retained);
      else projects.delete(forCwd);
      mutationSeq.current++;
      if (!shouldApplyShellResult(forCwd, cwdRef.current, generation, loadGeneration.current)) {
        // confirmed deletion applied immediately, independent of refetch fate
        setSnapshot((cur) => {
          if (cur?.cwd !== forCwd) return cur;
          const shells = cur.shells.filter((sh) => sh.id !== id);
          if (activeIdRef.current === id) selectShell(shells[0]?.id ?? null);
          return { cwd: forCwd, shells };
        });
        reconcileStaleMutation(forCwd);
        return;
      }
      setSnapshot((cur) => {
        if (cur?.cwd !== forCwd) return cur;
        const shells = cur.shells.filter((sh) => sh.id !== id);
        if (activeIdRef.current === id) selectShell(shells[0]?.id ?? null);
        return { cwd: forCwd, shells };
      });
    } catch (e) {
      if ((pendingCloses.current.get(forCwd) ?? 1) <= 1 && !committedCloses.current.has(forCwd)) explicitCloseSuppressed.current.delete(forCwd);
      onNotify(e instanceof Error ? e.message : "could not close shell", "error");
    } finally {
      pendingCloses.current.set(forCwd, Math.max(0, (pendingCloses.current.get(forCwd) ?? 1) - 1));
    }
  };

  const restartShell = async (id: string) => {
    const forCwd = cwd;
    const generation = loadGeneration.current;
    setConfirm(null);
    if (pendingRestartIds.current.has(id)) return; // serialize per shell
    pendingRestartIds.current.add(id);
    const mySeq = ++mutationSeq.current;
    shellMutationSeq.current.set(id, mySeq);
    try {
      const r = await client.restartShell(id);
      mutationSeq.current++; // pre-completion list snapshots are stale
      if (!shouldApplyShellResult(forCwd, cwdRef.current, generation, loadGeneration.current)) {
        // stale restart: refetch metadata AND remount the affected terminal
        // (fresh scrollback/stream) if it is still the selected one
        if (cwdRef.current === forCwd && activeIdRef.current === id) setRestartNonce((n) => n + 1);
        // confirmed metadata applied immediately, independent of refetch fate
        if (shellMutationSeq.current.get(id) === mySeq) {
          setSnapshot((cur) => (cur?.cwd === forCwd
            ? { cwd: forCwd, shells: cur.shells.map((sh) => (sh.id === id ? r.shell : sh)) } : cur));
        }
        reconcileStaleMutation(forCwd);
        return;
      }
      setSnapshot((cur) => (cur?.cwd === forCwd
        ? { cwd: forCwd, shells: cur.shells.map((sh) => (sh.id === id ? r.shell : sh)) }
        : cur));
      if (activeIdRef.current === id) setRestartNonce((n) => n + 1); // preserve newer selection
    } catch (e) {
      onNotify(e instanceof Error ? e.message : "could not restart shell", "error");
    } finally {
      pendingRestartIds.current.delete(id);
    }
  };

  const sendKey = (data: string) => {
    if (!active) return;
    void client.shellInput(active.id, data).catch(() => {});
    termRef.current?.focus();
  };

  const startHeightDrag = (e: React.PointerEvent) => {
    if (resizeOwner.current !== null) return; // one drag owner only
    resizeOwner.current = e.pointerId;
    e.preventDefault();
    const startY = e.clientY;
    const startH = height;
    // track the live height locally: persisting the `height` closure on
    // pointerup saved the pre-drag value, so resize never stuck
    let current = startH;
    const pointerId = e.pointerId;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      current = shellHeightFromDrag(startY, startH, ev.clientY, window.innerHeight);
      setHeight(current);
    };
    const finish = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      resizeOwner.current = null;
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
              <button role="tab" aria-selected={active?.id === s.id} onClick={() => selectShell(s.id)}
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
          onExit={(id, exitCode) => { shellMutationSeq.current.set(id, ++mutationSeq.current); setSnapshot((cur) => (cur ? { cwd: cur.cwd, shells: cur.shells.map((sh) => (sh.id === id ? { ...sh, status: "exited" as const, exitCode, pid: null } : sh)) } : cur)); }}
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
