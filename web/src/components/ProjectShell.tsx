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

// Requests can outlive a cwd-keyed drawer. Keep their fences and the
// current drawer's listeners together, scoped to the API client and cwd.
type RetainedCreation = { shell: ProjectShellInfo; seq: number };
type StaleMutation = { kind: "create" } | { kind: "kill"; id: string } | { kind: "restart"; shell: ProjectShellInfo; startedSeq: number };
type ProjectShellFences = {
  pendingCreates: number;
  pendingCloses: number;
  pendingRestartIds: Set<string>;
  // A confirmed explicit close keeps auto-create suppressed after pendingCloses drains.
  killedIds: Set<string>;
  // Only an explicit close that empties the project suppresses auto-create;
  // closing one of several tabs must not block replacement after a reap.
  suppressAutoCreate: boolean;
  // mutationSeq of the latest PTY exit per shell: a restart response that
  // started before that exit must not flip the tab back to running.
  exitSeqById: Map<string, number>;
  retainedCreations: RetainedCreation[];
  creationSeq: number;
  // Fence in-flight lists even when a mutation belongs to a different drawer instance.
  mutationSeq: number;
  listeners: Set<(mutation: StaleMutation) => void>;
};
const fencesByClient = new WeakMap<ApiClient, Map<string, ProjectShellFences>>();

function projectFences(client: ApiClient, cwd: string) {
  let projects = fencesByClient.get(client);
  if (!projects) fencesByClient.set(client, projects = new Map());
  let fences = projects.get(cwd);
  if (!fences) projects.set(cwd, fences = {
    pendingCreates: 0, pendingCloses: 0, pendingRestartIds: new Set(), killedIds: new Set(),
    suppressAutoCreate: false, exitSeqById: new Map(),
    retainedCreations: [], creationSeq: 0, mutationSeq: 0, listeners: new Set(),
  });
  return fences;
}

type ShellSnapshot = { client: ApiClient; cwd: string; shells: ProjectShellInfo[]; activeId: string | null; restartNonce: number };

function ownsSnapshot(snapshot: ShellSnapshot | null, client: ApiClient, cwd: string): snapshot is ShellSnapshot {
  return snapshot?.client === client && snapshot.cwd === cwd;
}

