// App shell ported to the reference design (user-provided sample):
// brand header, topbar breadcrumbs, collapsible sidebar (Projects/Sessions
// views, project groups with session task-rows), chat + right panel, statusbar.
// State ownership (ZWUI-006): runs live in a registry keyed by jobId —
// navigating never retargets or cancels a job.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, lazy, Suspense } from "react";
import {
  Archive, ArrowDownWideNarrow, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, CircleHelp, Clock3, Eye, EyeOff, KeyRound,
  FolderClosed, FoldVertical, History, Keyboard, LoaderCircle, Menu, MoreHorizontal, PanelLeft, PanelRight, Pin, PinOff, Plus,
  Search, Settings2, SquarePen, Unplug, WandSparkles, X, GitBranch,
} from "lucide-react";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useWorkspace } from "./workspace";
import { ZLogo, IconButton, relativeTime, formatDuration, useMediaQuery, useDialogA11y, overlayOpen } from "./ui";
import { loadPrefs } from "./state/prefs";
import type * as prefsMod from "./state/prefs";
import { ChatPanel } from "./components/ChatPanel";
import { RightPanel } from "./components/RightPanel";
import { SearchDialog } from "./components/SearchDialog";
import { SettingsDialog } from "./components/SettingsDialog";
// ZWUI-069: rarely-opened modal surfaces load on demand — they leave the
// initial parse tree and pull their chunk on first open
const ShortcutsDialog = lazy(() => import("./components/InfoDialogs").then((m) => ({ default: m.ShortcutsDialog })));
const SkillsDialog = lazy(() => import("./components/InfoDialogs").then((m) => ({ default: m.SkillsDialog })));
const ToolsDialog = lazy(() => import("./components/InfoDialogs").then((m) => ({ default: m.ToolsDialog })));
const AnalyticsDialog = lazy(() => import("./components/AnalyticsDialog").then((m) => ({ default: m.AnalyticsDialog })));
import type { IssueIdentity, ScannedIssueRef } from "./lib/issueRefs";
import { effectivePanelWidth } from "./lib/layout";
import { gitCapabilityRetryDelayMs, gitEnabled, GIT_CAPABILITY_TTL_MS, GIT_CAPABILITY_UNKNOWN_RETRY_MS, groupByDay, handleGitStatusForbidden, scopedGitBranch, type ScopedGitBranch } from "./lib/parity";
import { activeRunCount, activeRunSessionIds, subscribeRuns } from "./state/runManager";
import { realtime, subscribeRealtimeStatus, getRealtimeSnapshot } from "./state/realtime";
import type { TodoItem } from "./api/client";

type SessionRow = {
  id: string; title: string; directory: string; updatedAt: number;
  /** ZWUI-082: a turn is live in this session from ANY writer (store flag) */
  active?: boolean;
  /** ZWUI-104: queued sends waiting on this session (row badge) */
  queueCount?: number;
  goal?: { objective: string; status: string; tokensUsed: number; timeUsedSeconds: number; updatedAt: number } | null;
};

// stable getSnapshot fallback for the working-session subscription
const EMPTY_WORKING_SET: Set<string> = new Set();

