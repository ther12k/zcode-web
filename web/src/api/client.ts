// ZWUI-004: typed API client. Shapes mirror docs/baseline/api-contracts.md
// and fixtures/api-samples.json. Errors carry status + code for the UI to
// branch on (401 → token prompt, 503 DB_MISSING → degraded banner, …).

export class ApiError extends Error {
  status: number;
  code?: string;
  payload: unknown;
  constructor(status: number, message: string, payload?: unknown) {
    super(message);
    this.status = status;
    this.code = (payload as { code?: string })?.code;
    this.payload = payload;
  }
}

export type Health = {
  ok: boolean;
  runtime?: string;
  cli: { entry: string; present: boolean };
  cliRuntime?: { executable: string; present: boolean; isExplicit: boolean; warning?: string | null };
  db: { path: string; present: boolean; driver?: string };
  providerConfigured: boolean;
  workspaceRoot: string;
  activeJobs: number;
  maxJobs: number;
  authRequired: boolean;
  /** ZWUI-088: which UI surface the server is serving — absent on older
      servers. `serving` differs from `requested` when web/dist is missing. */
  ui?: { requested: string; serving: "modern" | "legacy"; buildPresent: boolean; warning: string | null };
};

/** ZWUI-105: one per-project interactive shell (user PTY, not agent evidence). */
export type ProjectShellInfo = {
  id: string;
  cwd: string;
  title: string;
  shell: string;
  status: "running" | "exited";
  pid: number | null;
  cols: number;
  rows: number;
  createdAt: number;
  lastActivityAt: number;
  exitCode: number | null;
  exitReason: string | null;
};
export type ShellCapability = { available: boolean; idleMs: number; maxPerProject: number };

export type AppConfig = {
  authRequired: boolean;
  workspaceRoot: string;
  allowedRoots: string[];
  modes: string[];
  defaultMode: string;
  cliPresent: boolean;
  providerConfigured: boolean;
  /** composer attachment preflight limits (enforced server-side) */
  maxUploadBytes: number;
  maxAttachments: number;
  /** ZWUI-105: project shell availability on this server */
  shell?: ShellCapability;
};

/** Dynamic-workflow run of a session (journal-backed summary). */
export type WorkflowRunSummary = {
  runId: string;
  toolCallId?: string;
  label?: string;
  updatedAt?: number;
  status: "completed" | "errored" | "pending" | "running" | "stopped";
  stopReason?: string;
  resumedFrom?: string;
  supersededBy?: string;
  failureCode?: string;
  failureMessage?: string;
  resumable: boolean;
};

/** One version of a user-facing workflow artifact. */
export type WorkflowArtifactVersion = {
  version: number;
  title?: string;
  description?: string;
  contentType?: string;
  bytes?: number;
  sourcePath?: string;
  publishedAt: number;
  primary?: true;
};

/** A user-facing artifact a workflow run published (file/markdown content,
 *  or a preset board fed by tagged report items). */
export type WorkflowArtifact = {
  id: string;
  kind: "file" | "markdown" | "chart" | "table" | "metrics" | "board";
  title?: string;
  description?: string;
  contentType?: string;
  sourcePath?: string;
  spec?: unknown;
  version: number;
  versions: WorkflowArtifactVersion[];
  itemCount: number;
  primary?: true;
};

/** One report item feeding a preset board (raw script value). */
export type WorkflowArtifactItem = {
  sequence: number;
  siteId: string;
  ordinal: number;
  item: unknown;
};

export type ModelInfo = {
  ref: string;
  provider: string;
  providerName: string;
  model: string;
  /** Human-friendly name from the provider config, with model id fallback. */
  displayName?: string;
  isDefault: boolean;
  /** Reasoning levels derived from the CLI's builtin model rules (or the
   *  user's per-model variants). Absent when the model has none. */
  reasoningLevels?: string[];
  defaultReasoningLevel?: string;
};

/** Provider settings (server redacts API keys — apiKeyConfigured only). */
export type ProviderSettings = {
  id: string;
  name: string;
  kind: "openai" | "openai-compatible" | "anthropic";
  baseURL: string;
  apiKeyConfigured: boolean;
  models: Array<{ id: string; name: string; reasoningVariants: string[] }>;
};
export type SettingsDoc = { providers: ProviderSettings[]; defaultModel: string | null };