function selectFrom(shells: ProjectShellInfo[], preferredId: string | null) {
  return shells.some((sh) => sh.id === preferredId) ? preferredId : shells[0]?.id ?? null;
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
      // A queued batch must never dispatch after disposal (restart/tab
      // switch remounts with the same shell id but a new PTY generation).
      inputChain = inputChain.then(() => { if (!disposed) return client.shellInput(shell.id, data); }).catch(() => {});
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
        if (!disposed) void client.shellResize(shell.id, lastCols, lastRows).catch(() => {});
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
  // Keep ownership, tabs and selection in one queue so a batched merge
  // sees the latest list and doesn't reset a still-valid selection.
  const [snapshot, setSnapshot] = useState<ShellSnapshot | null>(null);
  const [capability, setCapability] = useState<ShellCapability | null>(null);
  const [error, setError] = useState<string | null>(null);
  // error ownership scoped independently: a failed load for project B must
  // never relabel project A's retained shells as B's
  const [errorCwd, setErrorCwd] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ kind: "close" | "restart"; id: string } | null>(null);
  const [height, setHeight] = useState<number>(() => {
    try { return storedShellHeight(localStorage.getItem(SHELL_HEIGHT_STORAGE_KEY), window.innerHeight); } catch { return clampShellHeight(300, window.innerHeight); }
  });
  const termRef = useRef<Terminal | null>(null);
  const resizeOwner = useRef<number | null>(null);
  const listSeq = useRef(0);
  const listSuccessSeq = useRef(0);
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  const openRef = useRef(false);
  const loadGeneration = useRef(0);

  const updateTabs = useCallback((forCwd: string, update: (current: ProjectShellInfo[]) => ProjectShellInfo[], preferredId?: string) => {
    setSnapshot((cur) => {
      const owned = ownsSnapshot(cur, client, forCwd) ? cur : null;
      const shells = update(owned?.shells ?? []);
      return { client, cwd: forCwd, shells, activeId: selectFrom(shells, preferredId ?? owned?.activeId ?? null), restartNonce: owned?.restartNonce ?? 0 };
    });
  }, [client]);

  const removeKilledTab = useCallback((forCwd: string, id: string) => {
    setSnapshot((cur) => {
      if (!ownsSnapshot(cur, client, forCwd) || !cur.shells.some((sh) => sh.id === id)) return cur;
      const shells = cur.shells.filter((sh) => sh.id !== id);
      return { ...cur, shells, activeId: selectFrom(shells, cur.activeId) };
    });
  }, [client]);

  const applyRestart = useCallback((forCwd: string, restarted: ProjectShellInfo, startedSeq = 0) => {
    // Exit observed after this restart began is newer than its response.
    if ((projectFences(client, forCwd).exitSeqById.get(restarted.id) ?? 0) > startedSeq) return;
    setSnapshot((cur) => {
      if (!ownsSnapshot(cur, client, forCwd) || !cur.shells.some((sh) => sh.id === restarted.id)) return cur;
      if (cur.shells.some((sh) => sh === restarted)) return cur; // already applied (direct + listener)
      return {
        ...cur,
        shells: cur.shells.map((sh) => sh.id === restarted.id ? restarted : sh),
        // Remount only the selected terminal. The new stream replays any exit of the new PTY.
        restartNonce: cur.restartNonce + (cur.activeId === restarted.id ? 1 : 0),
      };
    });
  }, [client]);

  const applyKnownCreations = useCallback((forCwd: string) => {
    if (cwdRef.current !== forCwd) return;
    const { retainedCreations } = projectFences(client, forCwd);
    if (!retainedCreations.length) return;
    updateTabs(forCwd, (shells) => retainedCreations.reduce(
      (current, { shell }) => mergeCreatedShell(current, forCwd, forCwd, shell), shells));
  }, [client, updateTabs]);

  const createShell = useCallback(async (forCwd: string, generation: number, selectCreated = false) => {
    const fences = projectFences(client, forCwd);
    fences.pendingCreates++;
    try {
      const { shell: created } = await client.createShell(forCwd);
      if (fences.killedIds.has(created.id)) return;
      fences.suppressAutoCreate = false;
      if (!fences.retainedCreations.some(({ shell }) => shell.id === created.id)) {
        fences.retainedCreations = [...fences.retainedCreations, { shell: created, seq: ++fences.creationSeq }];
      }
      if (!shouldApplyShellResult(forCwd, cwdRef.current, generation, loadGeneration.current)) {
        // An overlapping list can merge the retained creation while the current drawer reconciles.
        for (const notify of fences.listeners) notify({ kind: "create" });
        return;
      }
      fences.mutationSeq++;
      if (selectCreated) {
        updateTabs(forCwd, (shells) => mergeCreatedShell(shells, forCwd, forCwd, created), created.id);
        setError(null);
      } else {
        applyKnownCreations(forCwd);
      }
    } finally {
      fences.pendingCreates--;
    }
  }, [client, applyKnownCreations, updateTabs]);

  const refresh = useCallback(async (forCwd: string, generation: number) => {
    const myListSeq = ++listSeq.current;
    const fences = projectFences(client, forCwd);
    try {
      for (;;) {
        const seqAtRequest = fences.mutationSeq;
        const creationsAtRequest = fences.creationSeq;
        const r = await client.shells(forCwd);
        if (!shouldApplyShellResult(forCwd, cwdRef.current, generation, loadGeneration.current)) return r;
        if (myListSeq < listSuccessSeq.current) return { ...r, __staleList: true as const };
        if (fences.mutationSeq !== seqAtRequest) continue; // superseded snapshot: refetch
        const listed = r.shells.filter((sh) => !fences.killedIds.has(sh.id));
        if (listed.length) fences.suppressAutoCreate = false;
        // Trust this list for creations already known when it started. For
        // stale-drawer creations recorded during the request, only retire listed IDs.
        fences.retainedCreations = fences.retainedCreations.filter(({ shell, seq }) =>
          seq > creationsAtRequest && !listed.some((s) => s.id === shell.id));
        const shells = [...listed, ...fences.retainedCreations.map(({ shell }) => shell)];
        updateTabs(forCwd, () => shells);
        setCapability(r.capability);
        listSuccessSeq.current = myListSeq;
        setError(null); // authoritative success clears obsolete list failure
        return { ...r, shells };
      }
    } catch (e) {
      (e as { __listSeq?: number }).__listSeq = myListSeq;
      throw e;
    }
  }, [client, updateTabs]);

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
    const generation = ++loadGeneration.current;
    const forCwd = cwd;
    const fences = projectFences(client, forCwd);
    const onStaleMutation = (mutation: StaleMutation) => {
      if (!shouldApplyShellResult(forCwd, cwdRef.current, generation, loadGeneration.current)) return;
      // A hidden drawer can still hold tabs from its last successful list.
      if (mutation.kind === "kill") removeKilledTab(forCwd, mutation.id);
      if (mutation.kind === "restart") applyRestart(forCwd, mutation.shell, mutation.startedSeq);
      if (!open) return;
      if (mutation.kind === "create") applyKnownCreations(forCwd);
      reconcileStaleMutation(forCwd, mutation.kind === "create");
    };
    fences.listeners.add(onStaleMutation);
    const cleanup = () => {
      openRef.current = false;
      loadGeneration.current++;
      fences.listeners.delete(onStaleMutation);
    };
    if (!open) return cleanup;
    openRef.current = true;
    setError(null);
    setConfirm(null);
    void (async () => {
      try {
        const r = await refresh(forCwd, generation);
        if ("__staleList" in r) return;
        if (!shouldApplyShellResult(forCwd, cwdRef.current, generation, loadGeneration.current)) return;
        // Only an authoritative empty list can start a replacement. Pending
        // creates (manual or automatic) and retained results cover lagging
        // lists; an explicit close still opts out independently.
        if (!r.shells.length && r.capability.available && !fences.retainedCreations.length
          && !fences.pendingCreates && !fences.pendingCloses && !fences.suppressAutoCreate) {
          await createShell(forCwd, generation);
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
    return cleanup;
  }, [open, cwd, client, refresh, createShell, applyKnownCreations, removeKilledTab, applyRestart, reconcileStaleMutation]);

  if (!open) return null;
  const project = ownsSnapshot(snapshot, client, cwd) ? snapshot : null;
  const visibleShells = project?.shells ?? [];
  const active = project?.shells.find((sh) => sh.id === project.activeId);
  const selectShell = (id: string) => {
    setSnapshot((cur) => ownsSnapshot(cur, client, cwd) && cur.shells.some((sh) => sh.id === id)
      ? { ...cur, activeId: id } : cur);
  };

  const newShell = async () => {
    try {
      await createShell(cwd, loadGeneration.current, true);
    } catch (e) {
      onNotify(e instanceof Error ? e.message : "could not start shell", "error");
    }
  };

  const closeShell = async (id: string) => {
    const forCwd = cwd;
    const generation = loadGeneration.current;
    setConfirm(null);
    const fences = projectFences(client, forCwd);
    fences.pendingCloses++;
    try {
      await client.killShell(id);
      fences.killedIds.add(id);
      if (!visibleShells.some((sh) => sh.id !== id)) fences.suppressAutoCreate = true;
      fences.retainedCreations = fences.retainedCreations.filter(({ shell }) => shell.id !== id);
      fences.mutationSeq++;
      // Remove it immediately even if a reconciliation list fails (or
      // this drawer is hidden and still holds the old snapshot).
      removeKilledTab(forCwd, id);
      if (!shouldApplyShellResult(forCwd, cwdRef.current, generation, loadGeneration.current)) {
        for (const notify of fences.listeners) notify({ kind: "kill", id });
      }
    } catch (e) {
      onNotify(e instanceof Error ? e.message : "could not close shell", "error");
    } finally {
      fences.pendingCloses--;
    }
  };

  const restartShell = async (id: string) => {
    const forCwd = cwd;
    const generation = loadGeneration.current;
    setConfirm(null);
    const fences = projectFences(client, forCwd);
    if (fences.pendingRestartIds.has(id)) return; // serialize per shell across drawers
    fences.pendingRestartIds.add(id);
    const startedSeq = fences.mutationSeq;
    try {
      const { shell: restarted } = await client.restartShell(id);
      if (fences.killedIds.has(id)) return;
      fences.mutationSeq++; // pre-completion list snapshots are stale in any drawer
      if ((fences.exitSeqById.get(id) ?? 0) <= startedSeq) {
        fences.retainedCreations = fences.retainedCreations.map((entry) =>
          entry.shell.id === id ? { ...entry, shell: restarted } : entry);
      }
      const stale = !shouldApplyShellResult(forCwd, cwdRef.current, generation, loadGeneration.current);
      // Always offer to the owned snapshot: after a same-cwd client switch
      // whose list failed, the retained snapshot is still this client's and
      // no listener of this client is mounted. applyRestart no-ops when the
      // snapshot belongs to another client/project or was already applied.
      applyRestart(forCwd, restarted, startedSeq);
      if (stale) {
        for (const notify of fences.listeners) notify({ kind: "restart", shell: restarted, startedSeq });
      }
    } catch (e) {
      onNotify(e instanceof Error ? e.message : "could not restart shell", "error");
    } finally {
      fences.pendingRestartIds.delete(id);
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
              const target = termRef.current; // bind to the shell active at click time
              void navigator.clipboard?.readText()
                .then((text) => { if (text && target && termRef.current === target) { target.paste(text); target.focus(); } })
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

      {project && confirm && (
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
      {project && !active && !(errorCwd === cwd && error) && capability?.available && (
        <div className="project-shell-empty">
          <p>No shell in this project yet. It runs as you, in <code>{cwd}</code> — separate from agent commands.</p>
          <button className="small-button" onClick={() => void newShell()}>New shell</button>
        </div>
      )}
      {active && (
        <ShellTerminal
          key={`${active.id}:${project?.restartNonce}`}
          client={client}
          shell={active}
          registerTerm={(t) => { termRef.current = t; }}
          onExit={(id, exitCode) => {
            const fences = projectFences(client, cwd);
            fences.exitSeqById.set(id, ++fences.mutationSeq);
            setSnapshot((cur) => ownsSnapshot(cur, client, cwd) && cur.restartNonce === project?.restartNonce ? {
              ...cur, shells: cur.shells.map((sh) => (sh.id === id ? { ...sh, status: "exited", exitCode, pid: null } : sh)),
            } : cur);
          }}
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