export function App() {
  const { client, caps, capsError, token, setToken, logout, reloadCaps, prefs, updatePrefs } = useWorkspace();
  const params = useParams({ strict: false }) as { workspace?: string; sessionId?: string };
  const navigate = useNavigate();

  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    (() => { try { return localStorage.getItem("zcode-sidebar-collapsed") === "1"; } catch { return false; } })()
  );
  // user-resizable sidebar width (drag the divider; persisted). The fixed
  // per-breakpoint widths only apply while no custom width has been set.
  const [sidebarWidth, setSidebarWidth] = useState<number | null>(() => {
    try {
      const v = Number(localStorage.getItem("zcode-sidebar-width"));
      return v >= 190 && v <= 460 ? v : null;
    } catch { return null; }
  });
  const resizing = useRef<{ startX: number; startW: number } | null>(null);
  useEffect(() => {
    try {
      if (sidebarWidth === null) localStorage.removeItem("zcode-sidebar-width");
      else localStorage.setItem("zcode-sidebar-width", String(sidebarWidth));
    } catch {}
  }, [sidebarWidth]);
  const startSidebarResize = useCallback((e: React.PointerEvent) => {
    if (sidebarCollapsed) return;
    e.preventDefault();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    resizing.current = { startX: e.clientX, startW: sidebarWidth ?? 238 };
    document.body.classList.add("is-col-resizing");
  }, [sidebarCollapsed, sidebarWidth]);
  const moveSidebarResize = useCallback((e: React.PointerEvent) => {
    if (!resizing.current) return;
    const next = Math.min(460, Math.max(190, resizing.current.startW + (e.clientX - resizing.current.startX)));
    setSidebarWidth((w) => (w === next ? w : next));
  }, []);
  const endSidebarResize = useCallback((e: React.PointerEvent) => {
    if (!resizing.current) return;
    resizing.current = null;
    (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    document.body.classList.remove("is-col-resizing");
  }, []);
  // user-resizable inspector width (drag the divider; persisted). The panel
  // is a FIXED-width column — the chat owns everything else.
  const [panelWidth, setPanelWidth] = useState<number | null>(() => {
    try {
      const v = Number(localStorage.getItem("zcode-panel-width"));
      return v >= 280 && v <= 900 ? v : null;
    } catch { return null; }
  });
  const resizingPanel = useRef<{ startX: number; startW: number } | null>(null);
  useEffect(() => {
    try {
      if (panelWidth === null) localStorage.removeItem("zcode-panel-width");
      else localStorage.setItem("zcode-panel-width", String(panelWidth));
    } catch {}
  }, [panelWidth]);
  const startPanelResize = useCallback((e: React.PointerEvent) => {
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    resizingPanel.current = { startX: e.clientX, startW: panelWidth ?? 420 };
    document.body.classList.add("is-col-resizing");
  }, [panelWidth]);
  const movePanelResize = useCallback((e: React.PointerEvent) => {
    if (!resizingPanel.current) return;
    // dragging LEFT widens the panel (it sits on the right edge)
    const next = Math.min(900, Math.max(280, resizingPanel.current.startW - (e.clientX - resizingPanel.current.startX)));
    setPanelWidth((w) => (w === next ? w : next));
  }, []);
  const endPanelResize = useCallback((e: React.PointerEvent) => {
    if (!resizingPanel.current) return;
    resizingPanel.current = null;
    (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    document.body.classList.remove("is-col-resizing");
  }, []);
  // measured chat+panel row: the APPLIED panel width is clamped against it at
  // render time (ZWUI-057) — a stored/dragged 900px panel must never push the
  // inspector off-screen on a narrow window. The stored preference stays raw,
  // so widening the window restores the user's chosen width. The element is
  // held as state (not a ref) because the shell renders only after `caps`
  // loads — a mount effect would run against the loading branch first and
  // never observe the real element.
  const [mainEl, setMainEl] = useState<HTMLDivElement | null>(null);
  const [mainWidth, setMainWidth] = useState(0);
  useEffect(() => {
    if (!mainEl || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      setMainWidth((prev) => (Math.abs(prev - w) < 1 ? prev : Math.round(w)));
    });
    ro.observe(mainEl);
    return () => ro.disconnect();
  }, [mainEl]);
  const appliedPanelWidth = effectivePanelWidth(panelWidth, mainWidth);
  // keyboard resizing on the splitters (separator pattern): arrows move by
  // 16px (48 with shift), Home/End restore the responsive default width
  const sidebarKeyDown = useCallback((e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 48 : 16;
    const cur = sidebarWidth ?? 238;
    if (e.key === "ArrowLeft") { e.preventDefault(); setSidebarWidth(Math.max(190, cur - step)); }
    else if (e.key === "ArrowRight") { e.preventDefault(); setSidebarWidth(Math.min(460, cur + step)); }
    else if (e.key === "Home" || e.key === "End") { e.preventDefault(); setSidebarWidth(null); }
  }, [sidebarWidth]);
  const panelKeyDown = useCallback((e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 48 : 16;
    const cur = panelWidth ?? 420;
    // ArrowLeft widens the panel — same direction as dragging it leftward
    if (e.key === "ArrowLeft") { e.preventDefault(); setPanelWidth(Math.min(900, cur + step)); }
    else if (e.key === "ArrowRight") { e.preventDefault(); setPanelWidth(Math.max(280, cur - step)); }
    else if (e.key === "Home" || e.key === "End") { e.preventDefault(); setPanelWidth(null); }
  }, [panelWidth]);
  // inspector starts collapsed (chat owns the width); the user's choice persists
  const [rightCollapsed, setRightCollapsed] = useState(() => {
    try { return localStorage.getItem("zcode-right-collapsed") !== "0"; } catch { return true; }
  });
  useEffect(() => {
    try { localStorage.setItem("zcode-right-collapsed", rightCollapsed ? "1" : "0"); } catch {}
  }, [rightCollapsed]);
  // Responsive shell state (ZPAR-016): below 1100px the sidebar is an icon
  // rail; `navOpen` turns it into the fixed overlay drawer the stylesheet
  // already styles (`.is-sidebar-open`). Below 821px chat and inspector are
  // exclusive panes; `mobilePreview` flips between them (`.preview-active`).
  const [navOpen, setNavOpen] = useState(false);
  const [mobilePreview, setMobilePreview] = useState(false);
  const [panelExpanded, setPanelExpanded] = useState(false);
  const isNarrowNav = useMediaQuery("(max-width: 1099px)");
  const isPane = useMediaQuery("(max-width: 820px)");
  // chat text scale (device-local; changed from Settings → Text size)
  const [fontSize, setFontSizeState] = useState<prefsMod.FontSize>(() => loadPrefs().fontSize);
  useEffect(() => {
    setFontSizeState(prefs.fontSize);
  }, [prefs.fontSize]);
  useEffect(() => {
    const onCustom = (e: Event) => { const fs = (e as CustomEvent<string>).detail as prefsMod.FontSize; if (fs) setFontSizeState(fs); };
    const onStorage = () => setFontSizeState(loadPrefs().fontSize);
    window.addEventListener("zcode-fontsize", onCustom);
    window.addEventListener("storage", onStorage);
    return () => { window.removeEventListener("zcode-fontsize", onCustom); window.removeEventListener("storage", onStorage); };
  }, []);
  // Sessions is the default active view (persisted; an explicit Projects
  // choice is remembered too)
  const [sidebarView, setSidebarView] = useState<"projects" | "sessions">(
    (() => { try { return localStorage.getItem("zcode-sidebar-view") === "projects" ? "projects" : "sessions"; } catch { return "sessions"; } })()
  );
  const [sidebarSort, setSidebarSort] = useState<"recent" | "name">(
    (() => { try { const v = localStorage.getItem("zcode-sidebar-sort"); return v === "name" ? "name" : "recent"; } catch { return "recent"; } })()
  );
  const [sortMenu, setSortMenu] = useState(false);
  // Branch + GitHub repo (origin remote; bare #N resolves here) bound
  // to the {cwd, token} scope that produced them — never stale-bound
  // to a previous repo after a scope switch (Dot PR70 R2 P2).
  const [gitScope, setGitScope] = useState<ScopedGitBranch | null>(null);
  // ZWUI-051: issue references seen in the conversation + the one selected
  const [conversationIssues, setConversationIssues] = useState<ScannedIssueRef[]>([]);
  const [selectedIssue, setSelectedIssue] = useState<IssueIdentity | null>(null);
  const openIssue = useCallback((identity: IssueIdentity) => {
    setSelectedIssue(identity);
    // the pane opens onto the issue; on compact widths that is the pane switch
    if (isPane) setMobilePreview(true);
    else setRightCollapsed(false);
  }, [isPane]);
  const [modal, setModal] = useState<null | "search" | "settings" | "shortcuts" | "tools" | "skills" | "analytics">(null);
  const [taskMenu, setTaskMenu] = useState(false);
  const [runBusy, setRunBusy] = useState(false);
  const [transcriptReload, setTranscriptReload] = useState(0);
  // titles seen in transcript fetches — deep-linked sessions outside the
  // recent list still show their real title (desktop parity)
  const [sessionTitles, setSessionTitles] = useState<Record<string, string>>({});
  // ZWUI-077: session goals seen in transcript fetches — session lists don't
  // carry them, so the detail responses are the source (desktop's goal card)
  const [sessionGoals, setSessionGoals] = useState<Record<string, SessionRow["goal"]>>({});
  // ZWUI-078: agent todo checklists from detail responses — the Progress list
  const [sessionTodos, setSessionTodos] = useState<Record<string, TodoItem[]>>({});
  // ZWUI-079: completed-turn working time per session (detail responses) —
  // the topbar's "Worked for" line; the live turn's elapsed is added below
  const [sessionWorked, setSessionWorked] = useState<Record<string, number>>({});
  // real CLI skills for the launcher (fetched once per page load)
  const [skills, setSkills] = useState<{ list: import("./api/client").SkillInfo[]; loading: boolean; error: string | null }>({ list: [], loading: true, error: null });
  const [draft, setDraft] = useState<{ text: string; key: number } | null>(null);
  const [toast, setToast] = useState<{ text: string; type: "success" | "error"; key: number; actionLabel?: string; onAction?: () => void } | null>(null);
  const [recentCollapsed, setRecentCollapsed] = useState(() => { try { return localStorage.getItem("zcode-recent-collapsed") === "1"; } catch { return false; } });
  const [skillsExpanded, setSkillsExpanded] = useState(false);
  const [workspaceExpanded, setWorkspaceExpanded] = useState(false);
  const [disabledSkills, setDisabledSkills] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem("zcode-disabled-skills") || "[]"); } catch { return []; } });
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const notify = useCallback((text: string, type: "success" | "error" = "success", action?: { label: string; run: () => void }) => {
    setToast({ text, type, key: Date.now(), actionLabel: action?.label, onAction: action?.run });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    // errors/undo need reading time; successes are confirmations
    toastTimer.current = setTimeout(() => setToast(null), type === "error" || action ? 8000 : 3500);
  }, []);
  // archive/hide is destructive-feeling: always offer Undo (Rizky 2026-12-19)
  // ZWUI-103: archive asks first (mobile long-press flow) — Undo stays
  const [pendingArchive, setPendingArchive] = useState<{ id: string; label: string } | null>(null);
  const hideWithUndo = useCallback((id: string, label: string) => {
    updatePrefs({ hiddenSessions: [...new Set([...prefs.hiddenSessions, id])] });
    notify(`Archived “${label}” on this device.`, "success", {
      label: "Undo",
      run: () => updatePrefs({ hiddenSessions: prefs.hiddenSessions.filter((x) => x !== id) }),
    });
  }, [notify, prefs.hiddenSessions, updatePrefs]);

  // ZWUI-054: a phone whose layout viewport is ~980px is rendering Chrome's
  // "Desktop site" mode (or a tab from before an update) — the mobile shell
  // cannot apply there. Say so once, instead of leaving a zoomed-out desktop.
  useEffect(() => {
    // Re-check on resize/orientation change too: rotating or toggling
    // "Desktop site" after load must not leave a blank/zoomed shell.
    // Notify once per entry into the bad range, reset when it clears.
    let warned = false;
    const check = () => {
      const coarse = window.matchMedia?.("(pointer: coarse)")?.matches ?? false;
      const phone = /Android|iPhone/.test(navigator.userAgent);
      const bad = coarse && phone && window.innerWidth >= 900 && window.innerWidth <= 1180;
      if (bad && !warned) {
        warned = true;
        notify("Zoomed-out view — turn off Chrome's ⋮ 'Desktop site' and reload for the mobile layout.", "error");
      } else if (!bad) warned = false;
    };
    check();
    window.addEventListener("resize", check);
    window.addEventListener("orientationchange", check);
    return () => {
      window.removeEventListener("resize", check);
      window.removeEventListener("orientationchange", check);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    try { localStorage.setItem("zcode-sidebar-collapsed", sidebarCollapsed ? "1" : "0"); } catch {}
  }, [sidebarCollapsed]);
  useEffect(() => {
    try { localStorage.setItem("zcode-sidebar-sort", sidebarSort); } catch {}
  }, [sidebarSort]);
  useEffect(() => {
    try { localStorage.setItem("zcode-sidebar-view", sidebarView); } catch {}
  }, [sidebarView]);
  useEffect(() => {
    if (!sortMenu && !taskMenu) return;
    const close = (e: MouseEvent) => {
      const el = e.target as HTMLElement;
      if (!el.closest(".sort-menu-wrap")) setSortMenu(false);
      if (!el.closest(".task-menu-wrap")) setTaskMenu(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [sortMenu, taskMenu]);

  useEffect(() => {
    function keyboard(event: KeyboardEvent) {
      const t = event.target as HTMLElement;
      if (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable) return;
      // ⌘N intentionally NOT intercepted — the browser owns New Window
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); setModal("search"); }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "b") { event.preventDefault(); setSidebarCollapsed((c) => !c); }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "j") { event.preventDefault(); setRightCollapsed((c) => !c); }
      // ZWUI-066: an open overlay owns Escape — the shell must not also
      // close the modal sitting UNDER it with the same keypress
      if (event.key === "Escape" && !overlayOpen()) { setModal(null); setTaskMenu(false); setSortMenu(false); setNavOpen(false); }
    }
    window.addEventListener("keydown", keyboard);
    return () => window.removeEventListener("keydown", keyboard);
  });

  const activeSessionId = params.sessionId || null;
  const roots = caps?.allowedRoots || [];
  const cwd = useMemo(() => {
    if (params.workspace) {
      const decoded = safeDecode(params.workspace);
      if (roots.some((r) => decoded === r || decoded.startsWith(r))) return decoded;
    }
    return prefs.rootPath && roots.includes(prefs.rootPath) ? prefs.rootPath : roots[0] || "";
  }, [params.workspace, roots, prefs.rootPath]);
  const { branch, remote: gitRemote } = scopedGitBranch(gitScope, cwd, token);

  // $workspace params are encoded by the router — pass the RAW path and let it
  // encode once; pre-encoding here double-encodes (%2F becomes %252F)
  const navigateToCwd = useCallback((dir: string) => {
    navigate({ to: "/w/$workspace", params: { workspace: dir } });
  }, [navigate]);

  // bumping this signals the chat panel that any run shown there belongs to
  // a previous "new chat" — it detaches (the job keeps running server-side)
  const [newChatNonce, setNewChatNonce] = useState(0);
  const navigateNewChat = useCallback(() => {
    setNewChatNonce((n) => n + 1);
    setNavOpen(false);
    // on pane widths, a new chat happens in the chat pane
    setMobilePreview(false);
    navigateToCwd(cwd || safeDecode(params.workspace || ""));
  }, [cwd, params.workspace, navigateToCwd]);

  // stable identities for ChatPanel effect deps — inline arrows here would
  // retrigger its fetch/poll effects on every App render
  const onSlashAction = useCallback((action: string) => {
    if (action === "new") { navigateNewChat(); return true; }
    if (action === "search" || action === "skills" || action === "tools" || action === "settings" || action === "shortcuts") { setModal(action); return true; }
    return false;
  }, [navigateNewChat]);
  const onSessionMeta = useCallback((s: { id: string; title: string; directory?: string; goal?: SessionRow["goal"]; todos?: TodoItem[]; workedMs?: number }) => {
    setSessionTitles((m) => (m[s.id] === s.title ? m : { ...m, [s.id]: s.title }));
    if (s.goal !== undefined) setSessionGoals((m) => (m[s.id] === s.goal ? m : { ...m, [s.id]: s.goal }));
    const todos = s.todos;
    if (todos !== undefined) setSessionTodos((m) => (m[s.id] === todos ? m : { ...m, [s.id]: todos }));
    if (s.workedMs !== undefined) setSessionWorked((m) => (m[s.id] === s.workedMs ? m : { ...m, [s.id]: s.workedMs! }));
    if (s.directory && s.id === activeSessionId) {
      const canonical = safeDecode(s.directory);
      if (canonical && cwd && canonical !== cwd && roots.some((r) => canonical === r || canonical.startsWith(r))) {
        navigate({
          to: "/w/$workspace/s/$sessionId",
          params: { workspace: canonical, sessionId: s.id },
          replace: true,
        });
      }
    }
  }, [activeSessionId, cwd, roots, navigate]);

  // sessions of the current cwd (task rows under the active "project")
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const refreshSessions = useCallback(() => {
    if (!cwd || !client) return;
    void client.sessions(cwd)
      .then((r) => setSessions(r.sessions))
      .catch(() => setSessions([]));
  }, [cwd, client]);
  // bumped after a rename / realtime event so the global recent list (and
  // pinned rows that resolve titles from it) refreshes without a poll cycle
  const [recentNonce, setRecentNonce] = useState(0);
  // ZWUI-104: single realtime channel — connection dot + sidebar follows
  // session/job/queue transitions live (polls remain as the fallback).
  const realtimeSnap = useSyncExternalStore(subscribeRealtimeStatus, getRealtimeSnapshot, getRealtimeSnapshot);
  useEffect(() => {
    realtime.stop();
    realtime.start();
    return () => realtime.stop();
  }, [token]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsub = realtime.subscribe((event) => {
      if (!["session.updated", "job.queued", "job.started", "job.done", "queue.changed", "resync"].includes(event.type)) return;
      if (timer) return; // debounce bursts (queue+started arrive together)
      timer = setTimeout(() => {
        timer = null;
        if (document.visibilityState !== "visible") return; // hidden: no fetches
        refreshSessions();
        setRecentNonce((n) => n + 1);
      }, 250);
    });
    return () => { unsub(); if (timer) clearTimeout(timer); };
  }, [refreshSessions]);
  const [compacting, setCompacting] = useState(false);
  const [renaming, setRenaming] = useState<{ title: string; busy: boolean } | null>(null);


  useEffect(() => {
    let alive = true;
    if (!cwd || !client) return;
    void client.sessions(cwd)
      .then((r) => { if (alive) setSessions(r.sessions); })
      .catch(() => { if (alive) setSessions([]); });
    // the desktop creates sessions too — follow along while the tab is open
    const poll = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void client.sessions(cwd)
        .then((r) => { if (alive) setSessions(r.sessions); })
        .catch(() => {});
    }, 30_000);
    return () => { alive = false; clearInterval(poll); };
  }, [cwd, client, token]);
  useEffect(() => {
    let alive = true;
    if (!client) return;
    void client.skills()
      .then((r) => { if (alive) setSkills({ list: r.skills, loading: false, error: null }); })
      .catch((e) => { if (alive) setSkills((s) => ({ ...s, loading: false, error: e instanceof Error ? e.message : String(e) })); });
    return () => { alive = false; };
  }, [client, token]);
  // statusbar branch chip (only when the read-only git capability is enabled)
  useEffect(() => {
    let alive = true;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    // Scope change clears immediately; scopedGitBranch also refuses to
    // surface a previous scope's branch/remote (Dot PR70 R2 P2).
    setGitScope(null);
    // Capability first: no status fetch (no console 403) when disabled.
    // Unknown gets bounded shared retry; disabled/403 refresh on the
    // capability TTL (probe only, no status spam) so a rollout back to
    // enabled recovers in the same mounted scope.
    const schedule = (ms: number, retriesLeft: number) => {
      retryTimer = setTimeout(() => { if (alive) attempt(retriesLeft); }, ms);
    };
    const attempt = (retriesLeft: number) => {
      void gitEnabled(fetch, token)
        .then(async (cap) => {
          if (!alive) return;
          if (cap === "unknown") {
            // fast bounded retry, then slow TTL fallback — never exit
            if (retriesLeft > 0) schedule(GIT_CAPABILITY_UNKNOWN_RETRY_MS, retriesLeft - 1);
            else schedule(GIT_CAPABILITY_TTL_MS, 3);
            return;
          }
          if (cap === "disabled") { setGitScope(null); schedule(gitCapabilityRetryDelayMs(token), 3); return; }
          const r = await fetch(`/api/git/status?cwd=${encodeURIComponent(cwd)}`, { headers: { authorization: `Bearer ${token}` } });
          if (r.status === 403) {
            void r.body?.cancel().catch(() => {});
            await handleGitStatusForbidden(fetch, token).catch(() => "unknown");
            if (alive) { setGitScope(null); schedule(gitCapabilityRetryDelayMs(token), 3); }
            return;
          }
          // always consume the body (networkidle waits)
          const j = await r.json().catch(() => null);
          if (!alive) return;
          setGitScope(j ? { cwd, token, branch: j.branch || null, remote: j.remote ?? null } : null);
          // same-scope freshness: bounded TTL refresh clears the chip
          // if a rollout disables git (probe first, no status spam)
          schedule(GIT_CAPABILITY_TTL_MS, 3);
        })
        .catch(() => {
          // transient network rejection must not kill the refresh
          // chain: bounded fast retry, then periodic TTL fallback
          if (!alive) return;
          if (retriesLeft > 0) schedule(GIT_CAPABILITY_UNKNOWN_RETRY_MS, retriesLeft - 1);
          else schedule(GIT_CAPABILITY_TTL_MS, 3);
        });
    };
    attempt(3);
    return () => { alive = false; if (retryTimer) clearTimeout(retryTimer); };
  }, [cwd, token]);

  const renameSession = useCallback(async () => {
    if (!activeSessionId || !renaming?.title.trim() || renaming.busy) return;
    setRenaming((r) => (r ? { ...r, busy: true } : r));
    try {
      const r = await fetch(`/api/sessions/${activeSessionId}/rename`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ title: renaming.title.trim() }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || "rename failed");
      notify("Session renamed.");
      setRenaming(null);
      refreshSessions();
      setRecentNonce((n) => n + 1);
    } catch (e) {
      notify((e as Error).message, "error");
      setRenaming((r2) => (r2 ? { ...r2, busy: false } : r2));
    }
  }, [activeSessionId, renaming, notify, refreshSessions, token]);
  const listed = sessions.find((s) => s.id === activeSessionId) || null;
  const baseSession = listed
    || (activeSessionId && sessionTitles[activeSessionId]
      ? { id: activeSessionId, title: sessionTitles[activeSessionId], directory: cwd, createdAt: 0, updatedAt: 0 }
      : null);
  // list rows don't carry goals — overlay the one seen in the detail fetch
  const activeSession = baseSession
    ? { ...baseSession, goal: sessionGoals[baseSession.id] ?? listed?.goal ?? null }
    : null;

  // "Sessions" view: the LATEST 50 across all allowed roots (like the search
  // dialog's empty state). The row label shows each session's project, so a
  // global list still reads clearly. Re-selecting still merges the active
  // project's own sessions to the top via pinned/sort below.
  const [recent, setRecent] = useState<SessionRow[]>([]);
  useEffect(() => {
    let alive = true;
    if (!cwd || sidebarView !== "sessions") return;
    const load = () => {
      void fetch("/api/sessions/recent?limit=50", {
        headers: { authorization: `Bearer ${token}` },
      })
        .then((r) => r.json())
        .then((j) => { if (alive) setRecent(j.sessions || []); })
        .catch(() => {});
    };
    load();
    // the desktop adds sessions too — follow along while this view is open
    const poll = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      load();
    }, 30_000);
    return () => { alive = false; clearInterval(poll); };
  }, [cwd, sidebarView, token, recentNonce]);

  // ZWUI-067: a pinned session older than the latest-50 window must stay
  // reachable — resolve its title/directory on demand instead of dropping it
  const [pinnedDirs, setPinnedDirs] = useState<Record<string, string>>({});
  const failedPinned = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!client || sidebarView !== "sessions") return;
    let alive = true;
    for (const id of prefs.pinnedSessions) {
      // skip ids already resolved, in-window, or known-unavailable — the 30s
      // recency poll re-runs this effect and must not re-probe failures forever
      if (recent.some((r) => r.id === id) || sessionTitles[id] || failedPinned.current.has(id)) continue;
      void client.session(id)
        .then((s) => {
          if (alive && s?.session) {
            setSessionTitles((m) => (m[id] === s.session.title ? m : { ...m, [id]: s.session.title }));
            setPinnedDirs((m) => (m[id] === s.session.directory ? m : { ...m, [id]: s.session.directory }));
          } else if (alive) {
            failedPinned.current.add(id);
          }
        })
        .catch(() => { failedPinned.current.add(id); });
    }
    return () => { alive = false; };
  }, [client, sidebarView, prefs.pinnedSessions, recent, sessionTitles]);

  // ZWUI-067: the statusbar count is the true number of live runs across ALL
  // conversations (background runs included), not "the open one"
  const runningCount = useSyncExternalStore(subscribeRuns, activeRunCount, () => 0);
  // ZWUI-082: which sessions hold those runs — the sidebar's working loader
  const workingSessionIds = useSyncExternalStore(subscribeRuns, activeRunSessionIds, () => EMPTY_WORKING_SET);

  // Desktop parity for background work: the app badge/dock icon shows agent
  // activity; a browser tab only has its title. Prefix it while any run is
  // live so a user in another tab knows the agent is (still) working.
  useEffect(() => {
    document.title = runningCount > 0 ? `● ${runningCount} running — zcode` : "zcode";
  }, [runningCount]);

  // Chrome occasionally rasterizes the sidebar session rows as a BLANK list
  // on first paint (rows are in the DOM and laid out, but painted empty until
  // the first scroll). A zero-translate nudge forces the re-raster without
  // touching scroll position — no-op where the paint was already correct.
  useEffect(() => {
    const list = document.querySelector(".project-list") as HTMLElement | null;
    if (!list) return;
    list.style.transform = "translateZ(0)";
    const raf = requestAnimationFrame(() => { list.style.transform = ""; });
    return () => cancelAnimationFrame(raf);
  }, [recent.length, sessions.length, sidebarView]);

  function selectSession(id: string, directory?: string) {
    const targetDir = directory || recent.find((r) => r.id === id)?.directory || sessions.find((s) => s.id === id)?.directory || cwd;
    setNavOpen(false);
    setMobilePreview(false);
    if (id === activeSessionId && targetDir === cwd) {
      // re-selecting the open session pulls the transcript fresh — the
      // ZCode app may have continued it meanwhile (shared session store)
      setTranscriptReload((k) => k + 1);
      return;
    }
    navigate({ to: "/w/$workspace/s/$sessionId", params: { workspace: targetDir, sessionId: id } });
  }

  // refresh the inspector (Changes/Code) whenever a run finishes — the agent
  // may have touched the working tree
  const [panelRefreshKey, setPanelRefreshKey] = useState(0);
  const prevBusy = useRef(false);
  // ZWUI-077: when the current busy period started — feeds the goal card's
  // live "Worked for" figure while the agent is running
  const [runBusySince, setRunBusySince] = useState<number | null>(null);
  useEffect(() => {
    if (!prevBusy.current && runBusy) setRunBusySince(Date.now());
    if (prevBusy.current && !runBusy) {
      setPanelRefreshKey((k) => k + 1);
      setRunBusySince(null);
    }
    prevBusy.current = runBusy;
  }, [runBusy]);

  // ZWUI-079: live "Worked for" — stored completed-turn time plus the current
  // busy period's elapsed, re-rendered every second while a run is active
  const [, setWorkedTick] = useState(0);
  useEffect(() => {
    if (!runBusy) return;
    setWorkedTick(Date.now());
    const t = setInterval(() => setWorkedTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, [runBusy]);
  const liveWorkedMs = activeSessionId
    ? (sessionWorked[activeSessionId] ?? 0) + (runBusy && runBusySince ? Date.now() - runBusySince : 0)
    : 0;

  if (!caps) {
    // ZWUI-065: a failed bootstrap must not hang on an infinite loader —
    // server unreachable gets an explicit retry, auth problems fall through
    // to the token prompt below
    if (capsError) {
      return (
        <main className="workspace-loading">
          <div className="loading-brand"><ZLogo size={35} /><span>zcode</span></div>
          <p>Can&apos;t reach this zcode-web server.</p>
          <p className="muted">{capsError}</p>
          <button className="primary-button" onClick={reloadCaps}><LoaderCircle size={13} />Retry</button>
        </main>
      );
    }
    return <main className="workspace-loading"><div className="loading-brand"><ZLogo size={35} /><span>zcode</span></div><span className="loading-line" /><p>Opening your workspace…</p></main>;
  }

  const providerLive = caps.providerConfigured;
  const projectLabel = cwd ? baseName(cwd) : "workspace";

  return (
    <main
      className={`app-shell fs-${fontSize} ${sidebarCollapsed ? "sidebar-collapsed" : ""} ${navOpen ? "is-sidebar-open" : ""} ${sidebarWidth ? "sidebar-resized" : ""}`}
      style={sidebarWidth && !sidebarCollapsed ? ({ "--sidebar-w": `${sidebarWidth}px` } as React.CSSProperties) : undefined}
      data-fs={fontSize}
    >
      <header className="brand-header">
        <button
          className="brand-button"
          aria-label={isNarrowNav ? "Open workspace navigation" : "Toggle workspace navigation"}
          aria-expanded={isNarrowNav ? navOpen : !sidebarCollapsed}
          onClick={() => (isNarrowNav ? setNavOpen(true) : setSidebarCollapsed(!sidebarCollapsed))}
        >
          <ZLogo size={25} /><span className="brand-name">zcode</span>
        </button>
        {/* desktop layout: the collapse control sits right beside the wordmark;
           the web badge rides the far edge as the product's honest differentiator */}
        <IconButton label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"} className="collapse-button" onClick={() => setSidebarCollapsed(!sidebarCollapsed)}><PanelLeft size={15} /></IconButton>
        <span className="web-badge">web</span>
      </header>

      <header className="topbar">
        <IconButton
          label="Open navigation"
          className="mobile-menu-button"
          aria-expanded={navOpen}
          onClick={() => setNavOpen(true)}
        ><Menu size={17} /></IconButton>
        <span className="history-nav">
          <IconButton label="Back" onClick={() => window.history.back()}><ChevronLeft size={16} /></IconButton>
          <IconButton label="Forward" onClick={() => window.history.forward()}><ChevronRight size={16} /></IconButton>
        </span>
        <div className="breadcrumbs">
          <button onClick={() => navigateToCwd(cwd)}><FolderClosed size={13} /><span>{projectLabel}</span></button>
          <span className="breadcrumb-divider">/</span>
          <div className="title-stack">
            <h1 className="topbar-title" title={activeSession?.title || "New chat"}>{activeSession?.title || "New chat"}</h1>
            {/* ZWUI-079: the desktop's "Worked for 12m 26s" under the session
                title — the session-level cumulative record (per-turn "Worked
                for" rows are gone from the transcript once turns complete) */}
            {activeSessionId && liveWorkedMs >= 1000 && (
              <span className="topbar-worked" title="Cumulative agent working time on this session">
                <Clock3 size={11} />
                <span>Worked for {formatDuration(liveWorkedMs)}</span>
              </span>
            )}
          </div>
          {activeSessionId && prefs.pinnedSessions.includes(activeSessionId) && <span className="mini-badge pinned-badge"><Pin size={8} />Pinned</span>}
        </div>
        <div className="topbar-actions">
          {/* ZWUI-067: no unbacked "All changes saved" — this chip reports
              run activity, which IS known */}
          <span className="save-status">{runBusy ? <LoaderCircle size={12} className="spin" /> : null}<span>{runBusy ? "Working…" : ""}</span></span>
          <span
            className={`realtime-dot is-${realtimeSnap.status}`}
            role="status"
            aria-label={`Realtime ${realtimeSnap.status}`}
            title={realtimeSnap.status === "live"
              ? `Realtime live${realtimeSnap.lastEventAt ? ` · last event ${new Date(realtimeSnap.lastEventAt).toLocaleTimeString()}` : ""}`
              : `Realtime ${realtimeSnap.status} — reconnecting, polls still cover updates`}
          />
          <IconButton label={rightCollapsed ? "Show preview panel" : "Hide preview panel"} className="desktop-pane-button" onClick={() => setRightCollapsed(!rightCollapsed)}><PanelRight size={16} /></IconButton>
          <IconButton
            label={mobilePreview ? "Back to chat" : "Open preview panel"}
            className="mobile-preview-button"
            aria-pressed={mobilePreview}
            onClick={() => { setRightCollapsed(false); setMobilePreview((v) => !v); }}
          ><PanelRight size={16} /></IconButton>
          <div className="task-menu-wrap">
            <IconButton label="Session options" className={taskMenu ? "selected" : ""} aria-haspopup="menu" aria-expanded={taskMenu} onClick={() => setTaskMenu(!taskMenu)}><MoreHorizontal size={18} /></IconButton>
            {taskMenu && activeSessionId && (
              <div className="popover task-popover" role="menu" aria-label="Session actions">
                <div className="popover-label">SESSION ACTIONS</div>
                <button role="menuitem" onClick={() => { const pinned = !prefs.pinnedSessions.includes(activeSessionId); updatePrefs({ pinnedSessions: pinned ? [...prefs.pinnedSessions, activeSessionId] : prefs.pinnedSessions.filter((x) => x !== activeSessionId) }); notify(pinned ? "Pinned to the top of your sidebar." : "Removed from pinned."); setTaskMenu(false); }}>
                  {prefs.pinnedSessions.includes(activeSessionId) ? <PinOff size={14} /> : <Pin size={14} />}{prefs.pinnedSessions.includes(activeSessionId) ? "Unpin session" : "Pin session"}
                </button>
                <button role="menuitem" onClick={() => { setRenaming({ title: activeSession?.title || "", busy: false }); setTaskMenu(false); }}>
                  <SquarePen size={14} />Rename session
                </button>
                <button role="menuitem" disabled={compacting} onClick={() => void (async () => {
                  setTaskMenu(false);
                  setCompacting(true);
                  notify("Compacting session history…");
                  try {
                    const r = await client.compactSession(activeSessionId);
                    if (r.engine === "prompt") notify("Compaction started — it will finish like a regular turn.");
                    else if (r.state === "already_running") notify("A compaction is already running.");
                    else notify("Compaction started — the summary lands in this session when the turn completes.");
                  } catch (e) {
                    notify(e instanceof Error ? `Compact failed: ${e.message}` : "Compact failed.", "error");
                  } finally {
                    setCompacting(false);
                  }
                })()}>
                  {compacting ? <LoaderCircle size={14} className="spin" /> : <FoldVertical size={14} />}Compact history
                </button>
                <button role="menuitem" onClick={() => { const wasHidden = prefs.hiddenSessions.includes(activeSessionId); if (wasHidden) { updatePrefs({ hiddenSessions: prefs.hiddenSessions.filter((x) => x !== activeSessionId) }); notify("Unhidden on this device."); } else hideWithUndo(activeSessionId, activeSession?.title || activeSessionId); setTaskMenu(false); }}>
                  <Archive size={14} />{prefs.hiddenSessions.includes(activeSessionId) ? "Unhide on this device" : "Hide on this device"}
                </button>
                <div className="popover-divider" />
                <button role="menuitem" onClick={() => { setModal("settings"); setTaskMenu(false); }}><Settings2 size={14} />Settings</button>
              </div>
            )}
            {taskMenu && !activeSessionId && (
              <div className="popover task-popover" role="menu" aria-label="Session actions">
                <div className="popover-label">SESSION ACTIONS</div>
                <button role="menuitem" onClick={() => { setModal("settings"); setTaskMenu(false); }}><Settings2 size={14} />Settings</button>
              </div>
            )}
          </div>
        </div>
      </header>

      <aside className={`sidebar ${recentCollapsed ? "recent-collapsed" : ""}`} aria-label="Workspace navigation">
        <div className="primary-nav">
          <button className="nav-button new-task-button" onClick={navigateNewChat} title="New task"><SquarePen size={16} /><span className="nav-label">New task</span></button>
          <button className="nav-button" onClick={() => setModal("search")} title="Search sessions"><Search size={16} /><span className="nav-label">Search</span><kbd>⌘ K</kbd></button>
        </div>
        <div className="sidebar-viewbar">
          <span className="sort-menu-wrap">
            <IconButton label="Change sidebar sorting" className={sortMenu ? "selected" : ""} aria-haspopup="menu" aria-expanded={sortMenu} onClick={() => setSortMenu(!sortMenu)}><ArrowDownWideNarrow size={13} /></IconButton>
            {sortMenu && (
              <div className="popover sort-popover" role="menu" aria-label="Sidebar sorting">
                <div className="popover-label">SORT BY</div>
                {([["recent", "Most recent", "Latest activity first"], ["name", "Name", "Alphabetical order"]] as const).map(([id, label, hint]) => (
                  <button key={id} role="menuitemradio" aria-checked={sidebarSort === id} onClick={() => { setSidebarSort(id); setSortMenu(false); }}>
                    <span><b>{label}</b><small>{hint}</small></span>
                    {sidebarSort === id && <CheckCircle2 size={13} className="success-text" />}
                  </button>
                ))}
              </div>
            )}
          </span>
          <div className="view-switch" role="tablist" aria-label="Sidebar view">
            <button role="tab" aria-selected={sidebarView === "projects"} className={sidebarView === "projects" ? "active" : ""} onClick={() => setSidebarView("projects")} title="Group sessions by project"><FolderClosed size={13} /><span className="nav-label">Projects</span></button>
            <button role="tab" aria-selected={sidebarView === "sessions"} className={sidebarView === "sessions" ? "active" : ""} onClick={() => setSidebarView("sessions")} title="Latest 50 sessions"><History size={13} /><span className="nav-label">Sessions</span></button>
          </div>
        </div>
        <div className="sidebar-section">
          <button className="sidebar-section-toggle" aria-expanded={!recentCollapsed} title={recentCollapsed ? "Expand" : "Collapse"}
            onClick={() => { const v = !recentCollapsed; setRecentCollapsed(v); try { localStorage.setItem("zcode-recent-collapsed", v ? "1" : "0"); } catch {} }}>
            {recentCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
            {sidebarView === "projects" ? <FolderClosed size={15} /> : <History size={15} />}
            <span className="nav-label">{sidebarView === "projects" ? "Projects" : "Recent"}</span>
          </button>
          <div>
            <IconButton label="Expand — search sessions" onClick={() => setModal("search")}><Eye size={14} /></IconButton>
            {navOpen && isNarrowNav && (
              <IconButton label="Close navigation" className="drawer-close" onClick={() => setNavOpen(false)}><X size={14} /></IconButton>
            )}
            <IconButton label="New chat" onClick={navigateNewChat}><Plus size={14} /></IconButton>
          </div>
        </div>
        {!recentCollapsed && (<div className="project-list">
          {sidebarView === "sessions" ? (
            <div className="sessions-list">
              {prefs.pinnedSessions.length > 0 && (
                <div className="pinned-section">
                  <div className="pinned-heading"><Pin size={11} /><span>PINNED</span><span className="pinned-count">{prefs.pinnedSessions.length}</span></div>
                  {prefs.pinnedSessions.map((id) => {
                    // ZWUI-067: pinned stays reachable even when it fell out
                    // of the latest-50 window — title/directory resolve on
                    // demand (see the pinned-titles effect above). The row is
                    // filtered out of the main list while pinned, so the ONLY
                    // unpin affordance must live right here.
                    const row = recent.find((r) => r.id === id);
                    const title = row?.title ?? sessionTitles[id] ?? id;
                    const directory = row?.directory ?? pinnedDirs[id] ?? "";
                    return (
                      <div key={id} className={`pinned-row ${id === activeSessionId ? "active" : ""}`}>
                        <button className="pinned-row-link" onClick={() => selectSession(id, directory || undefined)} title={title}>
                          <span className={`task-dot ${id === activeSessionId ? "current" : ""} ${workingSessionIds.has(id) || row?.active ? "working" : ""}`} />
                          <span>{prefs.displayAliases[id] || title}</span>
                          <span className="pinned-kind">{directory.split("/").filter(Boolean).pop() || "…"}</span>
                        </button>
                        <IconButton
                          label={`Unpin ${prefs.displayAliases[id] || title}`}
                          className="pinned-unpin"
                          onClick={() => updatePrefs({ pinnedSessions: prefs.pinnedSessions.filter((x) => x !== id) })}
                        >
                          <PinOff size={12} />
                        </IconButton>
                      </div>
                    );
                  })}
                </div>
              )}
              {/* ZWUI-106: desktop Today/Yesterday grouping (recent sort);
                  name sort stays a flat alphabetical list */}
              {(sidebarSort === "name"
                ? [{ bucket: null as string | null, rows: [...recent]
                    .filter((s) => !prefs.pinnedSessions.includes(s.id) && !prefs.hiddenSessions.includes(s.id))
                    .sort((a, b) => (a.title || "").localeCompare(b.title || "")) }]
                : groupByDay([...recent].filter((s) => !prefs.pinnedSessions.includes(s.id) && !prefs.hiddenSessions.includes(s.id)), Date.now())
                    .map((g) => ({ bucket: g.bucket as string | null, rows: g.rows }))
              ).map((group) => (
                <div key={group.bucket ?? "all"} className="session-day-group">
                  {group.bucket && <div className="session-day-heading">{group.bucket}</div>}
                  {group.rows.map((s) => (
                    <SessionRow
                      key={s.id}
                      row={s}
                      active={s.id === activeSessionId}
                      working={workingSessionIds.has(s.id) || s.active}
                      prefs={prefs}
                      onSelect={() => selectSession(s.id, s.directory)}
                      onPin={(pin) => updatePrefs({ pinnedSessions: pin ? [...prefs.pinnedSessions, s.id] : prefs.pinnedSessions.filter((x) => x !== s.id) })}
                      onHide={() => setPendingArchive({ id: s.id, label: prefs.displayAliases[s.id] || s.title || s.id })}
                    />
                  ))}
                </div>
              ))}
              {!recent.length && <p className="no-tasks">No sessions yet.</p>}
            </div>
          ) : (
            <ProjectGroups
              activeDirectory={cwd}
              activeSessionId={activeSessionId}
              pinnedSessions={prefs.pinnedSessions}
              hiddenSessions={prefs.hiddenSessions}
              sort={sidebarSort}
              refreshKey={recentNonce}
              onSelectSession={selectSession}
              onSelectProject={(dir) => { updatePrefs({ rootPath: dir }); navigateToCwd(dir); }}
            />
          )}
        </div>)}
        <div className="secondary-nav">
          <div className="nav-expand-row">
            <button className="nav-button" title="Skills" aria-expanded={skillsExpanded} onClick={() => setSkillsExpanded((v) => !v)}>{skillsExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}<WandSparkles size={15} /><span className="nav-label">Skills</span><span className="nav-count">{skills.loading ? "…" : skills.list.length || ""}</span></button>
            <IconButton label="Expand skills" onClick={() => setModal("skills")}><Eye size={14} /></IconButton>
          </div>
          {skillsExpanded && (
            <div className="nav-sublist" aria-label="Skills list">
              {skills.loading && <p className="no-tasks">Loading skills…</p>}
              {skills.error && <p className="no-tasks">{skills.error}</p>}
              {skills.list.slice(0, 30).map((sk) => {
                const off = disabledSkills.includes(sk.name);
                return (
                  <div key={sk.name} className={`nav-subrow ${off ? "is-off" : ""}`}>
                    <button className="nav-subrow-main" title={sk.description || sk.name} disabled={off}
                      onClick={() => setDraft({ text: `Use the ${sk.name} skill: `, key: Date.now() })}>
                      <span>{sk.name}</span><small>{sk.scope}</small>
                    </button>
                    <button className="skill-toggle" role="switch" aria-checked={!off} aria-label={`${off ? "Enable" : "Disable"} ${sk.name} on this device`}
                      title={off ? "Off on this device — click to enable" : "On — click to turn off on this device"}
                      onClick={() => { const next = off ? disabledSkills.filter((x) => x !== sk.name) : [...disabledSkills, sk.name]; setDisabledSkills(next); try { localStorage.setItem("zcode-disabled-skills", JSON.stringify(next)); } catch {} }}>
                      {off ? "Off" : "On"}
                    </button>
                  </div>
                );
              })}
              {!skills.loading && !skills.list.length && <p className="no-tasks">No skills found.</p>}
            </div>
          )}
          <div className="nav-expand-row">
            <button className="nav-button" title="Workspace" aria-expanded={workspaceExpanded} onClick={() => setWorkspaceExpanded((v) => !v)}>{workspaceExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}<Unplug size={15} /><span className="nav-label">Workspace</span><span className="tools-dot" /></button>
            <IconButton label="Expand workspace tools" onClick={() => setModal("tools")}><Eye size={14} /></IconButton>
          </div>
          {workspaceExpanded && (
            <div className="nav-sublist" aria-label="Workspaces list">
              {roots.map((r) => (
                <div key={r} className={`nav-subrow ${r === cwd ? "is-current" : ""}`}>
                  <button className="nav-subrow-main" title={r} onClick={() => { updatePrefs({ rootPath: r }); navigateToCwd(r); }}>
                    <FolderClosed size={13} /><span>{r.split("/").filter(Boolean).pop() || r}</span><small>{r}</small>
                  </button>
                </div>
              ))}
              {!roots.length && <p className="no-tasks">No workspaces.</p>}
            </div>
          )}
          {/* ZWUI-106: desktop entries with no web data source yet — shown
              for parity, labelled unavailable honestly (no fake surface) */}
          <button className="nav-button is-unavailable" title="Automations are not available in the web UI yet" disabled aria-disabled="true">
            <Clock3 size={15} /><span className="nav-label">Automations</span><span className="nav-count">unavailable</span>
          </button>
          <button className="nav-button is-unavailable" title="Plugin Marketplace is not available in the web UI yet" disabled aria-disabled="true">
            <WandSparkles size={15} /><span className="nav-label">Plugin Marketplace</span><span className="nav-count">unavailable</span>
          </button>
          <button className="nav-button" title="Help and shortcuts" onClick={() => setModal("shortcuts")}><CircleHelp size={15} /><span className="nav-label">Help & shortcuts</span><CircleHelp size={12} className="nav-end" /></button>
        </div>
        <div className="profile-section">
          <button className="profile-button" title="Settings" onClick={() => setModal("settings")}>
            <span className="profile-avatar">Z</span>
            <span className="profile-info"><strong>{providerLive ? "Z.AI enabled" : "No provider"}</strong><small>{projectLabel}</small></span>
          </button>
          <IconButton label="Settings" onClick={() => setModal("settings")}><Settings2 size={15} /></IconButton>
        </div>
      </aside>
      {!sidebarCollapsed && (
        <div
          className="sidebar-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          aria-valuemin={190}
          aria-valuemax={460}
          aria-valuenow={sidebarWidth ?? 238}
          tabIndex={0}
          onPointerDown={startSidebarResize}
          onPointerMove={moveSidebarResize}
          onPointerUp={endSidebarResize}
          onKeyDown={sidebarKeyDown}
          onDoubleClick={() => setSidebarWidth(null)}
        />
      )}
      {navOpen && <div className="sidebar-scrim" onClick={() => setNavOpen(false)} aria-hidden="true" />}

      <div
        ref={setMainEl}
        className={`workspace-main ${rightCollapsed ? "right-collapsed" : ""} ${mobilePreview ? "preview-active" : ""} ${panelExpanded ? "preview-expanded" : ""}`}
        style={!rightCollapsed && !panelExpanded ? ({ "--panel-w": `${appliedPanelWidth}px` } as React.CSSProperties) : undefined}
      >
        <ChatPanel
          key={cwd}
          client={client}
          cwd={cwd}
          sessionId={activeSessionId}
          sessionTitle={activeSession?.title}
          modes={caps.modes}
          defaultMode={caps.modes.includes(prefs.mode) ? prefs.mode : caps.modes[0] || "plan"}
          branch={branch}
          roots={roots}
          onNavigateCwd={navigateToCwd}
          providerLive={caps.providerConfigured}
          newChatNonce={newChatNonce}
          reloadKey={transcriptReload}
          injectedDraft={draft}
          repoBinding={gitRemote}
          onOpenIssue={openIssue}
          onIssuesChange={setConversationIssues}
          onNotify={notify}
          onBusyChange={setRunBusy}
          onSlashAction={onSlashAction}
          onSessionMeta={onSessionMeta}
          maxUploadBytes={caps.maxUploadBytes}
          maxAttachments={caps.maxAttachments}
          onSessionCreated={(id) => {
            refreshSessions();
            if (id !== activeSessionId) {
              // replace (not push) when a fresh chat first gets its session,
              // so Back skips the empty pre-send state
              navigate({ to: "/w/$workspace/s/$sessionId", params: { workspace: cwd, sessionId: id }, replace: !activeSessionId });
            }
          }}
        />
        {!rightCollapsed && !panelExpanded && (
          <div
            className="panel-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize inspector panel"
            aria-valuemin={280}
            aria-valuemax={900}
            aria-valuenow={panelWidth ?? 420}
            tabIndex={0}
            onPointerDown={startPanelResize}
            onPointerMove={movePanelResize}
            onPointerUp={endPanelResize}
            onKeyDown={panelKeyDown}
            onDoubleClick={() => setPanelWidth(null)}
          />
        )}
        {!rightCollapsed ? (
          <RightPanel
            cwd={cwd}
            refreshKey={panelRefreshKey}
            sessionId={activeSessionId}
            runBusy={runBusy}
            sessionTitle={activeSession?.title}
            branch={branch}
            client={client}
            issues={conversationIssues}
            selectedIssue={selectedIssue}
            onAddToPrompt={(text) => setDraft({ text, key: Date.now() })}
            expanded={panelExpanded}
            onToggleExpanded={() => setPanelExpanded((v) => !v)}
            onCollapse={() => {
              // on pane widths the collapse control means "back to chat";
              // on desktop it hides the panel to the rail
              if (isPane) setMobilePreview(false);
              else setRightCollapsed(true);
            }}
            goal={activeSession?.goal}
            todos={activeSession ? sessionTodos[activeSession.id] : undefined}
            runStartedAt={runBusySince}
            authToken={token}
          />
        ) : (
          <div className="pane-rail" aria-label="Preview panel collapsed">
            <IconButton label="Show preview panel" onClick={() => setRightCollapsed(false)}><PanelRight size={15} /></IconButton>
            <span className="rail-label">{({overview:"Overview",changes:"Changes",code:"Files",preview:"Preview",issues:"Issues",workflow:"Artifacts"} as Record<string,string>)[localStorage.getItem("zcode-right-tab") || "overview"] || "Overview"}</span>
          </div>
        )}
      </div>

      <footer className="statusbar">
        <div>
          <span className="status-brand"><ZLogo size={12} /><span>Zcode for web</span></span>
          <span className="status-divider" />
          {branch && <span className="branch-chip" title="git branch (read-only)"><GitBranch size={11} />{branch}</span>}
          <span className="status-db"><span className={`tiny-dot ${caps.dbPresent ? "green" : ""}`} />{caps.dbPresent ? "Session store connected" : "No session DB"}</span>
        </div>
        <div>
          <button onClick={() => setModal("settings")}>{providerLive ? "Z.AI enabled" : "No provider"}</button>
          <button onClick={() => setModal("analytics")} title="Workspace analytics">Analytics</button>
          {/* ZWUI-067: the true count of live runs across all conversations */}
          <span>{runningCount > 0 ? `${runningCount} running` : "idle"}</span>
          <button className="shortcut-button" aria-label="Keyboard shortcuts" onClick={() => setModal("shortcuts")}><Keyboard size={12} /></button>
        </div>
      </footer>

      {pendingArchive && (
        <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) setPendingArchive(null); }}>
          <div className="dialog" role="dialog" aria-modal="true" aria-label="Archive session">
            <header className="dialog-header"><div><h2>Archive this session?</h2><p>“{pendingArchive.label}” will be hidden on this device. You can undo right after.</p></div></header>
            <footer className="dialog-footer">
              <button className="secondary-button" onClick={() => setPendingArchive(null)}>Cancel</button>
              <button className="primary-button" onClick={() => { hideWithUndo(pendingArchive.id, pendingArchive.label); setPendingArchive(null); }}>Archive</button>
            </footer>
          </div>
        </div>
      )}
      {modal === "search" && (
        <SearchDialog
          onClose={() => setModal(null)}
          onSelect={(id, directory) => {
            // navigate into the session's own project directory
            setNavOpen(false);
            setMobilePreview(false);
            navigate({ to: "/w/$workspace/s/$sessionId", params: { workspace: directory, sessionId: id } });
          }}
        />
      )}
      {modal === "settings" && (
        <SettingsDialog caps={caps} client={client} onClose={() => setModal(null)} onLogout={logout} onProvidersSaved={() => window.dispatchEvent(new CustomEvent("zcode-providers-saved"))} />
      )}
      {renaming && activeSessionId && (
        <RenameDialog
          title={renaming.title}
          busy={renaming.busy}
          onChange={(title) => setRenaming((r) => (r ? { ...r, title } : r))}
          onCancel={() => setRenaming(null)}
          onSubmit={() => void renameSession()}
        />
      )}
      {modal === "shortcuts" && (
        <Suspense fallback={null}><ShortcutsDialog onClose={() => setModal(null)} /></Suspense>
      )}
      {modal === "analytics" && (
        <Suspense fallback={null}>
          <AnalyticsDialog
            open
            token={token}
            onClose={() => setModal(null)}
            onSelectSession={(id, directory) => selectSession(id, directory)}
          />
        </Suspense>
      )}
      {modal === "tools" && (
        <Suspense fallback={null}><ToolsDialog caps={caps} onClose={() => setModal(null)} /></Suspense>
      )}
      {modal === "skills" && (
        <Suspense fallback={null}>
          <SkillsDialog
            skills={skills.list}
            loading={skills.loading}
            error={skills.error}
            onClose={() => setModal(null)}
            onSelect={(name) => {
              setDraft({ text: `Use the ${name} skill: `, key: Date.now() });
              setModal(null);
            }}
          />
        </Suspense>
      )}
      {toast && (
        <div className={`toast ${toast.type}`} role={toast.type === "error" ? "alert" : "status"} key={toast.key}>
          {toast.type === "error" ? <CircleHelp size={16} /> : <CheckCircle2 size={16} />}
          <span>{toast.text}</span>
          {toast.actionLabel && toast.onAction && (
            <button className="toast-action" onClick={() => { toast.onAction?.(); setToast(null); }}>{toast.actionLabel}</button>
          )}
          <button aria-label="Dismiss notification" onClick={() => setToast(null)}><X size={13} /></button>
        </div>
      )}
      {needsToken() && (
        <TokenPrompt
          isInvalid={caps.authState === "unauthorized" && Boolean(token)}
          onSubmit={(t) => setToken(t)}
        />
      )}
    </main>
  );

  // ZWUI-065: the verdict is the server's own answer (401 probe →
  // authState "unauthorized"), not a guess from missing capability fields
  function needsToken() {
    if (!caps) return false;
    return caps.authRequired && (!token || caps.authState === "unauthorized");
  }
}