export type ProjectRoots = { roots: { path: string; projects: string[] }[] };

export type SkillInfo = { name: string; description: string; scope: string };
export type CommandInfo = { name: string; description: string; scope: string };

export type SubagentInfo = {
  id: string; label?: string; agentType?: string; model?: string; status: string;
  phase?: string; title?: string; updatedAt?: number; createdAt?: number;
  workedMs?: number; lastTool?: string; lastToolStatus?: string;
};
export type PermissionModeInput = "full-access" | "allow-all" | "yolo" | "ask" | "build" | "edit" | "plan";

export type SessionInfo = {
  id: string;
  title: string;
  directory: string;
  taskType?: string;
  createdAt: number;
  updatedAt: number;
  subagents?: SubagentInfo[];
  mode?: string | null;
  permissionMode?: string | null;
  lastModel?: { providerId: string; modelId: string; variant?: string; mode?: string } | null;
  goal?: { objective: string; status: string; tokensUsed: number; timeUsedSeconds: number; updatedAt: number } | null;
  /** ZWUI-104: server-queued sends waiting on this session (sidebar badge) */
  queueCount?: number;
};

/** One row of the agent's todo checklist (the desktop's Progress list). */
export type TodoItem = { content: string; status: string; priority: string };

export type ToolCard = {
  name: string;
  status: string;
  detail: string;
  createdAt?: number | null;
  /** AskUserQuestion only: structured questions persisted with the tool part */
  callId?: string;
  interactionId?: string;
  questions?: UserInputQuestion[];
};
export type FileCard = { mime: string; url: string; size: number | null; storageKind: string };
// Desktop timeline separators interleaved with turns (model switches,
// context compactions, session forks, goal-verification marks).
export type TimelineEvent = { kind: string; label: string; detail: string };

export type TranscriptTurn = {
  /** message id — stable key for incremental appends */
  id?: string;
  role: string;
  text: string;
  reasoning?: string;
  tokens?: number;
  timeline?: TimelineEvent[];
  tools?: ToolCard[];
  files?: FileCard[];
  /** raw provider/CLI error when the turn failed — shown collapsed, not inline */
  error?: string | null;
  /** wall-clock duration of the whole agentic turn (turn_usage), when it ended */
  durationMs?: number | null;
  /** message creation time (epoch ms) — byline timestamps */
  createdAt?: number | null;
  /** assistant message still streaming from another writer */
  incomplete?: boolean;
};

export type SessionDetail = {
  sessionLastModel?: unknown;
  session: SessionInfo;
  transcript: TranscriptTurn[];
  total: number;
  hasMore: boolean;
  /** token sum over ALL messages of the session — independent of pagination */
  tokensTotal?: number | null;
  /** latest step usage ≈ the context size the next call re-feeds (the
      desktop's "current context"; NOT a conversation size — cumulative
      sums across steps are billing figures, see TokenTelemetryDialog) */
  contextTokens?: number | null;
  /** a turn is running in this session from any writer (desktop/CLI/web) */
  runActive?: boolean;
  /** when that externally-running turn started (ms epoch), for the live timer */
  runStartedAt?: number | null;
  /** server-side active job id (ZWUI-075) for in-flight reattachment */
  activeJobId?: string | null;
  /** ZWUI-101: server-side queued sends, oldest first (refresh-persistent) */
  queue?: QueuedSend[];
  /** Dot round4 P2: queued sends settled SESSION_REPLACED, kept as visible
   *  failed prompt cards until the user restores/dismisses them */
  failedQueue?: FailedQueuedSend[];
  /** completed-turn working time (turn_usage sum) — desktop's "Worked for" */
  workedMs?: number | null;
  /** the agent's todo checklist (todo table) — the desktop's Progress list */
  todos?: TodoItem[] | null;
};

export type QueuedSend = {
  jobId: string;
  status: string;
  position: number;
  text: string;
  model: string | null;
  mode: string;
  permissionMode: string;
  reasoningLevel: string | null;
  createdAt: number;
};