function TokenPrompt({ onSubmit, isInvalid }: { onSubmit: (t: string) => void; isInvalid?: boolean }) {
  const [v, setV] = useState("");
  const [reveal, setReveal] = useState(false);
  return (
    <div className="modal-backdrop">
      <div className="dialog" role="dialog" aria-modal="true" aria-label="Access token required">
        <header className="dialog-header">
          <div className="token-head">
            <span className="token-glyph"><KeyRound size={19} /></span>
            <div>
              <h2>{isInvalid ? "That token didn't take." : "Unlock this workspace."}</h2>
              <p>
                {isInvalid
                  ? "The token was rejected by the server. Check it against ZCODE_WEB_TOKEN in the deployment's .env and try again."
                  : "This deployment is protected. Paste its ZCODE_WEB_TOKEN once — it stays in this browser."}
              </p>
            </div>
          </div>
        </header>
        <form onSubmit={(e) => { e.preventDefault(); onSubmit(v.trim()); }}>
          <div className="dialog-body">
            <label className="field-label" htmlFor="token-input">Access token</label>
            <div className="token-field">
              <input
                id="token-input"
                type={reveal ? "text" : "password"}
                className="text-field mono"
                value={v}
                onChange={(e) => setV(e.target.value)}
                placeholder="zb…"
                autoComplete="off"
                spellCheck={false}
                autoFocus
              />
              <IconButton label={reveal ? "Hide token" : "Show token"} onClick={() => setReveal((r) => !r)}>
                {reveal ? <EyeOff size={14} /> : <Eye size={14} />}
              </IconButton>
            </div>
          </div>
          <div className="dialog-footer">
            <span className="muted">Stored locally · never sent anywhere but this server</span>
            <button className="primary-button" disabled={!v.trim()}>
              <CheckCircle2 size={13} />{isInvalid ? "Try again" : "Unlock"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function RenameDialog({ title, busy, onChange, onCancel, onSubmit }: {
  title: string;
  busy: boolean;
  onChange: (title: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useDialogA11y(ref, onCancel);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <div className="dialog" role="dialog" aria-modal="true" aria-label="Rename session" ref={ref}>
        <header className="dialog-header"><div><h2>Give it a good name.</h2><p>Something that makes it easy to pick up where you left off.</p></div></header>
        <form onSubmit={(e) => { e.preventDefault(); onSubmit(); }}>
          <div className="dialog-body">
            <label className="field-label" htmlFor="rename-session">Session name</label>
            <input id="rename-session" className="text-field" autoFocus value={title} onChange={(e) => onChange(e.target.value)} maxLength={200} required />
          </div>
          <footer className="dialog-footer">
            <button type="button" className="secondary-button" onClick={onCancel}>Cancel</button>
            <button className="primary-button" disabled={!title.trim() || busy}>{busy ? <LoaderCircle size={13} className="spin" /> : <CheckCircle2 size={13} />}Save name</button>
          </footer>
        </form>
      </div>
    </div>
  );
}

function ProjectGroups({ activeDirectory, activeSessionId, pinnedSessions, hiddenSessions, sort, refreshKey, onSelectSession, onSelectProject }: {
  activeDirectory: string;
  activeSessionId: string | null;
  pinnedSessions: string[];
  hiddenSessions: string[];
  sort: "recent" | "name";
  /** ZWUI-104: bumped on realtime events — refetch rows/badges live */
  refreshKey?: number;
  onSelectSession: (id: string, directory: string) => void;
  onSelectProject: (dir: string) => void;
}) {
  const token = (() => { try { return localStorage.getItem("zcode-web-token") || ""; } catch { return ""; } })();
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [recentRows, setRecentRows] = useState<SessionRow[]>([]);
  const [sessionsByDir, setSessionsByDir] = useState<Record<string, SessionRow[]>>({});
  const [loadingDir, setLoadingDir] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const initialized = useRef(false);

  // Projects are the directories sessions actually belong to — not the
  // workspace root or its immediate folders. A session has one directory
  // (its project cwd); many sessions share it, and a new task outside a
  // project uses the Workspace root itself.
  const groups = useMemo(() => {
    const byDir = new Map<string, SessionRow[]>();
    for (const row of recentRows) {
      if (!row.directory || hiddenSessions.includes(row.id)) continue;
      const rows = byDir.get(row.directory) || [];
      rows.push(row);
      byDir.set(row.directory, rows);
    }
    const label = (dir: string) => (dir.endsWith("/Workspace") ? "No project" : baseName(dir));
    return [...byDir.entries()]
      .map(([dir, rows]) => ({ dir, rows, label: label(dir), updatedAt: Math.max(...rows.map((r) => r.updatedAt || 0)) }))
      .sort((a, b) => (sort === "name" ? a.label.localeCompare(b.label) : b.updatedAt - a.updatedAt));
  }, [recentRows, hiddenSessions, sort]);

  const fetchSessions = useCallback(async (dir: string) => {
    setLoadingDir(dir);
    try {
      const r = await fetch(`/api/sessions?cwd=${encodeURIComponent(dir)}`, { headers: { authorization: `Bearer ${token}` } });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      setSessionsByDir((m) => ({ ...m, [dir]: j.sessions || [] }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoadingDir((cur) => (cur === dir ? null : cur));
    }
  }, [token]);

  useEffect(() => {
    let alive = true;
    void fetch("/api/sessions/recent?limit=100", { headers: { authorization: `Bearer ${token}` } })
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
        return j;
      })
      .then((j) => { if (alive) setRecentRows(j.sessions || []); })
      .catch((e) => { if (alive) setError((e as Error).message); });
    return () => { alive = false; };
  }, [token, refreshKey]);

  // Open the active session's project first so all of its sessions are
  // visible immediately; other projects load their full list on expand.
  useEffect(() => {
    if (!groups.length) return;
    const target = groups.find((g) => g.dir === activeDirectory)?.dir || groups[0].dir;
    if (!initialized.current) {
      initialized.current = true;
      setOpen({ [target]: true });
      void fetchSessions(target);
    } else if (activeDirectory && groups.some((g) => g.dir === activeDirectory) && !sessionsByDir[activeDirectory]) {
      void fetchSessions(activeDirectory);
    }
  }, [groups, activeDirectory, fetchSessions, sessionsByDir]);

  function toggle(dir: string) {
    const next = !open[dir];
    setOpen((o) => ({ ...o, [dir]: next }));
    if (next) void fetchSessions(dir);
  }

  if (error) return <div className="danger-text">{error}</div>;
  if (!groups.length) return <p className="no-tasks">No project sessions yet.</p>;

  return (
    <>
      {groups.map((group) => {
        const exactRows = sessionsByDir[group.dir];
        const rows = [...(exactRows || group.rows)]
          .filter((s) => !hiddenSessions.includes(s.id))
          .sort((a, b) => Number(pinnedSessions.includes(b.id)) - Number(pinnedSessions.includes(a.id)) || (b.updatedAt || 0) - (a.updatedAt || 0));
        const isOpen = !!open[group.dir];
        const relDir = group.dir.replace(/^\/home\/[^/]+\//, "");
        const parent = group.label === "No project" ? "Workspace" : relDir.split("/").filter(Boolean).slice(0, -1).join(" / ");
        const count = exactRows ? `${rows.length}${exactRows.length >= 100 ? "+" : ""}` : `${rows.length}+`;
        return (
          <div className="project-group" key={group.dir}>
            <div className="project-heading">
              <button className="project-toggle" onClick={() => toggle(group.dir)} aria-expanded={isOpen} title={group.dir}>
                <ChevronRight size={13} className={isOpen ? "rotate-90" : ""} />
                <FolderClosed size={14} className="folder-color" />
                <span className="project-name-wrap">
                  <strong>{group.label}</strong>
                  <small>{parent || group.dir}</small>
                </span>
                <span className="project-task-count" title={exactRows ? "Sessions in this project" : "Recent sessions — expand for all"}>{count}</span>
              </button>
              <IconButton label={`New chat in ${group.label}`} onClick={() => onSelectProject(group.dir)}><Plus size={12} /></IconButton>
            </div>
            {isOpen && (
              <div className="project-tasks">
                {loadingDir === group.dir && !exactRows && <p className="no-tasks">Loading sessions…</p>}
                {rows.map((s) => (
                  <div className={`task-row ${activeSessionId === s.id ? "active" : ""} ${s.active ? "is-working" : ""}`} key={s.id}>
                    <button className="task-link" onClick={() => onSelectSession(s.id, s.directory || group.dir)} title={s.title}>
                      <span className={`task-dot ${activeSessionId === s.id ? "current" : ""} ${s.active ? "working" : ""}`} />
                      <span className="task-title-wrap">
                        <span className="task-title">{s.title || s.id}</span>
                        <time>{relativeTime(s.updatedAt)}{pinnedSessions.includes(s.id) ? " · pinned" : ""}</time>
                        {!!s.queueCount && <span className="task-queue-badge" aria-label={`${s.queueCount} queued`}>{s.queueCount}</span>}
                      </span>
                    </button>
                  </div>
                ))}
                {exactRows && !rows.length && <p className="no-tasks">No sessions.</p>}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

function SessionRow({ row, active, working, prefs, onSelect, onPin, onHide }: {
  row: { id: string; title: string; updatedAt: number; directory: string; queueCount?: number };
  active: boolean;
  /** a live run is attached to this session — the row shows the working loader */
  working?: boolean;
  prefs: { pinnedSessions: string[]; displayAliases: Record<string, string> };
  onSelect: () => void;
  onPin: (pin: boolean) => void;
  onHide: () => void;
}) {
  const pinned = prefs.pinnedSessions.includes(row.id);
  // ZWUI-103: touch long-press reveals pin/archive (hover does not exist
  // on phones); the press must not also select the session on release
  const [actionsOpen, setActionsOpen] = useState(false);
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressed = useRef(false);
  const startPress = () => {
    longPressed.current = false;
    if (pressTimer.current) clearTimeout(pressTimer.current);
    pressTimer.current = setTimeout(() => { longPressed.current = true; setActionsOpen(true); }, 500);
  };
  const endPress = () => { if (pressTimer.current) clearTimeout(pressTimer.current); };
  return (
    <div
      className={`task-row ${active ? "active" : ""} ${pinned ? "is-pinned" : ""} ${working ? "is-working" : ""} ${actionsOpen ? "actions-open" : ""}`}
      onPointerDown={(e) => { if (e.pointerType === "touch") startPress(); }}
      onPointerUp={endPress}
      onPointerLeave={endPress}
      onPointerCancel={endPress}
      onContextMenu={(e) => { if (longPressed.current) e.preventDefault(); }}
    >
      <button className="task-link" onClick={() => { if (longPressed.current) { longPressed.current = false; return; } onSelect(); }} title={`${row.title}${row.directory ? ` — ${row.directory}` : ""}`}>
        <span className={`task-dot ${active ? "current" : ""} ${working ? "working" : ""}`} />
        {/* desktop row shape: two lines — title line 1, project + time
           line 2 (grid placement in reference.css; full directory rides
           the tooltip) */}
        <span className="task-project" title={row.directory}>{baseName(row.directory)}</span>
        <span className="task-title">{prefs.displayAliases[row.id] || row.title || row.id}</span>
        <span className="task-meta">
          <time>{relativeTime(row.updatedAt)}</time>
          {!!row.queueCount && <span className="task-queue-badge" aria-label={`${row.queueCount} queued`}>{row.queueCount}</span>}
        </span>
      </button>
      <span className="task-row-actions">
        {pinned && <Pin size={10} className="pinned-indicator" />}
        <IconButton label={pinned ? "Unpin" : "Pin"} className="task-pin" onClick={() => onPin(!pinned)}>
          {pinned ? <PinOff size={11} /> : <Pin size={11} />}
        </IconButton>
        <IconButton label="Hide on this device" className="task-archive" onClick={onHide}><Archive size={11} /></IconButton>
      </span>
    </div>
  );
}

function baseName(p: string) {
  return p.split("/").filter(Boolean).pop() || p;
}
// decode router params until stable: tolerates legacy double-encoded URLs
// (%252F) as well as the normal single-encoded form (%2F)
function safeDecode(v: string) {
  let out = v;
  for (let i = 0; i < 4; i++) {
    try {
      const next = decodeURIComponent(out);
      if (next === out) break;
      out = next;
    } catch {
      break;
    }
  }
  return out;
}