export type FailedQueuedSend = {
  jobId: string;
  sessionId: string;
  replacementSessionId: string | null;
  code: string;
  text: string;
  model: string | null;
  mode: string;
  reasoningLevel: string | null;
  attachments?: string[];
  cwd?: string;
  retryJobId?: string | null;
  retryStatus?: string | null;
  retryError?: string | null;
  error: string;
  createdAt: number;
  failedAt: number;
};

export type JobStatus = {
  jobId: string;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "timeout";
  sessionId: string | null;
  cwd: string;
  mode: string;
  permissionMode: string;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  exitCode: number | null;
  error: string | null;
  timedOut: boolean;
};

export type ChatAccepted = {
  jobId: string;
  sessionId: string | null;
  cwd: string;
  mode: string;
  permissionMode: string;
  model: string | null;
  replayed?: boolean;
  /** ZWUI-101: queued vs started confirmation */
  status?: string;
  queued?: boolean;
  position?: number;
};

/** One answer choice of a held permission request (wire options carry a
 *  host-side response payload; the browser only sees the display fields). */
export type PermissionOption = {
  optionId: string;
  kind: string;
  name: string;
  description?: string;
};

export type PermissionRequestLine = {
  requestId: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  reason: string;
  riskLevel: string;
  preview: {
    title: string;
    command: string | null;
    filePaths: string[];
    scope: "command" | "file" | "generic";
    fileChanges: Array<{ path: string; type: "add" | "update" }>;
  };
  options: PermissionOption[];
  createdAt: number;
};

export type PermissionResolvedLine = {
  requestId: string;
  decision: string;
  optionId?: string;
  via: string;
};

/** One question of a held AskUserQuestion escalation (wire options carry
 *  value = label; the browser only needs the display fields). */
export type UserInputQuestion = {
  question: string;
  header: string;
  multiSelect: boolean;
  options: Array<{ label: string; description?: string }>;
};

export type UserInputRequestLine = {
  requestId: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  prompt: string;
  questions: UserInputQuestion[];
  createdAt: number;
};

export type UserInputResolvedLine = {
  requestId: string;
  action: string;
  answers?: Record<string, string>;
  via: string;
};

export type GitHubCapability = { enabled: boolean; tokenPresent: boolean; apiHost: string; allowlist: string[] };
export type GitHubIssue = {
  number: number;
  title: string;
  state: "open" | "closed";
  isPR: boolean;
  author: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  closedAt: string | null;
  body: string;
  htmlUrl: string;
  comments: number;
  labels: { name: string; color: string | null }[];
  assignees: string[];
  milestone: { title: string; dueOn: string | null } | null;
};
export type GitHubComment = {
  id: number;
  author: string | null;
  body: string;
  createdAt: string | null;
  updatedAt: string | null;
  htmlUrl: string;
};

export class ApiClient {
  private getToken: () => string;
  private baseUrl: string;
  constructor(getToken: () => string, baseUrl = "") {
    this.getToken = getToken;
    this.baseUrl = baseUrl;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const headers: Record<string, string> = { "content-type": "application/json", ...(init?.headers as Record<string, string>) };
    const token = this.getToken();
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(this.baseUrl + path, { ...init, headers });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      const message = (payload as { error?: string })?.error || res.statusText || `HTTP ${res.status}`;
      throw new ApiError(res.status, message, payload);
    }
    return payload as T;
  }

  /** Authenticated fetch that does NOT parse JSON (binary/text bodies). */
  raw(path: string): Promise<Response> {
    const token = this.getToken();
    return fetch(this.baseUrl + path, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  }

  health() {
    return this.request<Health>("/api/health");
  }
  config() {
    return this.request<AppConfig>("/api/config");
  }
  models() {
    return this.request<{ models: ModelInfo[] }>("/api/models");
  }
  settings() {
    return this.request<SettingsDoc>("/api/settings");
  }
  saveSettings(doc: SettingsDoc & { providers: Array<ProviderSettings & { apiKey?: string }> }) {
    return this.request<{ ok: boolean; models: ModelInfo[] }>("/api/settings", {
      method: "PUT",
      body: JSON.stringify(doc),
    });
  }
  projects() {
    return this.request<ProjectRoots>("/api/projects");
  }
  createProject(name: string, rootIndex = 0) {
    return this.request<{ name: string; directory: string }>("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name, rootIndex }),
    });
  }
  sessions(cwd: string) {
    return this.request<{ cwd: string; sessions: SessionInfo[] }>(
      `/api/sessions?cwd=${encodeURIComponent(cwd)}`
    );
  }
  session(id: string, limit = 5, offset = 0) {
    return this.request<SessionDetail>(`/api/sessions/${id}?limit=${limit}&offset=${offset}`);
  }
  skills() {
    return this.request<{ skills: SkillInfo[] }>("/api/skills");
  }
  commands(cwd: string) {
    return this.request<{ commands: CommandInfo[] }>(`/api/commands?cwd=${encodeURIComponent(cwd)}`);
  }
  upload(name: string, data: string) {
    return this.request<{ path: string; name: string; size: number }>("/api/upload", {
      method: "POST",
      body: JSON.stringify({ name, data }),
    });
  }
  chat(input: { text: string; sessionId?: string | null; cwd?: string; mode?: string; permissionMode?: PermissionModeInput; model?: string; reasoningLevel?: string; attachments?: string[]; requestId: string; confirmNewSession?: boolean }) {
    return this.request<ChatAccepted>("/api/chat", { method: "POST", body: JSON.stringify(input) });
  }
  job(jobId: string) {
    return this.request<JobStatus>(`/api/jobs/${jobId}`);
  }
  sessionQueue(id: string) {
    return this.request<{ sessionId: string; activeJobId: string | null; queue: QueuedSend[]; failedQueue?: FailedQueuedSend[] }>(
      `/api/sessions/${encodeURIComponent(id)}/queue`,
    );
  }
  /** Dot round4 P2: user decided on a SESSION_REPLACED failed card. */
  /** Dot round5 P2: server-idempotent retry per failed-job identity. */
  retryFailedQueued(jobId: string, cwd?: string) {
    return this.request<{ jobId: string; sessionId: string | null; status: string; queued: boolean; replayed: boolean }>(
      `/api/jobs/${jobId}/failed-queued/retry`, { method: "POST", body: JSON.stringify({ cwd }) },
    );
  }
  dismissFailedQueued(jobId: string) {
    return this.request<{ ok: boolean }>(`/api/jobs/${jobId}/failed-queued`, { method: "DELETE" });
  }
  /** Edit a still-queued send's text and/or permission mode. */
  editQueuedSend(jobId: string, edit: { text?: string; mode?: string; permissionMode?: PermissionModeInput }) {
    return this.request<{ ok: boolean; queue: QueuedSend[] }>(`/api/jobs/${jobId}/queued`, {
      method: "PATCH",
      body: JSON.stringify(edit),
    });
  }
  cancelJob(jobId: string) {
    return this.request<{ canceled: boolean }>(`/api/jobs/${jobId}/cancel`, { method: "POST", body: "{}" });
  }
  compactSession(sessionId: string, instructions?: string) {
    return this.request<{ engine: "agent" | "prompt"; state?: string; response?: string; jobId?: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/compact`,
      { method: "POST", body: JSON.stringify({ instructions: instructions || "" }) },
    );
  }
  /** Fork the session at an assistant message boundary (its history is copied
   *  up to and including that reply into a new session). No messageId = fork
   *  from the latest checkpoint. */
  forkSession(sessionId: string, messageId?: string) {
    return this.request<{ engine: "agent" | "prompt"; forkedSessionId: string | null; parentSessionId?: string; response?: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/fork`,
      { method: "POST", body: JSON.stringify(messageId ? { messageId } : {}) },
    );
  }
  /** Answer a held agent-tool permission request by picking one of its
   *  options; the server echoes that option's response to the CLI. */
  resolveSessionPermission(sessionId: string, requestId: string, optionId: string) {
    return this.request<{ ok: boolean; decision: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}`,
      { method: "POST", body: JSON.stringify({ optionId }) },
    );
  }
  /** Answer a held AskUserQuestion escalation: accept carries answers keyed
   *  by question text; decline/cancel close it without answers. */
  resolveSessionUserInput(sessionId: string, requestId: string, action: "accept" | "decline" | "cancel", answers?: Record<string, string>) {
    return this.request<{ ok: boolean; action: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/user-input/${encodeURIComponent(requestId)}`,
      { method: "POST", body: JSON.stringify({ action, ...(answers ? { answers } : {}) }) },
    );
  }
  workflowRuns(sessionId: string) {
    return this.request<{ engine: string; runs: WorkflowRunSummary[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/workflow-runs`,
    );
  }
  workflowRunArtifacts(sessionId: string, runId: string) {
    return this.request<{ engine: string; artifacts: WorkflowArtifact[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/workflow-runs/${encodeURIComponent(runId)}/artifacts`,
    );
  }
  workflowRunArtifactData(sessionId: string, runId: string, artifactId: string, afterSequence?: number) {
    // ?view=data disambiguates the data endpoint from a versioned content
    // read on the same path (initial page has no afterSequence to carry)
    const q = `?view=data${afterSequence != null ? `&afterSequence=${afterSequence}` : ""}`;
    return this.request<{ engine: string; items: WorkflowArtifactItem[]; hasMore: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/workflow-runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}${q}`,
    );
  }
  /** Content bytes of a file/markdown artifact version (auth-header fetch;
   *  callers turn the response into text or an object URL). */
  workflowArtifactContent(sessionId: string, runId: string, artifactId: string, version: number) {
    return this.raw(
      `/api/sessions/${encodeURIComponent(sessionId)}/workflow-runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}?version=${version}`,
    );
  }
  cancel(jobId: string) {
    return this.request<{ canceled: boolean }>(`/api/jobs/${jobId}/cancel`, { method: "POST" });
  }
  async sseTicket(jobId: string): Promise<string> {
    const r = await this.request<{ ticket: string }>("/api/sse-ticket", {
      method: "POST",
      body: JSON.stringify({ jobId }),
    });
    return r.ticket;
  }
  githubCapability() {
    return this.request<GitHubCapability>("/api/github/capability");
  }
  githubIssue(owner: string, repo: string, number: number, opts: { refresh?: boolean } = {}) {
    return this.request<{ issue: GitHubIssue; cached: boolean }>(
      `/api/github/issues/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}${opts.refresh ? "?refresh=1" : ""}`
    );
  }
  githubComments(owner: string, repo: string, number: number, page = 1) {
    return this.request<{ comments: GitHubComment[]; page: number; hasMore: boolean }>(
      `/api/github/issues/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}/comments?page=${page}`
    );
  }
  // ZWUI-105: per-project shell (PTY). Output streams over SSE with a
  // single-use ticket + scrollback replay; input/resize are plain POSTs.
  shells(cwd: string) {
    return this.request<{ cwd: string; shells: ProjectShellInfo[]; capability: ShellCapability }>(
      `/api/shells?cwd=${encodeURIComponent(cwd)}`,
    );
  }
  createShell(cwd: string, cols?: number, rows?: number) {
    return this.request<{ shell: ProjectShellInfo }>("/api/shells", {
      method: "POST",
      body: JSON.stringify({ cwd, cols, rows }),
    });
  }
  shellInput(id: string, data: string) {
    return this.request<{ shell: ProjectShellInfo }>(`/api/shells/${id}/input`, {
      method: "POST",
      body: JSON.stringify({ data }),
    });
  }
  shellResize(id: string, cols: number, rows: number) {
    return this.request<{ shell: ProjectShellInfo }>(`/api/shells/${id}/resize`, {
      method: "POST",
      body: JSON.stringify({ cols, rows }),
    });
  }
  restartShell(id: string) {
    return this.request<{ shell: ProjectShellInfo }>(`/api/shells/${id}/restart`, { method: "POST", body: "{}" });
  }
  killShell(id: string) {
    return this.request<{ id: string; killed: boolean }>(`/api/shells/${id}`, { method: "DELETE" });
  }
  async shellTicket(shellId: string): Promise<string> {
    const r = await this.request<{ ticket: string }>("/api/shell-ticket", {
      method: "POST",
      body: JSON.stringify({ shellId }),
    });
    return r.ticket;
  }
  uploadUrl(name: string) {
    return `/api/uploads/${encodeURIComponent(name)}`;
  }
}
